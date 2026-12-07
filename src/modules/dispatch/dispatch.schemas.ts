import { z } from "zod";
import { OBJECT_ID } from "@/modules/catalog/catalog.schemas";

const technicianId = z.string().regex(OBJECT_ID, "Choose a technician");

const reason = z
  .string()
  .trim()
  .min(5, "Give a reason of at least 5 characters")
  .max(300, "Keep the reason under 300 characters");

export const candidatesQuerySchema = z.object({
  q: z.string().trim().min(1).max(100).optional(),
});

export const assignSchema = z.object({
  technicianId,
  // Needed when the technician is outside the job's service, area or hours
  overrideReason: reason.optional(),
});

export const reassignSchema = z.object({
  technicianId,
  overrideReason: reason.optional(),
  // Why the job is moving. Kept internal.
  reason,
});

// Used to unassign, and to confirm a booking manually. Kept internal.
export const reasonOnlySchema = z.object({ reason });

export type AssignInput = z.infer<typeof assignSchema>;
export type ReassignInput = z.infer<typeof reassignSchema>;