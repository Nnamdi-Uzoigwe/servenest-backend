import { Types } from "mongoose";
import {
  TECHNICIAN_APPROVAL_STATUSES,
  type Role,
  type TechnicianApprovalStatus,
} from "@/constants/enums";
import {
  MIN_REFERENCES,
  describeRejection,
  type RejectionReasonCode,
} from "@/constants/trust";
import { ApiError } from "@/utils/ApiError";
import { escapeRegex } from "@/utils/regex";
import { User } from "@/modules/users/user.model";
import { TechnicianProfile } from "@/modules/technicians/technicianProfile.model";
import { logAudit, type AuditContext } from "@/modules/audit/audit.service";
import type {
  ListTechniciansQuery,
  ReferenceCheckInput,
  RejectInput,
} from "@/modules/technicians/technician.schemas";

const USER_FIELDS = "fullName email phone avatar isEmailVerified status suspendedReason createdAt";

// Queries

export async function listTechnicians(q: ListTechniciansQuery) {
  const filter: Record<string, unknown> = {};
  if (q.status) filter.approvalStatus = q.status;

  if (q.search) {
    const rx = new RegExp(escapeRegex(q.search), "i");
    const userIds = await User.find({
      role: "technician",
      $or: [{ fullName: rx }, { email: rx }, { phone: rx }],
    }).distinct("_id");
    filter.user = { $in: userIds };
  }

  // The _id tie-breaker keeps pages stable when two applications share a timestamp
  const sort =
    q.sort === "oldest" ? { createdAt: 1, _id: 1 } : { createdAt: -1, _id: -1 };

  const [items, total] = await Promise.all([
    TechnicianProfile.find(filter)
      .sort(sort as Record<string, 1 | -1>)
      .skip((q.page - 1) * q.limit)
      .limit(q.limit)
      .populate("user", USER_FIELDS)
      .lean(),
    TechnicianProfile.countDocuments(filter),
  ]);

  return {
    items,
    pagination: { page: q.page, limit: q.limit, total, pages: Math.ceil(total / q.limit) },
  };
}

export async function getTechnician(id: string) {
  const profile = await TechnicianProfile.findById(id)
    .populate("user", USER_FIELDS)
    .populate("reviewedBy", "fullName email")
    .populate("references.checkedBy", "fullName")
    .lean();
  if (!profile) throw ApiError.notFound("Technician not found");
  return profile;
}

export async function getTechnicianStats() {
  const rows = await TechnicianProfile.aggregate<{ _id: TechnicianApprovalStatus; count: number }>([
    { $group: { _id: "$approvalStatus", count: { $sum: 1 } } },
  ]);

  const stats = Object.fromEntries(TECHNICIAN_APPROVAL_STATUSES.map((s) => [s, 0])) as Record<
    TechnicianApprovalStatus,
    number
  >;
  for (const r of rows) stats[r._id] = r.count;

  return { ...stats, total: Object.values(stats).reduce((a, b) => a + b, 0) };
}

// A reference's phone number belongs to a third party, so only administrators see it in full
const maskPhone = (phone: string) =>
  phone.length <= 6 ? "***" : `${phone.slice(0, 4)}${"*".repeat(phone.length - 6)}${phone.slice(-2)}`;

export function redactForRole<T extends { references?: { phone: string }[] }>(doc: T, role: Role): T {
  if (role === "admin" || !doc.references) return doc;

  return {
    ...doc,
    references: doc.references.map((r) => ({ ...r, phone: maskPhone(r.phone) })),
  } as T;
}

// Transitions

type Action = "approve" | "reject" | "suspend" | "reactivate";

const TRANSITIONS: Record<
  Action,
  { from: TechnicianApprovalStatus[]; to: TechnicianApprovalStatus; audit: string }
> = {
  approve: { from: ["pending", "rejected"], to: "approved", audit: "technician.approved" },
  reject: { from: ["pending"], to: "rejected", audit: "technician.rejected" },
  suspend: { from: ["approved"], to: "suspended", audit: "technician.suspended" },
  reactivate: { from: ["suspended"], to: "approved", audit: "technician.reactivated" },
};

interface TransitionExtra {
  // Extra conditions the profile must meet inside the same atomic update
  filter?: Record<string, unknown>;
  set?: Record<string, unknown>;
  unset?: Record<string, 1>;
  metadata?: (before: { references: { outcome: string }[] }) => Record<string, unknown>;
  // Called when nothing matched, to explain why. It must throw.
  explainMiss?: () => Promise<void>;
}

async function transition(id: string, action: Action, ctx: AuditContext, extra: TransitionExtra = {}) {
  const rule = TRANSITIONS[action];

  const $set: Record<string, unknown> = {
    approvalStatus: rule.to,
    reviewedBy: ctx.actorId,
    reviewedAt: new Date(),
    ...extra.set,
  };
  const $unset: Record<string, 1> = { ...extra.unset };

  // Atomic: only updates if the profile is still in an allowed starting status and meets every extra
  // condition. Returns the document as it was BEFORE the update.
  const before = await TechnicianProfile.findOneAndUpdate(
    { _id: id, approvalStatus: { $in: rule.from }, ...extra.filter },
    { $set, ...(Object.keys($unset).length > 0 ? { $unset } : {}) }
  );

  if (!before) {
    if (extra.explainMiss) await extra.explainMiss();

    const current = await TechnicianProfile.findById(id).select("approvalStatus");
    if (!current) throw ApiError.notFound("Technician not found");
    throw ApiError.conflict(`Cannot ${action} a technician whose status is "${current.approvalStatus}"`);
  }

  // Keep the account block in sync with the approval status
  if (action === "suspend") {
    await User.updateOne(
      { _id: before.user },
      {
        $set: { status: "suspended", suspendedReason: $set.suspensionReason, refreshTokens: [] },
      }
    );
  } else if (action === "reactivate") {
    await User.updateOne(
      { _id: before.user },
      { $set: { status: "active" }, $unset: { suspendedReason: 1 } }
    );
  }

  await logAudit(ctx, {
    action: rule.audit,
    entityType: "TechnicianProfile",
    entityId: before._id,
    metadata: {
      technicianUserId: String(before.user),
      from: before.approvalStatus,
      to: rule.to,
      ...extra.metadata?.(before),
    },
  });

  return getTechnician(id);
}

// Approval

// Checked inside the approving update itself, so a reference changing a moment earlier cannot slip through:
// a government ID is on file, and at least two references have vouched.
const APPROVAL_PRECONDITIONS: Record<string, unknown> = {
  "documents.type": "id_card",
  $expr: {
    $gte: [
      {
        $size: {
          $filter: {
            input: { $ifNull: ["$references", []] },
            as: "r",
            cond: { $eq: ["$$r.outcome", "vouched"] },
          },
        },
      },
      MIN_REFERENCES,
    ],
  },
};

async function explainApprovalMiss(id: string): Promise<void> {
  const profile = await TechnicianProfile.findById(id)
    .select("approvalStatus documents.type references.outcome")
    .lean();
  if (!profile) throw ApiError.notFound("Technician not found");

  if (profile.approvalStatus !== "pending" && profile.approvalStatus !== "rejected") {
    throw ApiError.conflict(`Cannot approve a technician whose status is "${profile.approvalStatus}"`);
  }
  if (!profile.documents.some((d) => d.type === "id_card")) {
    throw ApiError.conflict("This technician has not uploaded a government ID yet");
  }
  const vouched = (profile.references ?? []).filter((r) => r.outcome === "vouched").length;
  if (vouched < MIN_REFERENCES) {
    throw ApiError.conflict(
      `Two references must be reached and recorded as vouching. ${vouched} of ${MIN_REFERENCES} so far.`
    );
  }

  throw ApiError.conflict("This technician just changed. Reload the page and try again.");
}

export const approveTechnician = (id: string, ctx: AuditContext) =>
  transition(id, "approve", ctx, {
    filter: APPROVAL_PRECONDITIONS,
    set: { verification: { idReviewed: true, verifiedAt: new Date(), verifiedBy: ctx.actorId } },
    unset: { rejectionReason: 1, rejectionReasons: 1, suspensionReason: 1 },
    explainMiss: () => explainApprovalMiss(id),
    metadata: (before) => ({
      idReviewed: true,
      referencesVouched: before.references.filter((r) => r.outcome === "vouched").length,
    }),
  });

// Rejection

function normalizeRejection(input: RejectInput): { reasons: RejectionReasonCode[]; note?: string } {
  let reasons = [...new Set(input.reasons ?? [])];
  let note = input.note;

  // The earlier dashboard sends one written reason
  if (reasons.length === 0 && input.reason) {
    reasons = ["other"];
    note = input.reason;
  }

  if (reasons.includes("other") && (!note || note.length < 5)) {
    throw ApiError.badRequest("Explain what is wrong", {
      note: "Add a note of at least 5 characters",
    });
  }

  return { reasons, note };
}

export function rejectTechnician(id: string, input: RejectInput, ctx: AuditContext) {
  const { reasons, note } = normalizeRejection(input);

  return transition(id, "reject", ctx, {
    set: { rejectionReason: describeRejection(reasons, note), rejectionReasons: reasons },
    unset: { suspensionReason: 1, verification: 1 },
    metadata: () => ({ reasons, ...(note ? { note } : {}) }),
  });
}

// Suspending and reactivating

export const suspendTechnician = (id: string, reason: string, ctx: AuditContext) =>
  transition(id, "suspend", ctx, {
    set: { suspensionReason: reason },
    metadata: () => ({ reason }),
  });

export const reactivateTechnician = (id: string, ctx: AuditContext) =>
  transition(id, "reactivate", ctx, {
    unset: { rejectionReason: 1, rejectionReasons: 1, suspensionReason: 1 },
  });

// References

export async function recordReferenceCheck(
  profileId: string,
  referenceId: string,
  input: ReferenceCheckInput,
  ctx: AuditContext
) {
  if (!Types.ObjectId.isValid(referenceId)) throw ApiError.badRequest("Invalid reference id");

  const needsNote = input.outcome === "unreachable" || input.outcome === "declined";
  if (needsNote && (!input.note || input.note.length < 5)) {
    throw ApiError.badRequest("Add a short note", { note: "Add a note of at least 5 characters" });
  }

  const set: Record<string, unknown> = { "references.$.outcome": input.outcome };
  const unset: Record<string, 1> = {};

  if (input.outcome === "pending") {
    // Putting it back to waiting clears the earlier result
    unset["references.$.note"] = 1;
    unset["references.$.checkedBy"] = 1;
    unset["references.$.checkedAt"] = 1;
  } else {
    set["references.$.checkedBy"] = ctx.actorId;
    set["references.$.checkedAt"] = new Date();
    if (input.note) set["references.$.note"] = input.note;
    else unset["references.$.note"] = 1;
  }

  // Results can be recorded while an application is pending or rejected, and are frozen after that
  const updated = await TechnicianProfile.findOneAndUpdate(
    {
      _id: profileId,
      approvalStatus: { $in: ["pending", "rejected"] },
      "references._id": referenceId,
    },
    { $set: set, ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}) },
    { new: true }
  );

  if (!updated) {
    const profile = await TechnicianProfile.findById(profileId)
      .select("approvalStatus references._id")
      .lean();
    if (!profile) throw ApiError.notFound("Technician not found");
    if (!(profile.references ?? []).some((r) => String(r._id) === referenceId)) {
      throw ApiError.notFound("Reference not found");
    }
    throw ApiError.conflict(
      `References can only be updated while an application is pending or rejected. This one is ${profile.approvalStatus}.`
    );
  }

  const reference = updated.references.find((r) => String(r._id) === referenceId);

  await logAudit(ctx, {
    action: "technician.reference_checked",
    entityType: "TechnicianProfile",
    entityId: updated._id,
    metadata: {
      technicianUserId: String(updated.user),
      referenceName: reference?.name,
      outcome: input.outcome,
      noted: !!input.note,
    },
  });

  return getTechnician(profileId);
}

export const isValidId = (id: string) => Types.ObjectId.isValid(id);