import { env } from "@/config/env";
import { ApiError } from "@/utils/ApiError";

const BASE = "https://api.paystack.co";
const TIMEOUT_MS = 15_000;

export interface PaystackInitialized {
  authorization_url: string;
  access_code: string;
  reference: string;
}

export interface PaystackTransaction {
  id: number;
  status: string;
  reference: string;
  // Whole kobo
  amount: number;
  currency: string;
  paid_at?: string | null;
  channel?: string;
  gateway_response?: string;
  fees?: number;
}

export interface PaystackRefund {
  id: number;
  // pending, processing, processed, failed or needs-attention
  status: string;
  amount: number;
  currency: string;
  expected_at?: string | null;
}

// Paystack answered, and the answer was no
class ProviderError extends Error {
  constructor(
    readonly status: number,
    readonly providerMessage: string
  ) {
    super(providerMessage);
  }
}

// We could not tell what happened: a timeout, a dropped connection or a server error
export class UncertainError extends Error {}

async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  if (!env.PAYSTACK_SECRET_KEY) throw new ApiError(503, "Online payment is not set up yet");

  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${env.PAYSTACK_SECRET_KEY}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    console.error("Paystack request failed:", err);
    throw new UncertainError("Could not reach Paystack");
  }

  if (res.status >= 500) throw new UncertainError(`Paystack answered ${res.status}`);

  const json = (await res.json().catch(() => null)) as {
    status?: boolean;
    message?: string;
    data?: T;
  } | null;

  if (!res.ok || !json?.status || json.data === undefined) {
    throw new ProviderError(res.status, json?.message ?? "Paystack request failed");
  }
  return json.data;
}

// What the provider says goes to our logs. The customer only sees a calm message.
function toApiError(err: unknown): never {
  if (err instanceof ApiError) throw err;

  if (err instanceof UncertainError) {
    console.error("Paystack unreachable:", err.message);
    throw new ApiError(502, "We could not reach our payment provider. Please try again.");
  }
  if (err instanceof ProviderError) console.error("Paystack error:", err.status, err.providerMessage);
  else console.error("Paystack error:", err);

  throw new ApiError(502, "Our payment provider could not process that. Please try again.");
}

export async function initializeTransaction(input: {
  email: string;
  amount: number;
  currency: string;
  reference: string;
  callback_url?: string;
  metadata?: Record<string, unknown>;
}) {
  try {
    return await call<PaystackInitialized>("POST", "/transaction/initialize", input);
  } catch (err) {
    return toApiError(err);
  }
}

// Returns null when Paystack has no record of the reference
export async function verifyTransaction(reference: string): Promise<PaystackTransaction | null> {
  try {
    return await call<PaystackTransaction>(
      "GET",
      `/transaction/verify/${encodeURIComponent(reference)}`
    );
  } catch (err) {
    if (err instanceof ProviderError && (err.status === 404 || /not found/i.test(err.providerMessage))) {
      return null;
    }
    return toApiError(err);
  }
}

export type RefundOutcome =
  | { kind: "created"; refund: PaystackRefund }
  // Paystack said no, and told us why
  | { kind: "refused"; message: string }
  // No answer: the refund may or may not exist at Paystack
  | { kind: "unknown" };

export async function createRefund(input: {
  // The reference of the payment being refunded
  transaction: string;
  // Whole kobo
  amount: number;
  currency: string;
  customer_note?: string;
  merchant_note?: string;
}): Promise<RefundOutcome> {
  try {
    return { kind: "created", refund: await call<PaystackRefund>("POST", "/refund", input) };
  } catch (err) {
    if (err instanceof ProviderError) return { kind: "refused", message: err.providerMessage };
    if (err instanceof UncertainError) return { kind: "unknown" };
    throw err;
  }
}

export async function fetchRefund(id: number): Promise<PaystackRefund> {
  try {
    return await call<PaystackRefund>("GET", `/refund/${id}`);
  } catch (err) {
    return toApiError(err);
  }
}

// Payouts

export interface PaystackBank {
  name: string;
  code: string;
}

let banksCache: { at: number; banks: PaystackBank[] } | null = null;
const BANKS_TTL_MS = 12 * 60 * 60 * 1000;

// Nigerian banks, kept for half a day because the list barely changes
export async function listBanks(): Promise<PaystackBank[]> {
  if (banksCache && Date.now() - banksCache.at < BANKS_TTL_MS) return banksCache.banks;

  const seen = new Map<string, PaystackBank>();

  try {
    // Pages are read until one adds nothing new
    for (let page = 1; page <= 6; page += 1) {
      const rows = await call<Array<{ name: string; code: string; active?: boolean }>>(
        "GET",
        `/bank?country=nigeria&currency=NGN&perPage=100&page=${page}`
      );

      const before = seen.size;
      for (const row of rows) {
        if (row.code && row.name && row.active !== false) seen.set(row.code, { name: row.name, code: row.code });
      }
      if (rows.length === 0 || seen.size === before) break;
    }
  } catch (err) {
    return toApiError(err);
  }

  const banks = [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
  banksCache = { at: Date.now(), banks };
  return banks;
}

export type ResolveOutcome =
  | { kind: "ok"; accountName: string }
  | { kind: "refused"; message: string }
  | { kind: "unknown" };

// Asks the bank who owns an account
export async function resolveAccount(accountNumber: string, bankCode: string): Promise<ResolveOutcome> {
  try {
    const data = await call<{ account_name: string }>(
      "GET",
      `/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`
    );
    return { kind: "ok", accountName: data.account_name };
  } catch (err) {
    if (err instanceof ProviderError) return { kind: "refused", message: err.providerMessage };
    if (err instanceof UncertainError) return { kind: "unknown" };
    throw err;
  }
}

export interface PaystackRecipient {
  recipient_code: string;
  name: string;
}

export async function createRecipient(input: { name: string; accountNumber: string; bankCode: string }) {
  try {
    return await call<PaystackRecipient>("POST", "/transferrecipient", {
      type: "nuban",
      name: input.name,
      account_number: input.accountNumber,
      bank_code: input.bankCode,
      currency: "NGN",
    });
  } catch (err) {
    return toApiError(err);
  }
}

export interface PaystackTransfer {
  status: string;
  reference: string;
  transfer_code: string;
  amount: number;
  fee_charged?: number;
}

export type TransferOutcome =
  | { kind: "created"; transfer: PaystackTransfer }
  // Paystack said no, and told us why
  | { kind: "refused"; message: string }
  // No answer: the transfer may or may not exist at Paystack
  | { kind: "unknown" };

export async function initiateTransfer(input: {
  amount: number;
  recipient: string;
  reason: string;
  reference: string;
}): Promise<TransferOutcome> {
  try {
    return {
      kind: "created",
      transfer: await call<PaystackTransfer>("POST", "/transfer", { source: "balance", ...input }),
    };
  } catch (err) {
    if (err instanceof ProviderError) return { kind: "refused", message: err.providerMessage };
    if (err instanceof UncertainError) return { kind: "unknown" };
    throw err;
  }
}

// Returns null when Paystack has no transfer with that reference
export async function verifyTransfer(reference: string): Promise<PaystackTransfer | null> {
  try {
    return await call<PaystackTransfer>("GET", `/transfer/verify/${encodeURIComponent(reference)}`);
  } catch (err) {
    if (err instanceof ProviderError && (err.status === 404 || /not found/i.test(err.providerMessage))) {
      return null;
    }
    return toApiError(err);
  }
}

// The naira balance that transfers are paid from, in kobo
export async function getBalance(): Promise<number> {
  try {
    const rows = await call<Array<{ currency: string; balance: number }>>("GET", "/balance");
    return rows.find((r) => r.currency === "NGN")?.balance ?? 0;
  } catch (err) {
    return toApiError(err);
  }
}