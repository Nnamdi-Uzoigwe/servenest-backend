export const REFERENCE_RELATIONSHIPS = [
  "previous_employer",
  "colleague",
  "past_customer",
  "community_leader",
  "relative",
  "other",
] as const;
export type ReferenceRelationship = (typeof REFERENCE_RELATIONSHIPS)[number];

export const REFERENCE_OUTCOMES = ["pending", "vouched", "unreachable", "declined"] as const;
export type ReferenceOutcome = (typeof REFERENCE_OUTCOMES)[number];

export const MIN_REFERENCES = 2;
export const MAX_REFERENCES = 3;

export const REJECTION_REASON_CODES = [
  "id_missing",
  "id_unclear",
  "id_mismatch",
  "certificate_needed",
  "details_incomplete",
  "references_needed",
  "reference_unreachable",
  "other",
] as const;
export type RejectionReasonCode = (typeof REJECTION_REASON_CODES)[number];

// Written to the technician, who reads them in the app
export const REJECTION_REASON_LABELS: Record<Exclude<RejectionReasonCode, "other">, string> = {
  id_missing: "Your government ID is missing.",
  id_unclear: "Your government ID photo is not clear enough to read.",
  id_mismatch: "The name on your ID does not match your application.",
  certificate_needed: "A trade certificate is needed for the services you chose.",
  details_incomplete: "Some of your application details are incomplete.",
  references_needed: "We need two references we can reach.",
  reference_unreachable: "We could not reach one of your references.",
};

// One readable message from the ticked reasons and the optional note
export function describeRejection(reasons: readonly RejectionReasonCode[], note?: string): string {
  const parts: string[] = [];

  for (const code of reasons) {
    if (code !== "other") parts.push(REJECTION_REASON_LABELS[code]);
  }
  if (note) parts.push(note);

  return parts.join(" ");
}