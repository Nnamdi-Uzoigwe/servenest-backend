import { z } from "zod";
import {
  DEFAULT_QUOTE_VALID_DAYS,
  MAX_QUOTE_ITEMS,
  MAX_QUOTE_TOTAL,
  MAX_QUOTE_VALID_DAYS,
  MAX_UNIT_PRICE,
} from "@/constants/quote";

const itemSchema = z.object({
  label: z.string().trim().min(2, "Name this item").max(80, "Keep the name under 80 characters"),
  quantity: z.number().int("Use a whole number").min(1, "At least 1").max(999).default(1),
  // Whole kobo
  unitPrice: z.number().int("Use whole kobo").min(0, "The price cannot be negative").max(MAX_UNIT_PRICE),
});

export const createQuoteSchema = z.object({
  items: z
    .array(itemSchema)
    .min(1, "Add at least one item")
    .max(MAX_QUOTE_ITEMS, `A quote can have up to ${MAX_QUOTE_ITEMS} items`),
  // Whole kobo, taken off the items total
  discount: z.number().int().min(0).max(MAX_QUOTE_TOTAL).default(0),
  notes: z.string().trim().max(500, "Keep the notes under 500 characters").default(""),
  validDays: z
    .number()
    .int()
    .min(1, "At least 1 day")
    .max(MAX_QUOTE_VALID_DAYS, `At most ${MAX_QUOTE_VALID_DAYS} days`)
    .default(DEFAULT_QUOTE_VALID_DAYS),
});

export const declineQuoteSchema = z
  .object({ reason: z.string().trim().max(300, "Keep the reason under 300 characters").optional() })
  .default({});

export type CreateQuoteInput = z.infer<typeof createQuoteSchema>;