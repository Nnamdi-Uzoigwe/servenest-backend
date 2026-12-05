import { z } from "zod";
import { MAX_REFERENCES, MIN_REFERENCES, REFERENCE_RELATIONSHIPS } from "@/constants/trust";

export const referenceSchema = z.object({
  name: z.string().trim().min(2, "Enter their full name").max(80, "Keep the name under 80 characters"),
  phone: z.string().trim().regex(/^\+?\d{10,15}$/, "Enter a valid phone number"),
  relationship: z.enum(REFERENCE_RELATIONSHIPS),
});

export const setReferencesSchema = z.object({
  references: z
    .array(referenceSchema)
    .min(MIN_REFERENCES, `Add at least ${MIN_REFERENCES} references`)
    .max(MAX_REFERENCES, `You can add up to ${MAX_REFERENCES} references`),
});

export type ReferenceInput = z.infer<typeof referenceSchema>;