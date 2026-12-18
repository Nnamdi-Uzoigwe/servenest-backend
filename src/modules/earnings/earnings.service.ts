import { Types, type ClientSession } from "mongoose";
import { env } from "@/config/env";
import { MIN_PAYOUT_KOBO } from "@/constants/earnings";
import { inTransaction } from "@/utils/transaction";
import { Payment, type IPayment } from "@/modules/payments/payment.model";
import { LedgerEntry } from "@/modules/earnings/ledger.model";
import { Payout, type IPayout } from "@/modules/earnings/payout.model";
import { TechnicianProfile, type IPayoutAccount } from "@/modules/technicians/technicianProfile.model";

const HOUR_MS = 60 * 60 * 1000;
const oid = (id: Types.ObjectId | string) => new Types.ObjectId(String(id));

// What a job earns: the customer's net payment, less the commission recorded when they paid
type Counted = Pick<IPayment, "amount" | "refundedAmount" | "commissionPercent" | "flag">;

export function computeEarning(payments: Counted[]) {
  // A payment that arrived after the booking was already paid for is not part of the job's price
  const counted = payments.filter((p) => p.flag !== "booking_was_not_awaiting_payment");

  const net = counted.reduce((sum, p) => sum + (p.amount - p.refundedAmount), 0);
  const percent = counted[0]?.commissionPercent ?? env.PLATFORM_COMMISSION_PERCENT;
  const commission = Math.round((net * percent) / 100);

  return { gross: net, percent, earning: Math.max(0, net - commission) };
}

// Called inside the transaction that completes a job, so the job and its earning exist together or not at all
export async function recordEarning(
  booking: { _id: Types.ObjectId; reference: string; serviceSnapshot: { name: string } },
  profileId: Types.ObjectId | string,
  session: ClientSession
) {
  const payments = await Payment.find({ booking: booking._id, status: "paid" }).session(session).lean();
  const { gross, percent, earning } = computeEarning(payments);

  // An upsert, so recording the same job twice can never pay it twice
  await LedgerEntry.updateOne(
    { type: "earning", booking: booking._id },
    {
      $setOnInsert: {
        technician: oid(profileId),
        amount: earning,
        bookingReference: booking.reference,
        ...(payments[0] ? { payment: payments[0]._id } : {}),
        gross,
        commissionPercent: percent,
        availableAt: new Date(Date.now() + env.EARNINGS_HOLD_HOURS * HOUR_MS),
        description: booking.serviceSnapshot.name,
      },
    },
    { upsert: true, session }
  );
}

// When a refund changes what the customer really paid, the earning follows. It adds a line for the difference.
export async function syncEarningForBooking(bookingId: Types.ObjectId) {
  await inTransaction(async (session) => {
    // Writing to the earning first makes two refunds at once take turns
    const earning = await LedgerEntry.findOneAndUpdate(
      { type: "earning", booking: bookingId },
      { $set: { syncedAt: new Date() } },
      { new: true, session }
    );
    // The job is not complete yet, so the earning is worked out when it is
    if (!earning) return;

    const payments = await Payment.find({ booking: bookingId, status: "paid" }).session(session).lean();
    const target = computeEarning(payments).earning;

    const lines = await LedgerEntry.find({ booking: bookingId, type: { $in: ["earning", "adjustment"] } })
      .session(session)
      .select("amount")
      .lean();
    const current = lines.reduce((sum, line) => sum + line.amount, 0);

    const delta = target - current;
    if (delta === 0) return;

    const now = new Date();
    await LedgerEntry.create(
      [
        {
          type: "adjustment",
          technician: earning.technician,
          amount: delta,
          booking: bookingId,
          bookingReference: earning.bookingReference,
          // A change to money still on hold waits out the same hold
          availableAt: earning.availableAt > now ? earning.availableAt : now,
          description: delta < 0 ? "Adjusted after a refund" : "Refund adjustment reversed",
        },
      ],
      { session }
    );
  });
}

// Balances

export async function getBalances(technicianId: Types.ObjectId | string, session?: ClientSession) {
  const now = new Date();

  const query = LedgerEntry.aggregate<{ available: number; held: number }>([
    { $match: { technician: oid(technicianId) } },
    {
      $group: {
        _id: null,
        available: { $sum: { $cond: [{ $lte: ["$availableAt", now] }, "$amount", 0] } },
        held: { $sum: { $cond: [{ $gt: ["$availableAt", now] }, "$amount", 0] } },
      },
    },
  ]);
  if (session) query.session(session);

  const [row] = await query;
  return { available: row?.available ?? 0, held: row?.held ?? 0 };
}

export function presentAccount(account?: IPayoutAccount | null) {
  if (!account?.recipientCode) return null;

  return {
    bankName: account.bankName,
    accountName: account.accountName,
    accountLast4: account.accountLast4,
    nameVerified: account.nameVerified,
  };
}

// What a technician sees of a payout. Staff notes and provider details stay out.
export function presentPayout(p: Pick<IPayout, "_id" | "amount" | "status" | "bank" | "requestedAt" | "paidAt" | "rejectionReason">) {
  return {
    _id: p._id,
    amount: p.amount,
    status: p.status,
    bank: { bankName: p.bank.bankName, accountLast4: p.bank.accountLast4 },
    requestedAt: p.requestedAt,
    ...(p.paidAt ? { paidAt: p.paidAt } : {}),
    ...(p.rejectionReason ? { rejectionReason: p.rejectionReason } : {}),
  };
}

export async function getSummary(profileId: Types.ObjectId | string) {
  const id = oid(profileId);

  const [balances, next, open, paid, profile] = await Promise.all([
    getBalances(id),
    LedgerEntry.findOne({ technician: id, type: "earning", availableAt: { $gt: new Date() } })
      .sort({ availableAt: 1 })
      .select("availableAt")
      .lean(),
    Payout.findOne({ technician: id, open: true }).lean(),
    Payout.aggregate<{ total: number }>([
      { $match: { technician: id, status: "paid" } },
      { $group: { _id: null, total: { $sum: "$amount" } } },
    ]),
    TechnicianProfile.findById(id).select("payoutAccount completedJobsCount").lean(),
  ]);

  return {
    // Never shown below zero. A refund after a payout shows as money owed instead.
    available: Math.max(0, balances.available),
    owed: balances.available < 0 ? -balances.available : 0,
    held: Math.max(0, balances.held),
    nextReleaseAt: next?.availableAt ?? null,
    paidOut: paid[0]?.total ?? 0,
    openPayout: open ? presentPayout(open) : null,
    minPayout: MIN_PAYOUT_KOBO,
    holdHours: env.EARNINGS_HOLD_HOURS,
    commissionPercent: env.PLATFORM_COMMISSION_PERCENT,
    completedJobs: profile?.completedJobsCount ?? 0,
    account: presentAccount(profile?.payoutAccount),
  };
}

export async function listEntries(profileId: Types.ObjectId | string, page: number, limit: number) {
  const filter = { technician: oid(profileId) };

  const [rows, total] = await Promise.all([
    LedgerEntry.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    LedgerEntry.countDocuments(filter),
  ]);

  const now = Date.now();

  return {
    items: rows.map((e) => ({
      _id: e._id,
      type: e.type,
      amount: e.amount,
      bookingReference: e.bookingReference,
      description: e.description,
      createdAt: e.createdAt,
      availableAt: e.availableAt,
      held: (e.type === "earning" || e.type === "adjustment") && e.availableAt.getTime() > now,
    })),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
  };
}