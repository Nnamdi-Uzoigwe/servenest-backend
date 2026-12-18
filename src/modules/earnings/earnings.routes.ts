import { Router, type Request } from "express";
import { authenticate } from "@/middleware/auth";
import { requireApprovedTechnician } from "@/middleware/authorize";
import { paymentLimiter } from "@/middleware/rateLimit";
import { validate } from "@/middleware/validate";
import { ApiError } from "@/utils/ApiError";
import type { AuditContext } from "@/modules/audit/audit.service";
import * as banks from "@/modules/earnings/bank.service";
import * as earnings from "@/modules/earnings/earnings.service";
import {
  checkAccountSchema,
  entriesQuerySchema,
  requestPayoutSchema,
  saveAccountSchema,
} from "@/modules/earnings/earnings.schemas";
import * as payouts from "@/modules/earnings/payout.service";

const router = Router();

// Only an approved technician, and only their own money. Everything below is keyed by their own profile.
router.use(authenticate, requireApprovedTechnician);

const me = (req: Request) => req.auth!.technicianProfileId!;
const ctx = (req: Request): AuditContext => ({
  actorId: req.auth!.userId,
  actorRole: req.auth!.role,
  ip: req.ip,
  userAgent: req.get("user-agent"),
});

router.get("/summary", async (req, res) => {
  res.json({ success: true, data: await earnings.getSummary(me(req)) });
});

router.get("/entries", async (req, res) => {
  const parsed = entriesQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    throw ApiError.badRequest("Invalid query", parsed.error.flatten().fieldErrors);
  }
  res.json({ success: true, data: await earnings.listEntries(me(req), parsed.data.page, parsed.data.limit) });
});

router.get("/banks", async (_req, res) => {
  res.json({ success: true, data: await banks.getBanks() });
});

// Asks the bank who owns an account, so the technician can confirm it before saving
router.post("/account/check", paymentLimiter, validate(checkAccountSchema), async (req, res) => {
  const data = await banks.checkAccount(req.auth!.userId, req.body.bankCode, req.body.accountNumber);
  res.json({ success: true, data });
});

router.put("/account", paymentLimiter, validate(saveAccountSchema), async (req, res) => {
  const data = await banks.saveAccount(req.auth!.userId, req.body, ctx(req));
  res.json({ success: true, message: "Bank account saved", data });
});

router.get("/payouts", async (req, res) => {
  res.json({ success: true, data: await payouts.listMyPayouts(me(req)) });
});

router.post("/payouts", paymentLimiter, validate(requestPayoutSchema), async (req, res) => {
  const data = await payouts.requestPayout(req.auth!.userId, req.body.amount);
  res.status(201).json({ success: true, message: "Payout requested", data });
});

router.post("/payouts/:id/cancel", async (req, res) => {
  const data = await payouts.cancelMyPayout(req.auth!.userId, String(req.params.id));
  res.json({ success: true, message: "Payout cancelled", data });
});

export default router;