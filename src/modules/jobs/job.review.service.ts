import { Types } from "mongoose";
import { ApiError } from "@/utils/ApiError";
import { logAudit, type AuditContext } from "@/modules/audit/audit.service";
import { Booking } from "@/modules/bookings/booking.model";
import { getBookingDetail } from "@/modules/bookings/booking.admin.service";
import { lookupKey } from "@/modules/bookings/booking.service";

// Staff mark a problem the technician flagged as followed up
export async function resolveIssue(
  idOrRef: string,
  issueId: string,
  resolution: string,
  ctx: AuditContext
) {
  const key = lookupKey(idOrRef);
  if (!key) throw ApiError.notFound("Booking not found");
  if (!Types.ObjectId.isValid(issueId)) throw ApiError.badRequest("Invalid problem id");

  const id = new Types.ObjectId(issueId);

  // Atomic: only an open problem on this booking can be resolved, and only once
  const resolved = await Booking.findOneAndUpdate(
    { ...key, "job.issues": { $elemMatch: { _id: id, resolvedAt: { $exists: false } } } },
    {
      $set: {
        "job.issues.$[i].resolvedAt": new Date(),
        "job.issues.$[i].resolvedBy": new Types.ObjectId(ctx.actorId),
        "job.issues.$[i].resolution": resolution,
      },
    },
    { arrayFilters: [{ "i._id": id, "i.resolvedAt": { $exists: false } }], new: true }
  )
    .select("_id reference")
    .lean();

  if (!resolved) {
    const booking = await Booking.findOne(key).select("job.issues").lean();
    if (!booking) throw ApiError.notFound("Booking not found");

    const issue = (booking.job?.issues ?? []).find((i) => String(i._id) === issueId);
    if (!issue) throw ApiError.notFound("Problem not found");
    throw ApiError.conflict("This problem was already marked as followed up");
  }

  // The flag comes off only when no problem is left open. A problem raised a moment ago keeps it on.
  await Booking.updateOne(
    {
      _id: resolved._id,
      "job.issues": { $not: { $elemMatch: { resolvedAt: { $exists: false } } } },
    },
    { $unset: { jobIssueOpen: 1 } }
  );

  await logAudit(ctx, {
    action: "booking.issue_resolved",
    entityType: "Booking",
    entityId: resolved._id,
    metadata: { reference: resolved.reference, resolution },
  });

  return getBookingDetail(String(resolved._id));
}