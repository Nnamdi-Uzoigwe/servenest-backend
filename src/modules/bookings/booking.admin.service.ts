import { Types, type PopulateOptions } from "mongoose";
import {
  BOOKING_STATUSES,
  HISTORY_STATUSES,
  OPEN_STATUSES,
  STATUS_PHRASES,
  type BookingStatus,
  type BookingWindow,
} from "@/constants/booking";
import { ApiError } from "@/utils/ApiError";
import { formatLongDate } from "@/utils/lagosTime";
import { escapeRegex } from "@/utils/regex";
import { refundAfterCancellation } from "@/modules/payments/refund.service";
import { logAudit, type AuditContext } from "@/modules/audit/audit.service";
import { Service } from "@/modules/catalog/service.model";
import { User } from "@/modules/users/user.model";
import { Booking, type IStatusEvent } from "@/modules/bookings/booking.model";
import { assertSchedule, lookupKey, transitionBooking } from "@/modules/bookings/booking.service";
import type { AdminBookingsQuery, RescheduleInput } from "@/modules/bookings/booking.admin.schemas";
import { closeQuotesForBooking } from "@/modules/quotes/quote.cleanup";

const CUSTOMER_FIELDS = "fullName email phone avatar";

// The assigned technician, and the person behind their profile
const TECHNICIAN_POPULATE: PopulateOptions = {
  path: "technician",
  select: "user ratingAverage completedJobsCount yearsOfExperience",
  populate: { path: "user", select: "fullName email phone avatar" },
};

// Until a technician is assigned, a job can move to another day. Phase 3 adds a conflict
// check for assigned jobs, since moving those can clash with the technician's other work.
const RESCHEDULABLE: BookingStatus[] = [
  "pending_review",
  "awaiting_quotation",
  "quote_sent",
  "awaiting_payment",
  "confirmed",
  "assigned",
];

const WINDOW_NAMES: Record<BookingWindow, string> = {
  morning: "Morning",
  afternoon: "Afternoon",
  evening: "Evening",
};

const actorOf = (ctx: AuditContext) => ({ id: ctx.actorId, role: ctx.actorRole });

function keyOrThrow(idOrRef: string) {
  const key = lookupKey(idOrRef);
  if (!key) throw ApiError.notFound("Booking not found");
  return key;
}

async function explainFailure(key: Record<string, string>, verb: string): Promise<never> {
  const current = await Booking.findOne(key).select("status").lean();
  if (!current) throw ApiError.notFound("Booking not found");
  throw ApiError.conflict(`Cannot ${verb} a booking that is ${STATUS_PHRASES[current.status]}`);
}

// Reading

export async function listBookings(q: AdminBookingsQuery) {
  const filter: Record<string, unknown> = {};

  if (q.status) filter.status = q.status;
  else if (q.group === "open") filter.status = { $in: OPEN_STATUSES };
  else if (q.group === "history") filter.status = { $in: HISTORY_STATUSES };

  if (q.from || q.to) {
    filter.preferredDate = {
      ...(q.from ? { $gte: q.from } : {}),
      ...(q.to ? { $lte: q.to } : {}),
    };
  }

  // Bookings keep the service they were made for, so a category filter goes through its services
  if (q.category) {
    filter.service = { $in: await Service.find({ category: q.category }).distinct("_id") };
  }

  if (q.issue) filter.jobIssueOpen = true;
  if (q.state) filter["address.state"] = q.state;
  if (q.city) filter["address.city"] = new RegExp(escapeRegex(q.city), "i");

  if (q.q) {
    const rx = new RegExp(escapeRegex(q.q), "i");
    const customerIds = await User.find({
      role: "customer",
      $or: [{ fullName: rx }, { email: rx }, { phone: rx }],
    }).distinct("_id");

    filter.$or = [
      { reference: rx },
      { "serviceSnapshot.name": rx },
      { customer: { $in: customerIds } },
    ];
  }

  // The _id tie-breaker keeps pages stable when two bookings share a timestamp
  const sort: Record<string, 1 | -1> =
    q.sort === "oldest"
      ? { createdAt: 1, _id: 1 }
      : q.sort === "scheduled"
        ? { preferredDate: 1, createdAt: 1, _id: 1 }
        : { createdAt: -1, _id: -1 };

  const [items, total] = await Promise.all([
    Booking.find(filter)
      .sort(sort)
      .skip((q.page - 1) * q.limit)
      .limit(q.limit)
      .populate("customer", CUSTOMER_FIELDS)
      .populate(TECHNICIAN_POPULATE)
      .select("-__v -clientRequestId -statusHistory -assignmentHistory -job")
      .lean(),
    Booking.countDocuments(filter),
  ]);

  return {
    items,
    pagination: { page: q.page, limit: q.limit, total, pages: Math.ceil(total / q.limit) },
  };
}

export async function getBookingStats() {
  const rows = await Booking.aggregate<{ _id: BookingStatus; count: number }>([
    { $group: { _id: "$status", count: { $sum: 1 } } },
  ]);

  const stats = Object.fromEntries(BOOKING_STATUSES.map((s) => [s, 0])) as Record<BookingStatus, number>;
  for (const row of rows) stats[row._id] = row.count;

  const openIssues = await Booking.countDocuments({ jobIssueOpen: true });

  return { ...stats, total: Object.values(stats).reduce((a, b) => a + b, 0), openIssues };
}

export async function getBookingDetail(idOrRef: string) {
  const key = keyOrThrow(idOrRef);

  const booking = await Booking.findOne(key)
    .populate("customer", `${CUSTOMER_FIELDS} isEmailVerified status createdAt`)
    .populate("statusHistory.by", "fullName role")
    .populate(TECHNICIAN_POPULATE)
    .populate("assignmentHistory.by", "fullName role")
    .populate("job.issues.resolvedBy", "fullName")
    .populate({
      path: "assignmentHistory.technician",
      select: "user",
      populate: { path: "user", select: "fullName" },
    })
    .populate({
      path: "assignmentHistory.previousTechnician",
      select: "user",
      populate: { path: "user", select: "fullName" },
    })
    .select("-__v -clientRequestId")
    .lean();

  if (!booking) throw ApiError.notFound("Booking not found");
  return booking;
}

// Decisions

export async function approveBooking(idOrRef: string, ctx: AuditContext) {
  const key = keyOrThrow(idOrRef);

  const updated = await transitionBooking(key, "awaiting_quotation", actorOf(ctx), {
    fromOnly: ["pending_review"],
    note: "Your request was approved. We are preparing your quote.",
  });
  if (!updated) return explainFailure(key, "approve");

  await logAudit(ctx, {
    action: "booking.approved",
    entityType: "Booking",
    entityId: updated._id,
    metadata: { reference: updated.reference, to: "awaiting_quotation" },
  });

  return getBookingDetail(String(updated._id));
}

export async function rejectBooking(idOrRef: string, reason: string, ctx: AuditContext) {
  const key = keyOrThrow(idOrRef);

  const updated = await transitionBooking(key, "rejected", actorOf(ctx), {
    fromOnly: ["pending_review"],
    note: reason,
    set: { rejectionReason: reason },
  });
  if (!updated) return explainFailure(key, "reject");

  await logAudit(ctx, {
    action: "booking.rejected",
    entityType: "Booking",
    entityId: updated._id,
    metadata: { reference: updated.reference, to: "rejected", reason },
  });

  return getBookingDetail(String(updated._id));
}

export async function cancelBookingByStaff(idOrRef: string, reason: string, ctx: AuditContext) {
  const key = keyOrThrow(idOrRef);

  // The lifecycle map decides which statuses can be cancelled. A job in progress cannot.
  const updated = await transitionBooking(key, "cancelled", actorOf(ctx), {
    note: reason,
    set: { cancellation: { by: "admin", reason, at: new Date() } },
  });
    if (!updated) return explainFailure(key, "cancel");

  // Paid and no technician yet: refunded in full. Otherwise the payment is flagged for a decision.
  await refundAfterCancellation(updated, "staff");
  await closeQuotesForBooking(updated._id);

  await logAudit(ctx, {
    action: "booking.cancelled",
    entityType: "Booking",
    entityId: updated._id,
    metadata: { reference: updated.reference, to: "cancelled", reason, by: "staff" },
  });

  return getBookingDetail(String(updated._id));
}

export async function rescheduleBooking(idOrRef: string, input: RescheduleInput, ctx: AuditContext) {
  const key = keyOrThrow(idOrRef);

  // The same rules the customer's app follows: today to 60 days ahead, and no window that has passed
  assertSchedule(input.preferredDate, input.preferredWindow);

  const before = await Booking.findOne(key)
    .select("status preferredDate preferredWindow reference")
    .lean();
  if (!before) throw ApiError.notFound("Booking not found");

  if (!RESCHEDULABLE.includes(before.status)) {
    throw ApiError.conflict(
      `Cannot reschedule a booking that is ${STATUS_PHRASES[before.status]}`
    );
  }

  if (before.preferredDate === input.preferredDate && before.preferredWindow === input.preferredWindow) {
    const message = "That is already the booked date and time";
    throw ApiError.badRequest(message, { preferredDate: message });
  }

  const note =
    `Rescheduled to ${formatLongDate(input.preferredDate)}, ${WINDOW_NAMES[input.preferredWindow]}.` +
    (input.note ? ` ${input.note}` : "");

  const event: IStatusEvent = {
    status: before.status,
    at: new Date(),
    by: new Types.ObjectId(ctx.actorId),
    byRole: ctx.actorRole,
    note,
  };

    const run = () =>
    Booking.findOneAndUpdate(
      {
        ...key,
        status: before.status,
        preferredDate: before.preferredDate,
        preferredWindow: before.preferredWindow,
      },
      {
        $set: { preferredDate: input.preferredDate, preferredWindow: input.preferredWindow },
        $push: { statusHistory: event },
      },
      { new: true }
    )
      .select("_id reference")
      .lean();

  let updated;
  try {
    updated = await run();
  } catch (err) {
    // The assigned technician already holds that date and window on another booking
    if ((err as { code?: number } | null)?.code === 11000) {
      throw ApiError.conflict(
        "The assigned technician already has a job in that time window. Reassign or unassign first."
      );
    }
    throw err;
  }

  if (!updated) {
    throw ApiError.conflict("This booking just changed. Reload it and try again.");
  }

  await logAudit(ctx, {
    action: "booking.rescheduled",
    entityType: "Booking",
    entityId: updated._id,
    metadata: {
      reference: updated.reference,
      from: { date: before.preferredDate, window: before.preferredWindow },
      to: { date: input.preferredDate, window: input.preferredWindow },
      ...(input.note ? { note: input.note } : {}),
    },
  });

  return getBookingDetail(String(updated._id));
}