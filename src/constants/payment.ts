export const PAYMENT_STATUSES = ["pending", "paid", "failed", "abandoned"] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

// "offline" means staff recorded a payment that was made another way, for example a bank transfer
export const PAYMENT_METHODS = ["paystack", "offline"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const CURRENCY = "NGN";

// A second tap on Pay within this time returns the same checkout instead of starting another payment
export const PENDING_REUSE_MINUTES = 30;