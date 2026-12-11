import { z } from "zod";
import { BOOKING_STATUSES, BOOKING_WINDOWS } from "@/constants/booking";
import { OBJECT_ID } from "@/modules/catalog/catalog.schemas";
import { isRealDate } from "@/utils/lagosTime";

const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use the format YYYY-MM-DD")
  .refine(isRealDate, "Enter a real date");

export const adminBookingsQuerySchema = z
  .object({
    status: z.enum(BOOKING_STATUSES).optional(),
    group: z.enum(["open", "history"]).optional(),
    // The job date (the day the customer asked for), not the day it was requested
    from: date.optional(),
    to: date.optional(),
    category: z.string().regex(OBJECT_ID, "Invalid id").optional(),
    state: z.string().trim().min(1).max(50).optional(),
    city: z.string().trim().min(1).max(60).optional(),
    q: z.string().trim().min(1).max(100).optional(),
    // Only bookings where a technician flagged a problem that nobody has followed up yet
    issue: z.literal("1").optional(),
    sort: z.enum(["newest", "oldest", "scheduled"]).default("newest"),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .refine((v) => !v.from || !v.to || v.from <= v.to, {
    message: "The end date must be on or after the start date",
    path: ["to"],
  });

// The customer reads this, so it has to be something worth reading
export const reasonSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(5, "Give a reason of at least 5 characters")
    .max(500, "Reason is too long"),
});

export const rescheduleSchema = z.object({
  preferredDate: date,
  preferredWindow: z.enum(BOOKING_WINDOWS),
  // Shown to the customer in the booking history
  note: z.string().trim().max(300, "Keep the note under 300 characters").optional(),
});

export type AdminBookingsQuery = z.infer<typeof adminBookingsQuerySchema>;
export type RescheduleInput = z.infer<typeof rescheduleSchema>;