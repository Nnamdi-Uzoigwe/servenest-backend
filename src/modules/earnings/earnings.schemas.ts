import { z } from "zod";
import { MIN_PAYOUT_KOBO, PAYOUT_STATUSES } from "@/constants/earnings";

export const checkAccountSchema = z.object({
  bankCode: z.string().regex(/^\d{3,6}$/, "Choose your bank from the list"),
  accountNumber: z.string().regex(/^\d{10}$/, "An account number has 10 digits"),
});

// Only needed in test mode, when the bank lookup is not available
export const saveAccountSchema = checkAccountSchema.extend({
  accountName: z.string().trim().min(3, "Enter the name on the account").max(100).optional(),
});

export const requestPayoutSchema = z.object({
  // Whole kobo. Left out means everything that is available.
  amount: z
    .number()
    .int()
    .min(MIN_PAYOUT_KOBO, `The smallest payout is \u20a6${MIN_PAYOUT_KOBO / 100}`)
    .optional(),
});

export const entriesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const listPayoutsQuerySchema = z.object({
  status: z.enum(PAYOUT_STATUSES).optional(),
  q: z.string().trim().min(1).max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const rejectPayoutSchema = z.object({
  // Shown to the technician
  reason: z
    .string()
    .trim()
    .min(5, "Give a reason of at least 5 characters")
    .max(300, "Keep the reason under 300 characters"),
});

export type ListPayoutsQuery = z.infer<typeof listPayoutsQuerySchema>;