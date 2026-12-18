import { Types } from "mongoose";
import { ApiError } from "@/utils/ApiError";
import { inTransaction } from "@/utils/transaction";
import {
  createRefund as createPaystackRefund,
  fetchRefund,
} from "@/services/paystack.service";
import { logAudit, type AuditContext } from "@/modules/audit/audit.service";
import { Payment, type IPayment } from "@/modules/payments/payment.model";
import { syncEarningForBooking } from "@/modules/earnings/earnings.service";
import {
  REFUND_STATUSES,
  Refund,
  type IRefund,
  type RefundKind,
  type RefundStatus,
} from "@/modules/payments/refund.model";

const naira = (kobo: number) =>
  `\u20a6${(kobo / 100).toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;

// A refund only ever moves forward, and processed and failed are the end
const RANK: Record<RefundStatus, number> = {
  requested: 0,
  unconfirmed: 0,
  pending: 1,
  processing: 2,
  needs_attention: 2,
  processed: 3,
  failed: 3,
};
const FINAL: RefundStatus[] = ["processed", "failed"];

const mayMoveTo = (to: RefundStatus) =>
  REFUND_STATUSES.filter((s) => !FINAL.includes(s) && RANK[s] <= RANK[to]);

function mapStatus(raw?: string | null): RefundStatus | null {
  switch (raw) {
    case "pending":
      return "pending";
    case "processing":
      return "processing";
    case "processed":
      return "processed";
    case "failed":
      return "failed";
    case "needs-attention":
    case "needs_attention":
      return "needs_attention";
    default:
      return null;
  }
}

interface MoveOptions {
  patch?: Record<string, unknown>;
  note?: string;
  // The refund was refused straight away. The person who asked already saw why, so nothing is flagged.
  quiet?: boolean;
}

// Moves a refund forward, once. A refund that failed gives its reserved money back.
async function moveRefund(
  refundId: Types.ObjectId,
  to: RefundStatus,
  source: string,
  opts: MoveOptions = {}
) {
  const moved = await inTransaction(async (session) => {
    const result = await Refund.findOneAndUpdate(
      { _id: refundId, status: { $in: mayMoveTo(to) } },
      {
        $set: { status: to, ...opts.patch },
        $push: {
          events: { type: `${to}_${source}`, at: new Date(), ...(opts.note ? { note: opts.note } : {}) },
        },
      },
      { new: true, session }
    );
    if (!result) return null;

    if (to === "processed") {
      await Payment.updateOne(
        { _id: result.payment, flag: { $regex: /^refund_/ } },
        { $unset: { flag: 1 } },
        { session }
      );
    } else if (to === "needs_attention") {
      await Payment.updateOne({ _id: result.payment }, { $set: { flag: "refund_needs_attention" } }, { session });
    } else if (to === "failed") {
      await Payment.updateOne(
        { _id: result.payment },
        {
          $inc: { refundedAmount: -result.amount },
          ...(opts.quiet
            ? {}
            : {
                $set: {
                  flag: "refund_failed",
                  // The customer is still owed this money
                  ...(result.kind === "cancellation" ? { needsRefund: true } : {}),
                },
              }),
        },
        { session }
      );
    }

    return result;
  });

  // A refund that did not happen gives the technician's earning back
  if (moved && to === "failed") {
    await syncEarningForBooking(moved.booking).catch((err) => console.error("Earning sync failed:", err));
  }

  return moved;
}

// Sets the money aside before anything is sent, so two refunds at once can never add up to more than was paid
async function reserve(paymentId: Types.ObjectId, amount: number) {
  return Payment.findOneAndUpdate(
    {
      _id: paymentId,
      status: "paid",
      $expr: { $lte: [{ $add: ["$refundedAmount", amount] }, "$amount"] },
    },
    { $inc: { refundedAmount: amount } },
    { new: true }
  ).lean();
}

async function sendToPaystack(refund: IRefund, payment: IPayment) {
  const outcome = await createPaystackRefund({
    transaction: payment.reference,
    amount: refund.amount,
    currency: payment.currency,
    customer_note: `Refund for booking ${payment.bookingReference}`,
    merchant_note: refund.reason.slice(0, 200),
  });

  if (outcome.kind === "created") {
    await moveRefund(refund._id, mapStatus(outcome.refund.status) ?? "pending", "paystack", {
      patch: {
        "paystack.refundId": outcome.refund.id,
        "paystack.lastStatus": outcome.refund.status,
        ...(outcome.refund.expected_at
          ? { "paystack.expectedAt": new Date(outcome.refund.expected_at) }
          : {}),
      },
    });
    return;
  }

  if (outcome.kind === "refused") {
    await moveRefund(refund._id, "failed", "paystack", { note: outcome.message.slice(0, 250), quiet: true });
    throw ApiError.conflict(`Paystack did not accept the refund: ${outcome.message}`);
  }

  // No answer. The money stays set aside, and the payment is flagged until someone checks.
  await Refund.updateOne(
    { _id: refund._id, status: "requested" },
    {
      $set: { status: "unconfirmed" },
      $push: { events: { type: "unconfirmed", at: new Date(), note: "No answer from Paystack" } },
    }
  );
  await Payment.updateOne({ _id: payment._id }, { $set: { flag: "refund_unconfirmed" } });
}

export interface RefundRequest {
  paymentReference: string;
  // Whole kobo. Left out means everything that can still be refunded.
  amount?: number;
  // Internal, never shown to the customer
  reason: string;
  kind: RefundKind;
  // Missing when the system does it
  ctx?: AuditContext;
}

export async function requestRefund(input: RefundRequest) {
  const payment = await Payment.findOne({ reference: input.paymentReference }).lean();
  if (!payment) throw ApiError.notFound("Payment not found");
  if (payment.status !== "paid") throw ApiError.conflict("Only a payment that went through can be refunded");

  const remaining = payment.amount - payment.refundedAmount;
  if (remaining <= 0) throw ApiError.conflict("This payment has already been refunded in full");

  const amount = input.amount ?? remaining;
  if (!Number.isInteger(amount) || amount <= 0 || amount > remaining) {
    const message = `You can refund up to ${naira(remaining)} more`;
    throw ApiError.badRequest(message, { amount: message });
  }

  const reserved = await reserve(payment._id, amount);
  if (!reserved) throw ApiError.conflict("This payment was just refunded. Reload it and look again.");

  const offline = payment.method === "offline";

  let refund;
  try {
    refund = await Refund.create({
      payment: payment._id,
      paymentReference: payment.reference,
      booking: payment.booking,
      bookingReference: payment.bookingReference,
      customer: payment.customer,
      amount,
      currency: payment.currency,
      method: payment.method,
      kind: input.kind,
      // A payment made outside Paystack is refunded by hand, so recording it is the whole job
      status: offline ? "processed" : "requested",
      reason: input.reason,
      ...(input.ctx ? { initiatedBy: input.ctx.actorId } : {}),
      events: [
        {
          type: offline ? "recorded_offline" : "requested",
          at: new Date(),
          note: input.reason.slice(0, 280),
        },
      ],
    });
  } catch (err) {
    await Payment.updateOne({ _id: payment._id }, { $inc: { refundedAmount: -amount } });
    throw err;
  }

  if (!offline) await sendToPaystack(refund.toObject(), payment);

  // The technician's earning follows what the customer really paid
  await syncEarningForBooking(payment.booking).catch((err) => console.error("Earning sync failed:", err));

  // Once everything is refunded, there is nothing left to flag
  await Payment.updateOne(
    { _id: payment._id, $expr: { $gte: ["$refundedAmount", "$amount"] } },
    { $unset: { needsRefund: 1, flag: 1 } }
  );

  if (input.ctx) {
    await logAudit(input.ctx, {
      action: "payment.refund_requested",
      entityType: "Payment",
      entityId: payment._id,
      metadata: {
        paymentReference: payment.reference,
        bookingReference: payment.bookingReference,
        amount,
        method: payment.method,
        reason: input.reason,
      },
    });
  }

  return Refund.findById(refund._id).lean();
}

// When a booking is cancelled, a payment that was taken online and has no technician on it is refunded in full.
// Anything else is flagged, so a person decides. This never throws, because the cancellation already happened.
export async function refundAfterCancellation(
  booking: { _id: Types.ObjectId; technician?: Types.ObjectId | null },
  by: "customer" | "staff"
) {
  try {
    const payments = await Payment.find({ booking: booking._id, status: "paid" }).lean();

    for (const payment of payments) {
      if (payment.amount - payment.refundedAmount <= 0) continue;

      const manual = booking.technician
        ? "cancelled_after_assignment"
        : payment.method === "offline"
          ? "offline_payment_cancelled"
          : null;

      if (manual) {
        await Payment.updateOne(
          { _id: payment._id },
          {
            $set: { needsRefund: true, flag: manual },
            $push: { events: { type: "refund_needed", at: new Date(), note: manual } },
          }
        );
        continue;
      }

      try {
        await requestRefund({
          paymentReference: payment.reference,
          reason:
            by === "customer"
              ? "The customer cancelled before a technician was assigned"
              : "Staff cancelled the booking before a technician was assigned",
          kind: "cancellation",
        });
      } catch (err) {
        console.error(`Automatic refund failed for ${payment.reference}:`, err);
        await Payment.updateOne(
          { _id: payment._id },
          {
            $set: { needsRefund: true, flag: "auto_refund_failed" },
            $push: {
              events: {
                type: "auto_refund_failed",
                at: new Date(),
                note: err instanceof Error ? err.message.slice(0, 250) : undefined,
              },
            },
          }
        );
      }
    }
  } catch (err) {
    console.error("Refund after cancellation failed:", err);
  }
}

// Webhooks: Paystack tells us how a refund is going

interface RefundEventData {
  transaction_reference?: string;
  status?: string;
  amount?: string | number;
}

export async function applyRefundWebhook(data: RefundEventData | undefined) {
  if (!data?.transaction_reference) return;

  const payment = await Payment.findOne({ reference: data.transaction_reference }).select("_id").lean();
  if (!payment) return;

  const open = await Refund.find({
    payment: payment._id,
    method: "paystack",
    status: { $nin: FINAL },
  })
    .sort({ createdAt: -1 })
    .lean();

  // The event carries an amount, which tells two partial refunds apart
  const wanted = data.amount === undefined ? NaN : Number(data.amount);
  const refund = open.find((r) => r.amount === wanted) ?? open[0];
  if (!refund) return;

  let status = mapStatus(data.status);

  // For a refund we hold a Paystack id for, ask Paystack what really happened
  if (refund.paystack?.refundId) {
    try {
      const remote = await fetchRefund(refund.paystack.refundId);
      status = mapStatus(remote.status) ?? status;
    } catch {
      // The signed event is the fallback
    }
  }

  if (status) await moveRefund(refund._id, status, "webhook");
}

// A person asks Paystack how a refund is going
export async function syncRefund(paymentReference: string, refundId: string) {
  if (!Types.ObjectId.isValid(refundId)) throw ApiError.badRequest("Invalid refund id");

  const refund = await Refund.findOne({ _id: refundId, paymentReference }).lean();
  if (!refund) throw ApiError.notFound("Refund not found");
  if (refund.method !== "paystack") {
    throw ApiError.conflict("This refund was recorded by hand, so there is nothing to check");
  }
  if (FINAL.includes(refund.status)) return refund;
  if (!refund.paystack?.refundId) {
    throw ApiError.conflict("This refund has no Paystack reference. Check it on the Paystack dashboard.");
  }

  const remote = await fetchRefund(refund.paystack.refundId);
  const status = mapStatus(remote.status);
  if (status) {
    await moveRefund(refund._id, status, "sync", { patch: { "paystack.lastStatus": remote.status } });
  }

  return Refund.findById(refundId).lean();
}