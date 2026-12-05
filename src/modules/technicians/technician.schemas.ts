import { z } from "zod";
import { TECHNICIAN_APPROVAL_STATUSES } from "@/constants/enums";
import { REFERENCE_OUTCOMES, REJECTION_REASON_CODES } from "@/constants/trust";

export const listTechniciansQuerySchema = z.object({
  status: z.enum(TECHNICIAN_APPROVAL_STATUSES).optional(),
  search: z.string().trim().min(1).max(100).optional(),
  sort: z.enum(["newest", "oldest"]).default("newest"),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// Used for suspending
export const reasonSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(5, "Give a reason of at least 5 characters")
    .max(500, "Reason is too long"),
});

// Approving means the reviewer looked at the ID. The references are checked from what was recorded.
export const approveSchema = z.object({
  idReviewed: z.boolean().refine((v) => v === true, "Confirm that you checked the ID"),
});

export const rejectSchema = z
  .object({
    reasons: z.array(z.enum(REJECTION_REASON_CODES)).max(REJECTION_REASON_CODES.length).optional(),
    note: z.string().trim().max(500, "Keep the note under 500 characters").optional(),
    // The earlier dashboard sends one written reason, which is still accepted
    reason: z
      .string()
      .trim()
      .min(5, "Give a reason of at least 5 characters")
      .max(500, "Reason is too long")
      .optional(),
  })
  .refine((v) => (v.reasons && v.reasons.length > 0) || !!v.reason, {
    message: "Choose at least one reason",
    path: ["reasons"],
  });

export const referenceCheckSchema = z.object({
  outcome: z.enum(REFERENCE_OUTCOMES),
  note: z.string().trim().max(300, "Keep the note under 300 characters").optional(),
});

export type ListTechniciansQuery = z.infer<typeof listTechniciansQuerySchema>;
export type RejectInput = z.infer<typeof rejectSchema>;
export type ReferenceCheckInput = z.infer<typeof referenceCheckSchema>;