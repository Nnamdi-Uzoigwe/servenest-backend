import {
  Types,
  type UpdateQuery,
  type QueryFilter,
} from "mongoose";
import {
  BOOKING_WINDOWS,
  type BookingStatus,
  type JobPhotoKind,
  type JobStage,
} from "@/constants/booking";
import type { Role } from "@/constants/enums";
import { ApiError } from "@/utils/ApiError";
import { formatLongDate, lagosNow } from "@/utils/lagosTime";
import { inTransaction } from "@/utils/transaction";
import { assertOwnedAsset, deleteAsset } from "@/services/cloudinary.service";
import { logAudit, type AuditContext } from "@/modules/audit/audit.service";
import { Booking, type IBooking, type IStatusEvent } from "@/modules/bookings/booking.model";
import { recordEarning } from "@/modules/earnings/earnings.service";
import { lookupKey, transitionBooking } from "@/modules/bookings/booking.service";
import {
  groupOf,
  presentJob,
  stageOf,
  type JobGroup,
} from "@/modules/jobs/job.presenter";
import type { IssueInput, ListJobsQuery, PhotoInput } from "@/modules/jobs/job.schemas";
import { TechnicianProfile } from "@/modules/technicians/technicianProfile.model";
import { User } from "@/modules/users/user.model";

const VISIBLE: BookingStatus[] = ["assigned", "ongoing", "completed"];
const WORKING: BookingStatus[] = ["assigned", "ongoing"];
// While the job is in these stages, the technician can add and change evidence
const EVIDENCE_STAGES: JobStage[] = ["accepted", "on_the_way", "arrived", "in_progress"];

const MAX_PER_KIND = 6;
const MAX_PHOTOS = 12;
const MAX_NOTES = 20;
const MAX_ISSUES = 5;

const today = () => lagosNow().date;
const update = (u: object) => u as unknown as UpdateQuery<IBooking>;
const actorOf = (ctx: AuditContext) => ({ id: ctx.actorId, role: "technician" as Role });

function ownKey(profileId: string, ref: string) {
  const key = lookupKey(ref);
  if (!key) throw ApiError.notFound("Job not found");

  // The technician filter is what keeps one technician out of another's jobs.
  // A job that is not theirs looks exactly like one that does not exist.
  return { ...key, technician: profileId };
}

async function techName(userId: string): Promise<string> {
  const user = await User.findById(userId).select("fullName").lean();
  return user?.fullName ?? "Your technician";
}

// A step that stays inside the "assigned" status, so the customer's history gets a line for it
const progressEvent = (ctx: AuditContext, note: string): IStatusEvent => ({
  status: "assigned",
  at: new Date(),
  by: new Types.ObjectId(ctx.actorId),
  byRole: "technician",
  note,
});

async function explainMiss(key: Record<string, unknown>, verb: string): Promise<never> {
  const job = await Booking.findOne({ ...key, status: { $in: VISIBLE } })
    .select("status")
    .lean();
  if (!job) throw ApiError.notFound("Job not found");

  throw ApiError.conflict(
    job.status === "completed"
      ? "This job is already complete"
      : `You cannot ${verb} this job right now. It may have just moved on, so reload it.`
  );
}

// Reading

const WINDOW_RANK = Object.fromEntries(BOOKING_WINDOWS.map((w, i) => [w, i])) as Record<string, number>;

function groupFilter(
  profileId: string,
  group: JobGroup | undefined,
  t: string
): QueryFilter<IBooking> {
  const base: QueryFilter<IBooking> = {
    technician: profileId,
  };

  switch (group) {
    case "new":
      return {
        ...base,
        status: "assigned",
        jobStage: "assigned",
      };

    case "upcoming":
      return {
        ...base,
        status: "assigned",
        jobStage: "accepted",
        preferredDate: { $gt: t },
      };

    case "active":
      return {
        ...base,
        $or: [
          { status: "ongoing" },
          {
            status: "assigned",
            jobStage: { $in: ["on_the_way", "arrived"] },
          },
          {
            status: "assigned",
            jobStage: "accepted",
            preferredDate: { $lte: t },
          },
        ],
      };

    case "completed":
      return {
        ...base,
        status: "completed",
      };

    default:
      return {
        ...base,
        status: { $in: VISIBLE },
      };
  }
}

export async function listJobs(profileId: string, q: ListJobsQuery) {
  const t = today();
  const filter = groupFilter(profileId, q.group, t);

  const [rows, total] = await Promise.all([
    Booking.find(filter)
      .sort(q.group === "completed" ? { "job.completedAt": -1, _id: -1 } : { preferredDate: 1, _id: 1 })
      .skip((q.page - 1) * q.limit)
      .limit(q.limit)
      .populate("customer", "fullName")
      .lean(),
    Booking.countDocuments(filter),
  ]);

  if (q.group !== "completed") {
    // Morning, afternoon, evening: the order of the day, not the alphabet
    rows.sort(
      (a, b) =>
        a.preferredDate.localeCompare(b.preferredDate) ||
        WINDOW_RANK[a.preferredWindow] - WINDOW_RANK[b.preferredWindow]
    );
  }

  return {
    items: rows.map((row) => presentJob(row as unknown as IBooking, t, false)),
    pagination: { page: q.page, limit: q.limit, total, pages: Math.ceil(total / q.limit) },
  };
}

// The numbers and the next job for the technician's dashboard
export async function jobSummary(profileId: string) {
  const t = today();

  const [fresh, upcoming, active, completed] = await Promise.all(
    (["new", "upcoming", "active", "completed"] as const).map((g) =>
      Booking.countDocuments(groupFilter(profileId, g, t))
    )
  );

  let next: ReturnType<typeof presentJob> | null = null;
  for (const group of ["active", "new", "upcoming"] as const) {
    if (next) break;

    const rows = await Booking.find(groupFilter(profileId, group, t))
      .sort({ preferredDate: 1 })
      .limit(10)
      .populate("customer", "fullName")
      .lean();

    rows.sort(
      (a, b) =>
        a.preferredDate.localeCompare(b.preferredDate) ||
        WINDOW_RANK[a.preferredWindow] - WINDOW_RANK[b.preferredWindow]
    );
    if (rows[0]) next = presentJob(rows[0] as unknown as IBooking, t, false);
  }

  return { counts: { new: fresh, upcoming, active, completed }, next };
}

export async function getJob(profileId: string, ref: string) {
  const job = await Booking.findOne({ ...ownKey(profileId, ref), status: { $in: VISIBLE } })
    .populate("customer", "fullName")
    .lean();
  if (!job) throw ApiError.notFound("Job not found");

  return presentJob(job as unknown as IBooking, today(), true);
}

// Accepting and declining

export async function acceptJob(profileId: string, ref: string, ctx: AuditContext) {
  const key = ownKey(profileId, ref);
  const name = await techName(ctx.actorId);

  const accepted = await Booking.findOneAndUpdate(
    { ...key, status: "assigned", jobStage: "assigned" },
    update({
      $set: { jobStage: "accepted", "job.acceptedAt": new Date() },
      $push: { statusHistory: progressEvent(ctx, `${name} accepted your job.`) },
    }),
    { new: true }
  )
    .select("_id")
    .lean();

  if (!accepted) return explainMiss(key, "accept");
  return getJob(profileId, ref);
}

export async function declineJob(profileId: string, ref: string, reason: string, ctx: AuditContext) {
  const key = ownKey(profileId, ref);

  const declined = await transitionBooking({ ...key, jobStage: "assigned" }, "confirmed", actorOf(ctx), {
    fromOnly: ["assigned"],
    // The customer reads this, so it stays neutral. The reason goes to the staff log.
    note: "We are finding you a technician.",
    unset: {
      technician: 1,
      technicianUser: 1,
      assignedAt: 1,
      assignedBy: 1,
      holdsSlot: 1,
      jobStage: 1,
      job: 1,
    },
    push: {
      assignmentHistory: {
        type: "declined",
        technician: new Types.ObjectId(profileId),
        by: new Types.ObjectId(ctx.actorId),
        byRole: "technician",
        at: new Date(),
        note: reason,
      },
    },
  });

  if (!declined) {
    const job = await Booking.findOne({ ...key, status: { $in: VISIBLE } })
      .select("jobStage")
      .lean();
    if (!job) throw ApiError.notFound("Job not found");
    throw ApiError.conflict(
      "You have already accepted this job. Contact the dispatch team if you cannot do it."
    );
  }

  await logAudit(ctx, {
    action: "job.declined",
    entityType: "Booking",
    entityId: declined._id,
    metadata: { reference: declined.reference, reason },
  });

  return { declined: true, reference: declined.reference };
}

// Moving through the job

interface StepConfig {
  from: JobStage;
  to: JobStage;
  field: string;
  verb: string;
  note: (name: string) => string;
  // Not before the day of the job
  needsDay?: boolean;
}

async function step(profileId: string, ref: string, ctx: AuditContext, cfg: StepConfig) {
  const key = ownKey(profileId, ref);

  if (cfg.needsDay) {
    const job = await Booking.findOne({ ...key, status: "assigned" }).select("preferredDate").lean();
    if (!job) return explainMiss(key, cfg.verb);

    if (today() < job.preferredDate) {
      throw ApiError.conflict(`You can set off from ${formatLongDate(job.preferredDate)}`);
    }
  }

  const name = await techName(ctx.actorId);

  const moved = await Booking.findOneAndUpdate(
    { ...key, status: "assigned", jobStage: cfg.from },
    update({
      $set: { jobStage: cfg.to, [`job.${cfg.field}`]: new Date() },
      $push: { statusHistory: progressEvent(ctx, cfg.note(name)) },
    }),
    { new: true }
  )
    .select("_id")
    .lean();

  if (!moved) return explainMiss(key, cfg.verb);
  return getJob(profileId, ref);
}

export const setOffForJob = (profileId: string, ref: string, ctx: AuditContext) =>
  step(profileId, ref, ctx, {
    from: "accepted",
    to: "on_the_way",
    field: "onTheWayAt",
    verb: "set off for",
    needsDay: true,
    note: (name) => `${name} is on the way.`,
  });

export const arriveAtJob = (profileId: string, ref: string, ctx: AuditContext) =>
  step(profileId, ref, ctx, {
    from: "on_the_way",
    to: "arrived",
    field: "arrivedAt",
    verb: "mark as arrived at",
    note: (name) => `${name} has arrived.`,
  });

export async function startJob(profileId: string, ref: string, ctx: AuditContext) {
  const key = ownKey(profileId, ref);

  const started = await transitionBooking({ ...key, jobStage: "arrived" }, "ongoing", actorOf(ctx), {
    fromOnly: ["assigned"],
    note: "Work has started.",
    set: { jobStage: "in_progress", "job.startedAt": new Date() },
  });

  if (!started) return explainMiss(key, "start");
  return getJob(profileId, ref);
}

export async function completeJob(
  profileId: string,
  ref: string,
  summary: string,
  ctx: AuditContext
) {
  const key = ownKey(profileId, ref);

  // One all-or-nothing unit: the job closes and the technician's count goes up, or neither happens.
  // The "after" photo is part of the condition itself, so it cannot be skipped by a stale screen.
  const done = await inTransaction(async (session) => {
    const closed = await transitionBooking(
      { ...key, jobStage: "in_progress", "job.photos": { $elemMatch: { kind: "after" } } },
      "completed",
      actorOf(ctx),
      {
        fromOnly: ["ongoing"],
        note: "The job is complete.",
        set: { jobStage: "completed", "job.completedAt": new Date(), "job.summary": summary },
        session,
      }
    );
    if (!closed) return null;

    await TechnicianProfile.updateOne({ _id: profileId }, { $inc: { completedJobsCount: 1 } }, { session });

    // The job and its earning are written together, or neither is
    await recordEarning(closed, profileId, session);
    return closed;
  });

  if (!done) {
    const job = await Booking.findOne({ ...key, status: { $in: VISIBLE } })
      .select("status jobStage job.photos")
      .lean();
    if (!job) throw ApiError.notFound("Job not found");

    if (job.status === "completed") throw ApiError.conflict("This job is already complete");
    if (stageOf(job) !== "in_progress") {
      throw ApiError.conflict("Start the work before you complete the job");
    }
    if (!(job.job?.photos ?? []).some((p) => p.kind === "after")) {
      throw ApiError.conflict("Add at least one photo of the finished work first");
    }
    throw ApiError.conflict("This job just changed. Reload it and try again.");
  }

  await logAudit(ctx, {
    action: "job.completed",
    entityType: "Booking",
    entityId: done._id,
    metadata: { reference: done.reference },
  });

  return getJob(profileId, ref);
}

// Evidence: photos, notes and flagged issues, until the job is complete

const evidenceFilter = (key: Record<string, unknown>) => ({
  ...key,
  status: { $in: WORKING },
  jobStage: { $in: EVIDENCE_STAGES },
});

async function explainEvidenceMiss(key: Record<string, unknown>): Promise<never> {
  const job = await Booking.findOne({ ...key, status: { $in: VISIBLE } })
    .select("status jobStage")
    .lean();
  if (!job) throw ApiError.notFound("Job not found");

  if (job.status === "completed") {
    throw ApiError.conflict("This job is complete, so photos and notes can no longer be changed");
  }
  if (stageOf(job) === "assigned") throw ApiError.conflict("Accept the job first");
  throw ApiError.conflict("This job just changed. Reload it and try again.");
}

export async function addPhoto(profileId: string, ref: string, userId: string, input: PhotoInput) {
  // The photo must come from this technician's own upload folder
  assertOwnedAsset("job_photo", userId, { url: input.url, publicId: input.publicId });
  const key = ownKey(profileId, ref);

  const current = await Booking.findOne(evidenceFilter(key)).select("job.photos").lean();
  if (!current) return explainEvidenceMiss(key);

  const sameKind = (current.job?.photos ?? []).filter((p) => p.kind === input.kind).length;
  if (sameKind >= MAX_PER_KIND) {
    throw ApiError.conflict(`You can add up to ${MAX_PER_KIND} ${input.kind} photos`);
  }

  // Atomic: refuses the same photo twice, and refuses going past the total
  const added = await Booking.findOneAndUpdate(
    {
      ...evidenceFilter(key),
      "job.photos.publicId": { $ne: input.publicId },
      [`job.photos.${MAX_PHOTOS - 1}`]: { $exists: false },
    },
    update({
      $push: {
        "job.photos": { kind: input.kind, url: input.url, publicId: input.publicId, at: new Date() },
      },
    }),
    { new: true }
  )
    .select("_id")
    .lean();

  if (!added) throw ApiError.conflict("That photo was already added, or the job has too many photos");
  return getJob(profileId, ref);
}

export async function removePhoto(profileId: string, ref: string, photoId: string) {
  if (!Types.ObjectId.isValid(photoId)) throw ApiError.badRequest("Invalid photo id");
  const key = ownKey(profileId, ref);

  // Returns the job as it was before the pull, so the file can be deleted from Cloudinary
  const before = await Booking.findOneAndUpdate(
    { ...evidenceFilter(key), "job.photos._id": photoId },
    update({ $pull: { "job.photos": { _id: photoId } } })
  )
    .select("job.photos")
    .lean();

  if (!before) return explainEvidenceMiss(key);

  const removed = before.job?.photos.find((p) => String(p._id) === photoId);
  if (removed) void deleteAsset(removed.publicId);

  return getJob(profileId, ref);
}

export async function addNote(profileId: string, ref: string, text: string) {
  const key = ownKey(profileId, ref);

  const added = await Booking.findOneAndUpdate(
    { ...evidenceFilter(key), [`job.notes.${MAX_NOTES - 1}`]: { $exists: false } },
    update({ $push: { "job.notes": { text, at: new Date() } } }),
    { new: true }
  )
    .select("_id")
    .lean();

  if (!added) {
    const current = await Booking.findOne(evidenceFilter(key)).select("_id").lean();
    if (!current) return explainEvidenceMiss(key);
    throw ApiError.conflict(`You can add up to ${MAX_NOTES} notes`);
  }
  return getJob(profileId, ref);
}

export async function flagIssue(profileId: string, ref: string, userId: string, input: IssueInput) {
  if (input.photo) assertOwnedAsset("job_photo", userId, input.photo);
  const key = ownKey(profileId, ref);

  const flagged = await Booking.findOneAndUpdate(
    { ...evidenceFilter(key), [`job.issues.${MAX_ISSUES - 1}`]: { $exists: false } },
    update({
      $push: {
        "job.issues": {
          note: input.note,
          ...(input.photo ? { photo: input.photo } : {}),
          at: new Date(),
        },
      },
      $set: { jobIssueOpen: true },
    }),
    { new: true }
  )
    .select("_id")
    .lean();

  if (!flagged) {
    const current = await Booking.findOne(evidenceFilter(key)).select("_id").lean();
    if (!current) return explainEvidenceMiss(key);
    throw ApiError.conflict(`You can flag up to ${MAX_ISSUES} issues on one job`);
  }
  return getJob(profileId, ref);
}

export { groupOf };
export type { JobPhotoKind };