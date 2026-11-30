import type { Types } from "mongoose";
import { STATUS_PHRASES } from "@/constants/booking";
import { MAX_QUOTE_TOTAL, type QuoteStatus } from "@/constants/quote";
import { ApiError } from "@/utils/ApiError";
import { addDays, formatLongDate, lagosNow } from "@/utils/lagosTime";
import { formatNaira } from "@/utils/money";
import { inTransaction } from "@/utils/transaction";
import { logAudit, type AuditContext } from "@/modules/audit/audit.service";
import { Booking } from "@/modules/bookings/booking.model";
import {
  lookupKey,
  present as presentBooking,
  transitionBooking,
} from "@/modules/bookings/booking.service";
import { Quotation, type IQuotation } from "@/modules/quotes/quote.model";
import type { CreateQuoteInput } from "@/modules/quotes/quote.schemas";

const actorOf = (ctx: AuditContext) => ({ id: ctx.actorId, role: ctx.actorRole });

function keyOrThrow(idOrRef: string) {
  const key = lookupKey(idOrRef);
  if (!key) throw ApiError.notFound("Booking not found");
  return key;
}

const isPastDue = (q: Pick<IQuotation, "status" | "validUntil">) =>
  q.status === "sent" && q.validUntil < lagosNow().date;

// What a customer gets to see: no internal fields, and no names of who made or withdrew it
function forCustomer(quote: IQuotation) {
  const { createdBy, createdByRole, withdrawnReason, withdrawnBy, customer, ...rest } = quote;
  void createdBy;
  void createdByRole;
  void withdrawnReason;
  void withdrawnBy;
  void customer;

  return { ...rest, isExpired: isPastDue(quote) };
}

// Expiry

// Moves a quote that ran out to "expired", and its booking back to "needs a quote".
// Safe to run more than once, and from several places at the same time.
async function expireQuote(quoteId: Types.ObjectId): Promise<boolean> {
  const today = lagosNow().date;

  return inTransaction(async (session) => {
    const quote = await Quotation.findOneAndUpdate(
      { _id: quoteId, status: "sent", validUntil: { $lt: today } },
      { $set: { status: "expired", respondedAt: new Date() } },
      { new: true, session }
    ).lean();
    if (!quote) return false;

    // If the booking was cancelled in the meantime, there is nothing to move back
    await transitionBooking({ _id: quote.booking }, "awaiting_quotation", null, {
      fromOnly: ["quote_sent"],
      note: `The quote expired on ${formatLongDate(quote.validUntil)}. We will send a new one.`,
      session,
    });
    return true;
  });
}

async function expireIfNeeded(bookingId: Types.ObjectId) {
  const stale = await Quotation.findOne({
    booking: bookingId,
    status: "sent",
    validUntil: { $lt: lagosNow().date },
  })
    .select("_id")
    .lean();

  if (stale) await expireQuote(stale._id);
}

// Run on a timer, so expired quotes are closed even when nobody opens them
export async function sweepExpiredQuotes(limit = 100): Promise<number> {
  const stale = await Quotation.find({ status: "sent", validUntil: { $lt: lagosNow().date } })
    .select("_id")
    .limit(limit)
    .lean();

  let expired = 0;
  for (const quote of stale) {
    if (await expireQuote(quote._id)) expired++;
  }
  return expired;
}

// Why an accept or decline found nothing to act on
async function explainNoOpenQuote(bookingId: Types.ObjectId): Promise<never> {
  const [booking, latest] = await Promise.all([
    Booking.findById(bookingId).select("status").lean(),
    Quotation.findOne({ booking: bookingId }).sort({ version: -1 }).select("status").lean(),
  ]);

  if (booking && (booking.status === "cancelled" || booking.status === "rejected")) {
    throw ApiError.conflict(`This booking is ${STATUS_PHRASES[booking.status]}`);
  }

  const messages: Record<QuoteStatus, string> = {
    accepted: "You already accepted this quote",
    declined: "You already declined this quote. We will send a revised one.",
    expired: "This quote has expired. We will send a new one.",
    withdrawn: "This quote was withdrawn. A new one is on the way.",
    sent: "This quote can no longer be answered",
  };

  throw ApiError.conflict(latest ? messages[latest.status] : "There is no quote to answer yet");
}

// Customer

async function ownedBooking(userId: string, idOrRef: string) {
  const booking = await Booking.findOne({ ...keyOrThrow(idOrRef), customer: userId })
    .select("_id")
    .lean();
  // Someone else's booking looks exactly like one that does not exist
  if (!booking) throw ApiError.notFound("Booking not found");
  return booking;
}

export async function listMyQuotes(userId: string, idOrRef: string) {
  const booking = await ownedBooking(userId, idOrRef);
  await expireIfNeeded(booking._id);

  const quotes = await Quotation.find({ booking: booking._id })
    .sort({ version: -1 })
    .select("-__v")
    .lean();

  return quotes.map(forCustomer);
}

export async function acceptMyQuote(userId: string, idOrRef: string) {
  const booking = await ownedBooking(userId, idOrRef);
  await expireIfNeeded(booking._id);

  const result = await inTransaction(async (session) => {
    const quote = await Quotation.findOneAndUpdate(
      { booking: booking._id, status: "sent", validUntil: { $gte: lagosNow().date } },
      { $set: { status: "accepted", respondedAt: new Date() } },
      { new: true, session }
    ).lean();
    if (!quote) return null;

    const updated = await transitionBooking(
      { _id: booking._id, customer: userId },
      "awaiting_payment",
      { id: userId, role: "customer" },
      { fromOnly: ["quote_sent"], note: `You accepted the quote of ${formatNaira(quote.total)}.`, session }
    );

    // Throwing here undoes the quote update above as well
    if (!updated) throw ApiError.conflict("This booking can no longer take that action");
    return { quote, booking: updated };
  });

  if (!result) return explainNoOpenQuote(booking._id);
  return { quote: forCustomer(result.quote), booking: presentBooking(result.booking) };
}

export async function declineMyQuote(userId: string, idOrRef: string, reason?: string) {
  const booking = await ownedBooking(userId, idOrRef);
  await expireIfNeeded(booking._id);

  const result = await inTransaction(async (session) => {
    const quote = await Quotation.findOneAndUpdate(
      { booking: booking._id, status: "sent" },
      {
        $set: {
          status: "declined",
          respondedAt: new Date(),
          ...(reason ? { declineReason: reason } : {}),
        },
      },
      { new: true, session }
    ).lean();
    if (!quote) return null;

    const updated = await transitionBooking(
      { _id: booking._id, customer: userId },
      "awaiting_quotation",
      { id: userId, role: "customer" },
      {
        fromOnly: ["quote_sent"],
        note: "You declined the quote. We will prepare a revised one.",
        session,
      }
    );

    if (!updated) throw ApiError.conflict("This booking can no longer take that action");
    return { quote, booking: updated };
  });

  if (!result) return explainNoOpenQuote(booking._id);
  return { quote: forCustomer(result.quote), booking: presentBooking(result.booking) };
}

// Staff

function computeTotals(input: CreateQuoteInput) {
  const items = input.items.map((item) => ({
    label: item.label,
    quantity: item.quantity,
    unitPrice: item.unitPrice,
    amount: item.quantity * item.unitPrice,
  }));

  const subtotal = items.reduce((sum, item) => sum + item.amount, 0);

  if (input.discount > subtotal) {
    const message = "The discount cannot be more than the items total";
    throw ApiError.badRequest(message, { discount: message });
  }

  const total = subtotal - input.discount;

  if (total <= 0) {
    const message = "The total must be more than zero";
    throw ApiError.badRequest(message, { items: message });
  }

  if (total > MAX_QUOTE_TOTAL) {
    const message = `The total cannot be more than ${formatNaira(MAX_QUOTE_TOTAL)}`;
    throw ApiError.badRequest(message, { items: message });
  }

  return { items, subtotal, discount: input.discount, total };
}

export async function listBookingQuotes(idOrRef: string) {
  const booking = await Booking.findOne(keyOrThrow(idOrRef)).select("_id").lean();
  if (!booking) throw ApiError.notFound("Booking not found");

  await expireIfNeeded(booking._id);

  const quotes = await Quotation.find({ booking: booking._id })
    .sort({ version: -1 })
    .populate("createdBy", "fullName role")
    .populate("withdrawnBy", "fullName role")
    .select("-__v")
    .lean();

  return quotes.map((quote) => ({ ...quote, isExpired: isPastDue(quote) }));
}

export async function createQuote(idOrRef: string, input: CreateQuoteInput, ctx: AuditContext) {
  const key = keyOrThrow(idOrRef);
  const totals = computeTotals(input);
  const validUntil = addDays(lagosNow().date, input.validDays);

  const quote = await inTransaction(async (session) => {
    const booking = await Booking.findOne(key)
      .select("_id customer reference status")
      .session(session)
      .lean();
    if (!booking) throw ApiError.notFound("Booking not found");

    // Only a booking that is waiting for a quote can be sent one
    const moved = await transitionBooking(key, "quote_sent", actorOf(ctx), {
      fromOnly: ["awaiting_quotation"],
      note: `A quote of ${formatNaira(totals.total)} is ready. It is valid until ${formatLongDate(validUntil)}.`,
      session,
    });

    if (!moved) {
      throw ApiError.conflict(
        booking.status === "quote_sent"
          ? "A quote is already waiting for the customer. Withdraw it before sending another."
          : booking.status === "pending_review"
            ? "Approve the request before sending a quote"
            : `Cannot send a quote for a booking that is ${STATUS_PHRASES[booking.status]}`
      );
    }

    const last = await Quotation.findOne({ booking: booking._id })
      .sort({ version: -1 })
      .select("version")
      .session(session)
      .lean();

    const [created] = await Quotation.create(
      [
        {
          booking: booking._id,
          customer: booking.customer,
          bookingReference: booking.reference,
          version: (last?.version ?? 0) + 1,
          ...totals,
          notes: input.notes,
          validUntil,
          status: "sent",
          createdBy: ctx.actorId,
          createdByRole: ctx.actorRole,
        },
      ],
      { session }
    );

    return created.toObject();
  });

  await logAudit(ctx, {
    action: "quote.sent",
    entityType: "Booking",
    entityId: quote.booking,
    metadata: {
      reference: quote.bookingReference,
      version: quote.version,
      total: quote.total,
      validUntil: quote.validUntil,
    },
  });

  return quote;
}

export async function withdrawCurrentQuote(idOrRef: string, reason: string, ctx: AuditContext) {
  const key = keyOrThrow(idOrRef);

  const quote = await inTransaction(async (session) => {
    const booking = await Booking.findOne(key).select("_id").session(session).lean();
    if (!booking) throw ApiError.notFound("Booking not found");

    const withdrawn = await Quotation.findOneAndUpdate(
      { booking: booking._id, status: "sent" },
      {
        $set: {
          status: "withdrawn",
          respondedAt: new Date(),
          withdrawnReason: reason,
          withdrawnBy: ctx.actorId,
        },
      },
      { new: true, session }
    ).lean();
    if (!withdrawn) throw ApiError.conflict("There is no open quote to withdraw");

    const moved = await transitionBooking(key, "awaiting_quotation", actorOf(ctx), {
      fromOnly: ["quote_sent"],
      // The customer reads this, so it stays neutral. Your reason is kept internally.
      note: "The quote was withdrawn so it can be corrected. A new quote is on the way.",
      session,
    });
    if (!moved) throw ApiError.conflict("This booking can no longer take that action");

    return withdrawn;
  });

  await logAudit(ctx, {
    action: "quote.withdrawn",
    entityType: "Booking",
    entityId: quote.booking,
    metadata: { reference: quote.bookingReference, version: quote.version, reason },
  });

  return quote;
}