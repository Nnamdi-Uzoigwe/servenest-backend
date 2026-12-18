import crypto from "crypto";
import { Types } from "mongoose";
import { MIN_PAYOUT_KOBO, type PayoutStatus } from "@/constants/earnings";
import { ApiError } from "@/utils/ApiError";
import { escapeRegex } from "@/utils/regex";
import { inTransaction } from "@/utils/transaction";
import {
  getBalance,
  initiateTransfer,
  verifyTransfer,
  type PaystackTransfer,
} from "@/services/paystack.service";
import { logAudit, type AuditContext } from "@/modules/audit/audit.service";
import { getBalances, getSummary, listEntries, presentPayout } from "@/modules/earnings/earnings.service";
import { LedgerEntry } from "@/modules/earnings/ledger.model";
import { Payout } from "@/modules/earnings/payout.model";
import { TechnicianProfile } from "@/modules/technicians/technicianProfile.model";
import { User } from "@/modules/users/user.model";
import type { ListPayoutsQuery } from "@/modules/earnings/earnings.schemas";

const naira = (kobo: number) =>
  `\u20a6${(kobo / 100).toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;

// Lowercase letters, digits and underscores, 36 characters, which is what Paystack accepts
const newTransferReference = () => `snt_${crypto.randomUUID().replace(/-/g, "")}`;

const isDuplicateKey = (err: unknown) => (err as { code?: number } | null)?.code === 11000;

// Technicians

export async function requestPayout(userId: string, requested?: number) {
  const profile = await TechnicianProfile.findOne({ user: userId, approvalStatus: "approved" })
    .select("payoutAccount")
    .lean();
  if (!profile) throw ApiError.forbidden("Only approved technicians can request a payout");

  const account = profile.payoutAccount;
  if (!account?.recipientCode) throw ApiError.conflict("Add your bank account before you request a payout");

  try {
    const payout = await inTransaction(async (session) => {
      const { available } = await getBalances(profile._id, session);
      const amount = requested ?? available;

      if (amount < MIN_PAYOUT_KOBO) {
        const message =
          available < MIN_PAYOUT_KOBO
            ? `You can withdraw once you have ${naira(MIN_PAYOUT_KOBO)} available`
            : `The smallest payout is ${naira(MIN_PAYOUT_KOBO)}`;
        throw ApiError.badRequest(message, { amount: message });
      }
      if (amount > available) {
        const message = `You can withdraw up to ${naira(available)}`;
        throw ApiError.badRequest(message, { amount: message });
      }

      const now = new Date();

      // The database allows only one payout in progress per technician, so two requests at once cannot both be created
      const [created] = await Payout.create(
        [
          {
            technician: profile._id,
            technicianUser: userId,
            amount,
            status: "requested",
            open: true,
            reference: newTransferReference(),
            recipientCode: account.recipientCode,
            bank: {
              bankName: account.bankName,
              accountName: account.accountName,
              accountLast4: account.accountLast4,
            },
            requestedAt: now,
            events: [{ type: "requested", at: now }],
          },
        ],
        { session }
      );

      // The money is set aside at once, so it cannot be requested twice
      await LedgerEntry.create(
        [
          {
            type: "payout",
            technician: profile._id,
            amount: -amount,
            payout: created._id,
            availableAt: now,
            description: "Payout requested",
          },
        ],
        { session }
      );

      return created;
    });

    return presentPayout(payout);
  } catch (err) {
    if (isDuplicateKey(err)) throw ApiError.conflict("You already have a payout in progress");
    throw err;
  }
}

export async function listMyPayouts(profileId: string) {
  const rows = await Payout.find({ technician: profileId }).sort({ createdAt: -1 }).limit(50).lean();
  return rows.map(presentPayout);
}

// Closing a payout without paying it

// Moves a payout to a final state that did not pay, and gives the reserved money back, in one all-or-nothing unit.
// The reversal can only be written once per payout.
async function closeUnpaid(
  filter: Record<string, unknown>,
  to: "failed" | "rejected" | "cancelled",
  set: Record<string, unknown>,
  note: string
) {
  return inTransaction(async (session) => {
    const payout = await Payout.findOneAndUpdate(
      filter,
      {
        $set: { status: to, ...set },
        $unset: { open: 1, unconfirmed: 1 },
        $push: { events: { type: to, at: new Date(), note } },
      },
      { new: true, session }
    );
    if (!payout) return null;

    await LedgerEntry.updateOne(
      { payout: payout._id, type: "payout_reversal" },
      {
        $setOnInsert: {
          technician: payout.technician,
          amount: payout.amount,
          availableAt: new Date(),
          description: `Payout ${to}, money returned`,
        },
      },
      { upsert: true, session }
    );

    return payout;
  });
}

export async function cancelMyPayout(userId: string, payoutId: string) {
  if (!Types.ObjectId.isValid(payoutId)) throw ApiError.badRequest("Invalid payout id");

  const payout = await closeUnpaid(
    { _id: payoutId, technicianUser: userId, status: "requested" },
    "cancelled",
    {},
    "Cancelled by the technician"
  );

  if (!payout) {
    const current = await Payout.findOne({ _id: payoutId, technicianUser: userId }).select("status").lean();
    if (!current) throw ApiError.notFound("Payout not found");
    throw ApiError.conflict(
      current.status === "processing"
        ? "This payout is already being sent, so it can no longer be cancelled"
        : `This payout is ${current.status}`
    );
  }

  return presentPayout(payout);
}

// Staff

const ADMIN_SELECT = "-__v";

export async function listPayouts(q: ListPayoutsQuery) {
  const filter: Record<string, unknown> = {};
  if (q.status) filter.status = q.status;

  if (q.q) {
    const rx = new RegExp(escapeRegex(q.q), "i");
    const userIds = await User.find({ role: "technician", $or: [{ fullName: rx }, { email: rx }] }).distinct("_id");
    filter.technicianUser = { $in: userIds };
  }

  const [items, total] = await Promise.all([
    Payout.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((q.page - 1) * q.limit)
      .limit(q.limit)
      .populate("technicianUser", "fullName email phone avatar")
      .select(ADMIN_SELECT)
      .lean(),
    Payout.countDocuments(filter),
  ]);

  return { items, pagination: { page: q.page, limit: q.limit, total, pages: Math.ceil(total / q.limit) } };
}

export async function getPayoutDetail(id: string) {
  if (!Types.ObjectId.isValid(id)) throw ApiError.notFound("Payout not found");

  const payout = await Payout.findById(id)
    .populate("technicianUser", "fullName email phone avatar")
    .populate("reviewedBy", "fullName")
    .select(ADMIN_SELECT)
    .lean();
  if (!payout) throw ApiError.notFound("Payout not found");

  return payout;
}

// One technician's money, for the dashboard
export async function getTechnicianEarnings(profileId: string) {
  if (!Types.ObjectId.isValid(profileId)) throw ApiError.notFound("Technician not found");

  const [summary, entries, payouts] = await Promise.all([
    getSummary(profileId),
    listEntries(profileId, 1, 30),
    Payout.find({ technician: profileId }).sort({ createdAt: -1 }).limit(20).select(ADMIN_SELECT).lean(),
  ]);

  return { summary, entries: entries.items, payouts };
}

export async function paystackBalance() {
  return { balance: await getBalance() };
}

// Sending the money

async function markPaid(filter: Record<string, unknown>, transfer: PaystackTransfer | null, source: string) {
  return Payout.findOneAndUpdate(
    { ...filter, status: { $in: ["requested", "processing"] } },
    {
      $set: {
        status: "paid",
        paidAt: new Date(),
        ...(transfer
          ? {
              "paystack.transferCode": transfer.transfer_code,
              "paystack.status": transfer.status,
              ...(typeof transfer.fee_charged === "number" ? { "paystack.fee": transfer.fee_charged } : {}),
            }
          : {}),
      },
      $unset: { open: 1, unconfirmed: 1, lastError: 1 },
      $push: { events: { type: `paid_${source}`, at: new Date() } },
    },
    { new: true }
  ).lean();
}

export async function approvePayout(id: string, ctx: AuditContext) {
  if (!Types.ObjectId.isValid(id)) throw ApiError.notFound("Payout not found");

  const now = new Date();

  // Only one administrator can start it. Everyone else is told it already moved on.
  const payout = await Payout.findOneAndUpdate(
    { _id: id, status: "requested" },
    {
      $set: { status: "processing", reviewedBy: ctx.actorId, reviewedAt: now },
      $unset: { lastError: 1 },
      $push: { events: { type: "approved", at: now } },
    },
    { new: true }
  );

  if (!payout) {
    const current = await Payout.findById(id).select("status").lean();
    if (!current) throw ApiError.notFound("Payout not found");
    throw ApiError.conflict(`This payout is ${current.status}. Reload the page.`);
  }

  // The same reference every time, so a retry can never pay twice
  const outcome = await initiateTransfer({
    amount: payout.amount,
    recipient: payout.recipientCode,
    reason: "ServeNest payout",
    reference: payout.reference,
  });

  if (outcome.kind === "created") {
    const transfer = outcome.transfer;

    if (transfer.status === "success") {
      await markPaid({ _id: payout._id }, transfer, "paystack");
    } else if (transfer.status === "failed" || transfer.status === "reversed") {
      await closeUnpaid(
        { _id: payout._id, status: "processing" },
        "failed",
        { lastError: `Paystack reported ${transfer.status}` },
        `Paystack reported ${transfer.status}`
      );
    } else {
      // Pending: the webhook or a check finishes it. "otp" means Paystack is waiting for a code.
      await Payout.updateOne(
        { _id: payout._id },
        {
          $set: {
            "paystack.transferCode": transfer.transfer_code,
            "paystack.status": transfer.status,
            ...(transfer.status === "otp"
              ? {
                  lastError:
                    "Paystack is waiting for an OTP. Turn off Confirm transfers before sending on the Paystack dashboard, finish this transfer there, then check it again.",
                }
              : {}),
          },
          $push: { events: { type: `transfer_${transfer.status}`, at: new Date() } },
        }
      );
    }
  } else if (outcome.kind === "refused") {
    // Nothing was sent. It goes back to waiting with the reason, and can be approved again with the same reference.
    await Payout.updateOne(
      { _id: payout._id, status: "processing" },
      {
        $set: { status: "requested", lastError: outcome.message.slice(0, 250) },
        $push: { events: { type: "refused", at: new Date(), note: outcome.message.slice(0, 250) } },
      }
    );
    throw ApiError.conflict(`Paystack did not accept the transfer: ${outcome.message}`);
  } else {
    // No answer. It stays processing, flagged, until someone checks it with Paystack.
    await Payout.updateOne(
      { _id: payout._id },
      {
        $set: { unconfirmed: true },
        $push: { events: { type: "unconfirmed", at: new Date(), note: "No answer from Paystack" } },
      }
    );
  }

  await logAudit(ctx, {
    action: "payout.approved",
    entityType: "Payout",
    entityId: payout._id,
    metadata: { amount: payout.amount, reference: payout.reference },
  });

  return getPayoutDetail(id);
}

export async function rejectPayout(id: string, reason: string, ctx: AuditContext) {
  if (!Types.ObjectId.isValid(id)) throw ApiError.notFound("Payout not found");

  const payout = await closeUnpaid(
    { _id: id, status: "requested" },
    "rejected",
    { rejectionReason: reason, reviewedBy: ctx.actorId, reviewedAt: new Date() },
    reason.slice(0, 250)
  );

  if (!payout) {
    const current = await Payout.findById(id).select("status").lean();
    if (!current) throw ApiError.notFound("Payout not found");
    throw ApiError.conflict(`This payout is ${current.status}, so it cannot be rejected`);
  }

  await logAudit(ctx, {
    action: "payout.rejected",
    entityType: "Payout",
    entityId: payout._id,
    metadata: { amount: payout.amount, reason },
  });

  return getPayoutDetail(id);
}

// Applies what Paystack reports, once. Paystack's own answer is used, never a guess.
async function applyTransferStatus(reference: string, remote: PaystackTransfer, source: string) {
  if (remote.status === "success") {
    await markPaid({ reference }, remote, source);
  } else if (remote.status === "failed" || remote.status === "reversed") {
    // A reversal can arrive after a transfer looked successful, because the money came back
    const from = remote.status === "reversed" ? ["requested", "processing", "paid"] : ["requested", "processing"];
    await closeUnpaid({ reference, status: { $in: from } }, "failed", { lastError: `Paystack reported ${remote.status}` }, `Paystack reported ${remote.status}`);
  } else {
    await Payout.updateOne(
      { reference, status: "processing" },
      { $set: { "paystack.status": remote.status, ...(remote.transfer_code ? { "paystack.transferCode": remote.transfer_code } : {}) } }
    );
  }
}

export async function syncPayout(id: string) {
  if (!Types.ObjectId.isValid(id)) throw ApiError.notFound("Payout not found");

  const payout = await Payout.findById(id).lean();
  if (!payout) throw ApiError.notFound("Payout not found");
  if (payout.status !== "processing") return getPayoutDetail(id);

  const remote = await verifyTransfer(payout.reference);

  if (!remote) {
    // Paystack has no record, so nothing was sent and it is safe to approve again
    if (payout.unconfirmed) {
      await Payout.updateOne(
        { _id: payout._id, status: "processing" },
        {
          $set: { status: "requested", lastError: "Paystack has no record of this transfer, so it is safe to approve again." },
          $unset: { unconfirmed: 1 },
          $push: { events: { type: "not_found_at_paystack", at: new Date() } },
        }
      );
    }
    return getPayoutDetail(id);
  }

  await applyTransferStatus(payout.reference, remote, "sync");
  return getPayoutDetail(id);
}

interface TransferEventData {
  reference?: string;
}

// Webhooks: Paystack tells us how a transfer went. The event only says which payout to look at.
export async function applyTransferWebhook(data: TransferEventData | undefined) {
  if (typeof data?.reference !== "string" || !data.reference.startsWith("snt_")) return;

  const payout = await Payout.findOne({ reference: data.reference }).select("_id").lean();
  if (!payout) return;

  const remote = await verifyTransfer(data.reference);
  if (!remote) return;

  await applyTransferStatus(data.reference, remote, "webhook");
}

export type { PayoutStatus };