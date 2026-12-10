import { Types } from "mongoose";
import {
  BOOKING_WINDOWS,
  STATUS_PHRASES,
  WINDOW_HOURS,
  type BookingStatus,
  type BookingWindow,
} from "@/constants/booking";
import type { Weekday } from "@/constants/enums";
import { ApiError } from "@/utils/ApiError";
import { addDays } from "@/utils/lagosTime";
import { escapeRegex } from "@/utils/regex";
import { logAudit, type AuditContext } from "@/modules/audit/audit.service";
import { Service } from "@/modules/catalog/service.model";
import { Booking, type IAssignmentEvent, type IStatusEvent } from "@/modules/bookings/booking.model";
import { getBookingDetail } from "@/modules/bookings/booking.admin.service";
import { lookupKey, transitionBooking } from "@/modules/bookings/booking.service";
import type { AssignInput, ReassignInput } from "@/modules/dispatch/dispatch.schemas";
import { TechnicianProfile, type ITechnicianProfile } from "@/modules/technicians/technicianProfile.model";
import { User } from "@/modules/users/user.model";

const DAY_NAMES: Weekday[] = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];

const isDuplicateKey = (err: unknown) => (err as { code?: number } | null)?.code === 11000;

const actorOf = (ctx: AuditContext) => ({ id: ctx.actorId, role: ctx.actorRole });

// Everything about a booking that matching and assigning need
interface JobContext {
  bookingId: Types.ObjectId;
  reference: string;
  status: BookingStatus;
  categoryId: string | null;
  categoryName: string;
  state: string;
  city: string;
  date: string;
  window: BookingWindow;
  // The technician profile holding it now, if any
  technicianId?: string;
}

async function loadContext(idOrRef: string): Promise<JobContext> {
  const key = lookupKey(idOrRef);
  if (!key) throw ApiError.notFound("Booking not found");

  const booking = await Booking.findOne(key)
    .select("reference status service serviceSnapshot address preferredDate preferredWindow technician")
    .lean();
  if (!booking) throw ApiError.notFound("Booking not found");

  const service = await Service.findById(booking.service).select("category").lean();

  return {
    bookingId: booking._id,
    reference: booking.reference,
    status: booking.status,
    categoryId: service ? String(service.category) : null,
    categoryName: booking.serviceSnapshot.categoryName,
    state: booking.address.state,
    city: booking.address.city,
    date: booking.preferredDate,
    window: booking.preferredWindow,
    technicianId: booking.technician ? String(booking.technician) : undefined,
  };
}

// Fit

type FitInput = Pick<
  ITechnicianProfile,
  "serviceCategories" | "specializations" | "workingLocations" | "weeklyAvailability" | "isAvailable"
>;

type AreaFit = "city" | "state" | "none";
// "unknown" means the technician has set no working hours at all
type HoursFit = "full" | "partial" | "none" | "unknown";

const toHours = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h + m / 60;
};

const weekdayOf = (date: string): Weekday => DAY_NAMES[new Date(`${date}T00:00:00Z`).getUTCDay()];

const mondayOf = (date: string) => {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return addDays(date, -((day + 6) % 7));
};

function hoursFit(slots: FitInput["weeklyAvailability"], date: string, window: BookingWindow): HoursFit {
  if (slots.length === 0) return "unknown";

  const day = weekdayOf(date);
  const win = WINDOW_HOURS[window];
  let best: HoursFit = "none";

  for (const slot of slots) {
    if (slot.day !== day) continue;
    const start = toHours(slot.startTime);
    const end = toHours(slot.endTime);

    if (start <= win.start && end >= win.end) return "full";
    if (end > win.start && start < win.end) best = "partial";
  }
  return best;
}

function areaFit(locations: FitInput["workingLocations"], state: string, city: string): AreaFit {
  const inState = locations.filter((l) => l.state.trim().toLowerCase() === state.trim().toLowerCase());
  if (inState.length === 0) return "none";

  const wanted = city.trim().toLowerCase();
  const cityMatch = inState.some((l) => {
    const listed = l.city.trim().toLowerCase();
    return listed === wanted || listed.includes(wanted) || wanted.includes(listed);
  });
  return cityMatch ? "city" : "state";
}

function fitFor(profile: FitInput, job: JobContext) {
  const wantedName = job.categoryName.trim().toLowerCase();
  const service =
    (job.categoryId !== null && profile.serviceCategories.some((id) => String(id) === job.categoryId)) ||
    profile.specializations.some((s) => s.trim().toLowerCase() === wantedName);

  const area = areaFit(profile.workingLocations, job.state, job.city);
  const hours = hoursFit(profile.weeklyAvailability, job.date, job.window);

  // Warnings need a reason to assign anyway. Notes are only for information.
  const warnings: string[] = [];
  const notes: string[] = [];

  if (!profile.isAvailable) warnings.push("Has switched off new jobs");
  if (!service) warnings.push("Does not offer this service");
  if (area === "none") warnings.push(`Does not work in ${job.state}`);
  else if (area === "state") notes.push(`Works in ${job.state}, but ${job.city} is not on their list`);

  if (hours === "none") warnings.push("Not available on this day and time");
  else if (hours === "partial") notes.push("Available for only part of this time window");
  else if (hours === "unknown") notes.push("No working hours set");

  return { service, area, hours, warnings, notes };
}

// Load

interface TechnicianLoad {
  // Jobs held in the Monday to Sunday week of the booking
  week: number;
  // The reference of the booking holding each window on the booking's day, if any
  windows: Record<BookingWindow, string | null>;
}

const emptyLoad = (): TechnicianLoad => ({
  week: 0,
  windows: { morning: null, afternoon: null, evening: null },
});

async function loadSlots(technicianIds: Types.ObjectId[], job: JobContext) {
  const monday = mondayOf(job.date);

  const rows = await Booking.find({
    technician: { $in: technicianIds },
    holdsSlot: true,
    preferredDate: { $gte: monday, $lte: addDays(monday, 6) },
    // The booking being assigned does not count against its own technician
    _id: { $ne: job.bookingId },
  })
    .select("technician reference preferredDate preferredWindow")
    .lean();

  const loads = new Map<string, TechnicianLoad>();
  for (const row of rows) {
    const id = String(row.technician);
    const load = loads.get(id) ?? emptyLoad();
    load.week += 1;
    if (row.preferredDate === job.date) load.windows[row.preferredWindow] = row.reference;
    loads.set(id, load);
  }
  return loads;
}

interface PopulatedUser {
  _id: Types.ObjectId;
  fullName: string;
  phone?: string;
  avatar?: { url: string; publicId: string };
  status: "active" | "suspended";
}

// Candidates

export async function listCandidates(idOrRef: string, search?: string) {
  const job = await loadContext(idOrRef);

  const filter: Record<string, unknown> = { approvalStatus: "approved" };
  if (search) {
    const rx = new RegExp(escapeRegex(search), "i");
    filter.user = { $in: await User.find({ role: "technician", fullName: rx }).distinct("_id") };
  }

  const profiles = await TechnicianProfile.find(filter)
    .populate("user", "fullName phone avatar status")
    .limit(200)
    .lean();

  const active = profiles.filter(
    (p) => (p.user as unknown as PopulatedUser | null)?.status === "active"
  );
  const loads = await loadSlots(
    active.map((p) => p._id),
    job
  );

  const candidates = active.map((p) => {
    const user = p.user as unknown as PopulatedUser;
    const fit = fitFor(p, job);
    const load = loads.get(String(p._id)) ?? emptyLoad();
    const clash = load.windows[job.window];

    return {
      technicianId: String(p._id),
      name: user.fullName,
      phone: user.phone,
      avatarUrl: user.avatar?.url,
      yearsOfExperience: p.yearsOfExperience,
      specializations: p.specializations,
      ratingAverage: p.ratingAverage,
      completedJobsCount: p.completedJobsCount,
      fit: { service: fit.service, area: fit.area, hours: fit.hours },
      warnings: fit.warnings,
      notes: fit.notes,
      conflict: clash ? { reference: clash } : null,
      day: {
        morning: !!load.windows.morning,
        afternoon: !!load.windows.afternoon,
        evening: !!load.windows.evening,
      },
      jobsThisWeek: load.week,
      acceptingJobs: p.isAvailable,
      isCurrent: job.technicianId === String(p._id),
      level: clash ? ("busy" as const) : fit.warnings.length > 0 ? ("check" as const) : ("good" as const),
    };
  });

  const score = (c: (typeof candidates)[number]) =>
    (c.conflict ? -100 : 0) +
    (c.fit.service ? 4 : 0) +
    (c.fit.area === "city" ? 3 : c.fit.area === "state" ? 1 : 0) +
    (c.fit.hours === "full" ? 3 : c.fit.hours === "partial" || c.fit.hours === "unknown" ? 1 : 0);

  candidates.sort(
    (a, b) => score(b) - score(a) || a.jobsThisWeek - b.jobsThisWeek || a.name.localeCompare(b.name)
  );

  return {
    booking: {
      reference: job.reference,
      status: job.status,
      date: job.date,
      window: job.window,
      category: job.categoryName,
      state: job.state,
      city: job.city,
    },
    candidates,
  };
}

// Assigning

async function loadAssignable(technicianId: string) {
  const profile = await TechnicianProfile.findById(technicianId)
    .populate("user", "fullName status")
    .lean();
  if (!profile) throw ApiError.notFound("Technician not found");

  const user = profile.user as unknown as PopulatedUser | null;
  if (!user || profile.approvalStatus !== "approved" || user.status !== "active") {
    throw ApiError.conflict("This technician is not approved to take jobs");
  }
  return { profile, user };
}

// Mismatches need a reason. Returns the reason to record, or undefined when the match is clean.
function overrideFor(profile: FitInput, job: JobContext, overrideReason?: string) {
  const fit = fitFor(profile, job);
  if (fit.warnings.length === 0) return undefined;

  if (!overrideReason) {
    throw new ApiError(409, `${fit.warnings.join(". ")}. Add a reason to assign anyway.`, {
      overrideReason: "Add a reason to assign this technician anyway",
      warnings: fit.warnings,
    });
  }
  return overrideReason;
}

// A friendly message first. The database index is the backstop for two requests at once.
async function assertNoClash(technicianId: Types.ObjectId, name: string, job: JobContext) {
  const clash = await Booking.findOne({
    technician: technicianId,
    holdsSlot: true,
    preferredDate: job.date,
    preferredWindow: job.window,
    _id: { $ne: job.bookingId },
  })
    .select("reference")
    .lean();

  if (clash) {
    throw ApiError.conflict(`${name} already has ${clash.reference} in the ${job.window} window on that day`);
  }
}

const raceMessage = (name: string) => `${name} was just given another job in that time window`;

function assignmentEvent(
  type: IAssignmentEvent["type"],
  technician: Types.ObjectId,
  ctx: AuditContext,
  extra: { previous?: string; note?: string; override?: string } = {}
) {
  return {
    type,
    technician,
    ...(extra.previous ? { previousTechnician: extra.previous } : {}),
    by: ctx.actorId,
    byRole: ctx.actorRole,
    at: new Date(),
    ...(extra.note ? { note: extra.note } : {}),
    ...(extra.override ? { override: extra.override } : {}),
  };
}

function assignmentFields(
  tech: { profile: { _id: Types.ObjectId }; user: { _id: Types.ObjectId } },
  ctx: AuditContext
) {
  return {
    technician: tech.profile._id,
    technicianUser: tech.user._id,
    assignedAt: new Date(),
    assignedBy: ctx.actorId,
    holdsSlot: true,
    jobStage: "assigned" as const,
  };
}

async function explainMiss(idOrRef: string, verb: string): Promise<never> {
  const key = lookupKey(idOrRef);
  const current = key ? await Booking.findOne(key).select("status").lean() : null;
  if (!current) throw ApiError.notFound("Booking not found");

  throw ApiError.conflict(
    `Cannot ${verb} a booking that is ${STATUS_PHRASES[current.status]}. It may have just changed, so reload it.`
  );
}

export async function assignBooking(idOrRef: string, input: AssignInput, ctx: AuditContext) {
  const job = await loadContext(idOrRef);

  if (job.status !== "confirmed") {
    throw ApiError.conflict(
      job.status === "assigned"
        ? "This booking already has a technician. Use reassign to change it."
        : `Cannot assign a booking that is ${STATUS_PHRASES[job.status]}`
    );
  }

  const tech = await loadAssignable(input.technicianId);
  const override = overrideFor(tech.profile, job, input.overrideReason);
  await assertNoClash(tech.profile._id, tech.user.fullName, job);

  let updated;
  try {
    updated = await transitionBooking({ _id: job.bookingId }, "assigned", actorOf(ctx), {
      fromOnly: ["confirmed"],
      note: `${tech.user.fullName} was assigned to your job.`,
      set: assignmentFields(tech, ctx),
      push: { assignmentHistory: assignmentEvent("assigned", tech.profile._id, ctx, { override }) },
    });
  } catch (err) {
    if (isDuplicateKey(err)) throw ApiError.conflict(raceMessage(tech.user.fullName));
    throw err;
  }

  if (!updated) return explainMiss(idOrRef, "assign");

  await logAudit(ctx, {
    action: "booking.assigned",
    entityType: "Booking",
    entityId: updated._id,
    metadata: {
      reference: updated.reference,
      technician: tech.user.fullName,
      ...(override ? { override } : {}),
    },
  });

  return getBookingDetail(String(updated._id));
}

export async function reassignBooking(idOrRef: string, input: ReassignInput, ctx: AuditContext) {
  const job = await loadContext(idOrRef);

  if (job.status !== "assigned" || !job.technicianId) {
    throw ApiError.conflict(`Cannot reassign a booking that is ${STATUS_PHRASES[job.status]}`);
  }
  if (job.technicianId === input.technicianId) {
    throw ApiError.badRequest("Choose a different technician", {
      technicianId: "This technician already has the job",
    });
  }

  const tech = await loadAssignable(input.technicianId);
  const override = overrideFor(tech.profile, job, input.overrideReason);
  await assertNoClash(tech.profile._id, tech.user.fullName, job);

  const event: IStatusEvent = {
    status: "assigned",
    at: new Date(),
    by: new Types.ObjectId(ctx.actorId),
    byRole: ctx.actorRole,
    note: `Your technician changed. ${tech.user.fullName} will now take your job.`,
  };

  let updated;
  try {
    // Only applies if the same technician still holds the job, so two reassignments cannot cross
    updated = await Booking.findOneAndUpdate(
      { _id: job.bookingId, status: "assigned", technician: job.technicianId },
      {
        $set: assignmentFields(tech, ctx),
        // The new technician starts fresh: acceptance times and evidence belonged to the old one
        $unset: { job: 1, jobIssueOpen: 1 },
        $push: {
          statusHistory: event,
          assignmentHistory: assignmentEvent("reassigned", tech.profile._id, ctx, {
            previous: job.technicianId,
            note: input.reason,
            override,
          }),
        },
      },
      { new: true }
    )
      .select("_id reference")
      .lean();
  } catch (err) {
    if (isDuplicateKey(err)) throw ApiError.conflict(raceMessage(tech.user.fullName));
    throw err;
  }

  if (!updated) return explainMiss(idOrRef, "reassign");

  await logAudit(ctx, {
    action: "booking.reassigned",
    entityType: "Booking",
    entityId: updated._id,
    metadata: {
      reference: updated.reference,
      technician: tech.user.fullName,
      reason: input.reason,
      ...(override ? { override } : {}),
    },
  });

  return getBookingDetail(String(updated._id));
}

export async function unassignBooking(idOrRef: string, reason: string, ctx: AuditContext) {
  const job = await loadContext(idOrRef);

  if (job.status !== "assigned" || !job.technicianId) {
    throw ApiError.conflict(`Cannot unassign a booking that is ${STATUS_PHRASES[job.status]}`);
  }

  const updated = await transitionBooking(
    { _id: job.bookingId, technician: job.technicianId },
    "confirmed",
    actorOf(ctx),
    {
      fromOnly: ["assigned"],
      // The customer reads this, so it stays neutral. Your reason is kept internally.
      note: "We are finding you a technician.",
      unset: {
        technician: 1,
        technicianUser: 1,
        assignedAt: 1,
        assignedBy: 1,
        holdsSlot: 1,
        jobStage: 1,
        job: 1,
        jobIssueOpen: 1,
      },
      push: {
        assignmentHistory: assignmentEvent("unassigned", new Types.ObjectId(job.technicianId), ctx, {
          note: reason,
        }),
      },
    }
  );

  if (!updated) return explainMiss(idOrRef, "unassign");

  await logAudit(ctx, {
    action: "booking.unassigned",
    entityType: "Booking",
    entityId: updated._id,
    metadata: { reference: updated.reference, reason },
  });

  return getBookingDetail(String(updated._id));
}

// Until online payment exists (Phase 4), an administrator can confirm a booking that was paid another way
export async function confirmBookingManually(idOrRef: string, reason: string, ctx: AuditContext) {
  const key = lookupKey(idOrRef);
  if (!key) throw ApiError.notFound("Booking not found");

  const updated = await transitionBooking(key, "confirmed", actorOf(ctx), {
    fromOnly: ["awaiting_payment"],
    note: "Your booking was confirmed by our team.",
    set: { manualConfirmation: { reason, by: ctx.actorId, at: new Date() } },
  });

  if (!updated) return explainMiss(idOrRef, "confirm");

  await logAudit(ctx, {
    action: "booking.confirmed_manually",
    entityType: "Booking",
    entityId: updated._id,
    metadata: { reference: updated.reference, reason },
  });

  return getBookingDetail(String(updated._id));
}