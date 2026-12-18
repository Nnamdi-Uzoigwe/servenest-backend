export const LEDGER_TYPES = ["earning", "adjustment", "payout", "payout_reversal"] as const;
export type LedgerType = (typeof LEDGER_TYPES)[number];

export const PAYOUT_STATUSES = ["requested", "processing", "paid", "failed", "rejected", "cancelled"] as const;
export type PayoutStatus = (typeof PAYOUT_STATUSES)[number];

// Whole kobo: the smallest payout, 1,000 naira
export const MIN_PAYOUT_KOBO = 100_000;