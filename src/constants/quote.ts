export const QUOTE_STATUSES = ["sent", "accepted", "declined", "expired", "withdrawn"] as const;
export type QuoteStatus = (typeof QUOTE_STATUSES)[number];

export const MAX_QUOTE_ITEMS = 20;
export const MAX_QUOTE_VALID_DAYS = 14;
export const DEFAULT_QUOTE_VALID_DAYS = 3;

// Whole kobo, so this is 10,000,000 naira
export const MAX_QUOTE_TOTAL = 1_000_000_000;
// 1,000,000 naira for a single unit
export const MAX_UNIT_PRICE = 100_000_000;