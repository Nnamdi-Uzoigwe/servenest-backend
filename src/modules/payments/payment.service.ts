import crypto from "crypto";
import { Types } from "mongoose";
import { env } from "@/config/env";
import { STATUS_PHRASES, type BookingStatus } from "@/constants/booking";
import { CURRENCY, PENDING_REUSE_MINUTES } from "@/constants/payment";
import { ApiError } from "@/utils/ApiError";
import { escapeRegex } from "@/utils/regex";
import { inTransaction } from "@/utils/transaction";
import { Refund } from "@/modules/payments/refund.model";
import {
  initializeTransaction,
  verifyTransaction,
  type PaystackTransaction,
} from "@/services/paystack.service";
import { logAudit, type AuditContext } from "@/modules/audit/audit.service";
import { getBookingDetail } from "@/modules/bookings/booking.admin.service";
import { Booking } from "@/modules/bookings/booking.model";
import { lookupKey, transitionBooking } from "@/modules/bookings/booking.service";
import { Payment, type IPayment } from "@/modules/payments/payment.model";
import type { ListPaymentsQuery } from "@/modules/payments/payment.schemas";
import { Quotation } from "@/modules/quotes/quote.model";
import { User } from "@/modules/users/user.model";

const PAID_STATUSES: BookingStatus[] = ["confirmed", "assigned", "ongoing", "completed"];

type Source = "webhook" | "verify";

// Letters, digits and dashes only, which is what Paystack accepts in a reference
const newReference = (prefix: string) =>
  `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(5).toString("hex")}`.toUpperCase();

// What a customer may see of a payment: never the checkout link, the provider ids or the internal notes
export function presentPayment(
  p: Pick<
    IPayment,
    | "reference"
    | "bookingReference"
    | "amount"
    | "currency"
    | "status"
    | "method"
    | "channel"
    | "paidAt"
    | "createdAt"
    | "refundedAmount"
  >
) {
  return {
    reference: p.reference,
    bookingReference: p.bookingReference,
    amount: p.amount,
    currency: p.currency,
    status: p.status,
    method: p.method,
    ...(p.channel ? { channel: p.channel } : {}),
    ...(p.paidAt ? { paidAt: p.paidAt } : {}),
    ...(p.refundedAmount ? { refundedAmount: p.refundedAmount } : {}),
    createdAt: p.createdAt,
  };
}

const callbackUrl = () =>
  env.PUBLIC_API_URL ? `${env.PUBLIC_API_URL.replace(/\/$/, "")}/api/v1/payments/return` : undefined;

async function acceptedQuote(bookingId: Types.ObjectId) {
  return Quotation.findOne({ booking: bookingId, status: "accepted" }).sort({ version: -1 }).lean();
}

// Starting a payment

export async function initializePayment(userId: string, idOrRef: string) {
  const key = lookupKey(idOrRef);
  if (!key) throw ApiError.notFound("Booking not found");

  // The customer filter keeps one customer out of another's bookings
  const booking = await Booking.findOne({ ...key, customer: userId }).select("reference status").lean();
  if (!booking) throw ApiError.notFound("Booking not found");

  if (booking.status !== "awaiting_payment") {
    throw ApiError.conflict(
      PAID_STATUSES.includes(booking.status)
        ? "This booking has already been paid for"
        : `This booking is ${STATUS_PHRASES[booking.status]}, so it cannot be paid for right now`
    );
  }

  // The amount comes from the accepted quote, never from the app
  const quote = await acceptedQuote(booking._id);
  if (!quote || quote.total <= 0) throw ApiError.conflict("There is no accepted quote to pay for");

  // A second tap, or reopening the screen, returns the same checkout
  const fresh = await Payment.findOne({
    booking: booking._id,
    method: "paystack",
    status: "pending",
    amount: quote.total,
    "paystack.authorizationUrl": { $exists: true },
    createdAt: { $gt: new Date(Date.now() - PENDING_REUSE_MINUTES * 60_000) },
  })
    .sort({ createdAt: -1 })
    .lean();

  if (fresh?.paystack?.authorizationUrl) {
    return { payment: presentPayment(fresh), authorizationUrl: fresh.paystack.authorizationUrl };
  }

  // Older unpaid attempts are no longer reused. A late payment on one of them is still honoured.
  await Payment.updateMany({ booking: booking._id, status: "pending" }, { $set: { status: "abandoned" } });

  const user = await User.findById(userId).select("email").lean();
  if (!user) throw ApiError.notFound("Account not found");

  const payment = await Payment.create({
    reference: newReference("SNP"),
    booking: booking._id,
    bookingReference: booking.reference,
    quote: quote._id,
    customer: userId,
    amount: quote.total,
    currency: CURRENCY,
    status: "pending",
    method: "paystack",
    commissionPercent: env.PLATFORM_COMMISSION_PERCENT,
    events: [{ type: "created", at: new Date() }],
  });

  try {
    const init = await initializeTransaction({
      email: user.email,
      amount: quote.total,
      currency: CURRENCY,
      reference: payment.reference,
      ...(callbackUrl() ? { callback_url: callbackUrl() } : {}),
      metadata: { paymentId: String(payment._id), bookingReference: booking.reference },
    });

    await Payment.updateOne(
      { _id: payment._id },
      {
        $set: {
          "paystack.accessCode": init.access_code,
          "paystack.authorizationUrl": init.authorization_url,
        },
        $push: { events: { type: "initialized", at: new Date() } },
      }
    );

    return { payment: presentPayment(payment), authorizationUrl: init.authorization_url };
  } catch (err) {
    await Payment.updateOne(
      { _id: payment._id },
      {
        $set: { status: "failed" },
        $push: {
          events: {
            type: "initialize_failed",
            at: new Date(),
            note: err instanceof Error ? err.message.slice(0, 200) : undefined,
          },
        },
      }
    );
    throw err;
  }
}

// Settling a payment. Both the webhook and the app's verify call end up here.

// Moves the payment to paid and confirms the booking, in one all-or-nothing unit.
// Only the first caller changes anything, so a repeated webhook or a double tap is harmless.
async function markPaid(paymentId: Types.ObjectId, tx: PaystackTransaction, source: Source) {
  const now = new Date();

  return inTransaction(async (session) => {
    const paid = await Payment.findOneAndUpdate(
      { _id: paymentId, status: { $ne: "paid" } },
      {
        $set: {
          status: "paid",
          paidAt: tx.paid_at ? new Date(tx.paid_at) : now,
          ...(tx.channel ? { channel: tx.channel } : {}),
          "paystack.transactionId": tx.id,
          ...(tx.gateway_response ? { "paystack.gatewayResponse": tx.gateway_response } : {}),
          ...(typeof tx.fees === "number" ? { "paystack.fees": tx.fees } : {}),
        },
        $push: { events: { type: `paid_${source}`, at: now } },
      },
      { new: true, session }
    );

    // Someone else already marked it paid
    if (!paid) return Payment.findById(paymentId).session(session).lean();

    const confirmed = await transitionBooking({ _id: paid.booking }, "confirmed", null, {
      fromOnly: ["awaiting_payment"],
      note: "Payment received. Your booking is confirmed.",
      session,
    });

    // The booking was no longer waiting for this payment, for example it was already paid another way.
    // The money is kept on record and flagged, so staff can refund it.
    if (!confirmed) {
      await Payment.updateOne(
        { _id: paymentId },
        { $set: { needsRefund: true, flag: "booking_was_not_awaiting_payment" } },
        { session }
      );
    }

    return Payment.findById(paymentId).session(session).lean();
  });
}

// Asks Paystack what really happened, and only then gives value. The request is never trusted.
export async function settlePayment(reference: string, source: Source) {
  const payment = await Payment.findOne({ reference, method: "paystack" }).lean();
  // Not one of ours, for example a payment from something else on the same Paystack account
  if (!payment) return null;
  if (payment.status === "paid") return payment;

  const tx = await verifyTransaction(reference);
  if (!tx) return payment;

  if (tx.status === "success") {
    const lined = tx.reference === payment.reference && tx.amount === payment.amount && tx.currency === payment.currency;

    if (!lined) {
      // Paid, but not for what we asked. Nothing is confirmed, and staff are shown a flag.
      console.error(`Payment ${reference} does not match Paystack: ${tx.amount} ${tx.currency}`);
      await Payment.updateOne(
        { _id: payment._id },
        {
          $set: { flag: "amount_mismatch" },
          $push: { events: { type: "mismatch", at: new Date(), note: `${tx.amount} ${tx.currency}` } },
        }
      );
      return Payment.findById(payment._id).lean();
    }

    return markPaid(payment._id, tx, source);
  }

  if (tx.status === "failed" || tx.status === "reversed") {
    await Payment.updateOne(
      { _id: payment._id, status: { $in: ["pending", "abandoned"] } },
      {
        $set: { status: "failed", ...(tx.gateway_response ? { "paystack.gatewayResponse": tx.gateway_response } : {}) },
        $push: { events: { type: `failed_${source}`, at: new Date(), note: tx.gateway_response?.slice(0, 200) } },
      }
    );
  }

  return Payment.findById(payment._id).lean();
}

// The app asks after the checkout closes
export async function verifyMyPayment(userId: string, reference: string) {
  const owned = await Payment.findOne({ reference, customer: userId }).select("_id").lean();
  if (!owned) throw ApiError.notFound("Payment not found");

  const payment = await settlePayment(reference, "verify");
  if (!payment) throw ApiError.notFound("Payment not found");

  const booking = await Booking.findById(payment.booking).select("status").lean();
  return { payment: presentPayment(payment), bookingStatus: booking?.status };
}

export async function listMyBookingPayments(userId: string, idOrRef: string) {
  const key = lookupKey(idOrRef);
  if (!key) throw ApiError.notFound("Booking not found");

  const booking = await Booking.findOne({ ...key, customer: userId }).select("_id").lean();
  if (!booking) throw ApiError.notFound("Booking not found");

  const payments = await Payment.find({ booking: booking._id }).sort({ createdAt: -1 }).lean();
  return payments.map(presentPayment);
}

// Recording a payment made another way

// Staff record that a booking was paid for outside Paystack, for example by bank transfer.
// It creates a real payment, so every booking has one money trail.
export async function recordOfflinePayment(idOrRef: string, reason: string, ctx: AuditContext) {
  const key = lookupKey(idOrRef);
  if (!key) throw ApiError.notFound("Booking not found");

  const booking = await Booking.findOne(key).select("reference status customer").lean();
  if (!booking) throw ApiError.notFound("Booking not found");

  if (booking.status !== "awaiting_payment") {
    throw ApiError.conflict(
      PAID_STATUSES.includes(booking.status)
        ? "This booking has already been paid for"
        : `Cannot record a payment for a booking that is ${STATUS_PHRASES[booking.status]}`
    );
  }

  const quote = await acceptedQuote(booking._id);
  if (!quote || quote.total <= 0) throw ApiError.conflict("There is no accepted quote to pay for");

  const now = new Date();

  const payment = await inTransaction(async (session) => {
    const confirmed = await transitionBooking(
      { _id: booking._id },
      "confirmed",
      { id: ctx.actorId, role: ctx.actorRole },
      {
        fromOnly: ["awaiting_payment"],
        note: "Your booking was confirmed by our team.",
        set: { manualConfirmation: { reason, by: new Types.ObjectId(ctx.actorId), at: now } },
        session,
      }
    );
    if (!confirmed) return null;

    const [created] = await Payment.create(
      [
        {
          reference: newReference("SNO"),
          booking: booking._id,
          bookingReference: booking.reference,
          quote: quote._id,
          customer: booking.customer,
          amount: quote.total,
          currency: CURRENCY,
          status: "paid",
          method: "offline",
          paidAt: now,
          commissionPercent: env.PLATFORM_COMMISSION_PERCENT,
          offline: { reason, by: ctx.actorId },
          events: [{ type: "recorded_offline", at: now, note: reason }],
        },
      ],
      { session }
    );
    return created;
  });

  if (!payment) throw ApiError.conflict("This booking just changed. Reload it and try again.");

  await logAudit(ctx, {
    action: "payment.recorded_offline",
    entityType: "Booking",
    entityId: booking._id,
    metadata: { reference: booking.reference, paymentReference: payment.reference, reason },
  });

  return getBookingDetail(String(booking._id));
}

// Staff reading

const ADMIN_SELECT = "-__v -paystack.authorizationUrl -paystack.accessCode";

export async function listPayments(q: ListPaymentsQuery) {
  const and: Record<string, unknown>[] = [];

  if (q.status) and.push({ status: q.status });
  if (q.method) and.push({ method: q.method });
  if (q.flagged) and.push({ $or: [{ needsRefund: true }, { flag: { $exists: true } }] });
  if (q.q) {
    const rx = new RegExp(escapeRegex(q.q), "i");
    and.push({ $or: [{ reference: rx }, { bookingReference: rx }] });
  }

  const filter = and.length > 0 ? { $and: and } : {};

  const [items, total] = await Promise.all([
    Payment.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((q.page - 1) * q.limit)
      .limit(q.limit)
      .populate("customer", "fullName email")
      .select(ADMIN_SELECT)
      .lean(),
    Payment.countDocuments(filter),
  ]);

  return {
    items,
    pagination: { page: q.page, limit: q.limit, total, pages: Math.ceil(total / q.limit) },
  };
}

export async function getPayment(reference: string) {
  const payment = await Payment.findOne({ reference })
    .populate("customer", "fullName email")
    .populate("offline.by", "fullName")
    .select(ADMIN_SELECT)
    .lean();
  if (!payment) throw ApiError.notFound("Payment not found");

  const refunds = await Refund.find({ payment: payment._id })
    .sort({ createdAt: -1 })
    .populate("initiatedBy", "fullName")
    .select("-__v")
    .lean();

  return { ...payment, refunds };
}

// The app reads this every few seconds while a checkout is open. It only looks at our own records,
// which the webhook keeps up to date, so it never calls Paystack.
export async function getMyPayment(userId: string, reference: string) {
  const payment = await Payment.findOne({ reference, customer: userId }).lean();
  if (!payment) throw ApiError.notFound("Payment not found");

  const booking = await Booking.findById(payment.booking).select("status").lean();
  return { payment: presentPayment(payment), bookingStatus: booking?.status };
}