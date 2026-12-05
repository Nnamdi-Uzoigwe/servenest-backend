import { ApiError } from "@/utils/ApiError";
import { normalizePhone } from "@/utils/phone";
import type { IReference } from "@/modules/technicians/technicianProfile.model";
import type { ReferenceInput } from "@/modules/technicians/reference.schemas";

// A reference cannot be the technician, and the same person cannot be listed twice
export function validateReferences(input: ReferenceInput[], ownPhone?: string): ReferenceInput[] {
  const own = ownPhone ? normalizePhone(ownPhone) : null;
  const seen = new Set<string>();

  for (const ref of input) {
    const key = normalizePhone(ref.phone);

    if (own && key === own) {
      throw ApiError.badRequest("Check your references", {
        references: "A reference cannot use your own phone number",
      });
    }
    if (seen.has(key)) {
      throw ApiError.badRequest("Check your references", {
        references: "Each reference needs a different phone number",
      });
    }
    seen.add(key);
  }

  return input.map((ref) => ({ ...ref, phone: ref.phone.replace(/[\s-]/g, "") }));
}

type StoredReference = Pick<
  IReference,
  "_id" | "name" | "phone" | "outcome" | "note" | "checkedBy" | "checkedAt"
>;

// When a technician edits their list, someone who is still on it keeps the result staff recorded.
// Someone new starts as pending.
export function mergeReferences(existing: StoredReference[], input: ReferenceInput[]) {
  return input.map((ref) => {
    const key = normalizePhone(ref.phone);
    const name = ref.name.trim().toLowerCase();
    const same = existing.find(
      (e) => normalizePhone(e.phone) === key && e.name.trim().toLowerCase() === name
    );

    if (!same) {
      return {
        name: ref.name,
        phone: ref.phone,
        relationship: ref.relationship,
        outcome: "pending" as const,
      };
    }

    return {
      _id: same._id,
      name: same.name,
      phone: same.phone,
      relationship: ref.relationship,
      outcome: same.outcome,
      ...(same.note ? { note: same.note } : {}),
      ...(same.checkedBy ? { checkedBy: same.checkedBy } : {}),
      ...(same.checkedAt ? { checkedAt: same.checkedAt } : {}),
    };
  });
}