import { z } from "zod";
import { PAYMENT_METHODS, PAYMENT_STATUSES } from "@/constants/payment";

export const listPaymentsQuerySchema = z.object({
  status: z.enum(PAYMENT_STATUSES).optional(),
  method: z.enum(PAYMENT_METHODS).optional(),
  // Only payments that need attention: a refund is due, or something did not match
  flagged: z.literal("1").optional(),
  // A payment reference or a booking reference
  q: z.string().trim().min(1).max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const refundSchema = z.object({
  // Whole kobo. Left out means everything that can still be refunded.
  amount: z.number().int().min(1, "Enter an amount above zero").optional(),
  // Internal, never shown to the customer
  reason: z
    .string()
    .trim()
    .min(5, "Give a reason of at least 5 characters")
    .max(300, "Keep the reason under 300 characters"),
});


export type ListPaymentsQuery = z.infer<typeof listPaymentsQuerySchema>;
