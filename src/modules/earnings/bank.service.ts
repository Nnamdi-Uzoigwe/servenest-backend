import { env } from "@/config/env";
import { ApiError } from "@/utils/ApiError";
import { createRecipient, listBanks, resolveAccount } from "@/services/paystack.service";
import { logAudit, type AuditContext } from "@/modules/audit/audit.service";
import { presentAccount } from "@/modules/earnings/earnings.service";
import { Payout } from "@/modules/earnings/payout.model";
import { TechnicianProfile } from "@/modules/technicians/technicianProfile.model";
import { User } from "@/modules/users/user.model";

const isTestMode = () => !!env.PAYSTACK_SECRET_KEY?.startsWith("sk_test_");

// At least one real part of the name must appear in the account name, so Adebayo Musa matches MUSA ADEBAYO T
const tokens = (name: string) =>
  new Set(
    name
      .toLowerCase()
      .split(/[^a-z]+/)
      .filter((t) => t.length >= 3)
  );

function sharesAName(accountName: string, fullName: string): boolean {
  const account = tokens(accountName);
  return [...tokens(fullName)].some((t) => account.has(t));
}

export const getBanks = () => listBanks();

// Asks the bank who owns the account, so the technician can confirm it is theirs before it is saved
export async function checkAccount(userId: string, bankCode: string, accountNumber: string) {
  const bank = (await listBanks()).find((b) => b.code === bankCode);
  if (!bank) {
    const message = "Choose your bank from the list";
    throw ApiError.badRequest(message, { bankCode: message });
  }

  const outcome = await resolveAccount(accountNumber, bankCode);

  if (outcome.kind === "ok") {
    const user = await User.findById(userId).select("fullName").lean();
    const nameMatches = sharesAName(outcome.accountName, user?.fullName ?? "");

    // In test mode the bank returns made up names, so a name that does not match is treated like a lookup that is not available
    if (!nameMatches && isTestMode()) {
      return { bankName: bank.name, verified: false as const, accountName: null, nameMatches: false };
    }

    // The holder's name is only shown when it is the technician's own, so nobody can look up other people's accounts
    return {
      bankName: bank.name,
      verified: true as const,
      accountName: nameMatches ? outcome.accountName : null,
      nameMatches,
    };
  }

  if (outcome.kind === "refused") {
    // In test mode Paystack limits how many accounts can be looked up, so the name can be typed instead.
    // In live mode a failed lookup blocks the account.
    if (isTestMode()) {
      return { bankName: bank.name, verified: false as const, accountName: null, nameMatches: false };
    }

    const message = "We could not find that account. Check the number and the bank.";
    throw ApiError.badRequest(message, { accountNumber: message });
  }

  throw new ApiError(502, "We could not reach our payment provider. Please try again.");
}

export async function saveAccount(
  userId: string,
  input: { bankCode: string; accountNumber: string; accountName?: string },
  ctx: AuditContext
) {
  const profile = await TechnicianProfile.findOne({ user: userId, approvalStatus: "approved" })
    .select("_id")
    .lean();
  if (!profile) throw ApiError.forbidden("Only approved technicians can add a bank account");

  const busy = await Payout.exists({ technician: profile._id, open: true });
  if (busy) {
    throw ApiError.conflict("You have a payout in progress. You can change your bank account once it is finished.");
  }

  const check = await checkAccount(userId, input.bankCode, input.accountNumber);

  let accountName: string;
  if (check.verified) {
    if (!check.nameMatches) {
      const message = "The account name does not match your name on ServeNest. Use an account in your own name.";
      throw ApiError.badRequest(message, { accountNumber: message });
    }
    accountName = check.accountName ?? "";
  } else {
    if (!input.accountName) {
      const message = "Enter the name on the account";
      throw ApiError.badRequest(message, { accountName: message });
    }
    accountName = input.accountName;
  }

  const recipient = await createRecipient({
    name: accountName,
    accountNumber: input.accountNumber,
    bankCode: input.bankCode,
  });

  const saved = {
    bankCode: input.bankCode,
    bankName: check.bankName,
    accountLast4: input.accountNumber.slice(-4),
    accountName,
    nameVerified: check.verified,
    recipientCode: recipient.recipient_code,
    addedAt: new Date(),
  };

  await TechnicianProfile.updateOne({ _id: profile._id }, { $set: { payoutAccount: saved } });

  await logAudit(ctx, {
    action: "technician.payout_account_set",
    entityType: "TechnicianProfile",
    entityId: profile._id,
    metadata: { bank: check.bankName, last4: saved.accountLast4, nameVerified: check.verified },
  });

  return presentAccount(saved);
}