import { Router, type Request } from "express";
import { authenticate } from "@/middleware/auth";
import { adminOnly, staffOnly } from "@/middleware/authorize";
import { validate } from "@/middleware/validate";
import { ApiError } from "@/utils/ApiError";
import type { AuditContext } from "@/modules/audit/audit.service";
import { listPayoutsQuerySchema, rejectPayoutSchema } from "@/modules/earnings/earnings.schemas";
import * as payouts from "@/modules/earnings/payout.service";

const router = Router();

// Administrators and dispatchers can look. Only administrators can approve, reject or check.
router.use(authenticate, staffOnly);

const ctx = (req: Request): AuditContext => ({
  actorId: req.auth!.userId,
  actorRole: req.auth!.role,
  ip: req.ip,
  userAgent: req.get("user-agent"),
});

const id = (req: Request) => String(req.params.id);

router.get("/", async (req, res) => {
  const parsed = listPayoutsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    throw ApiError.badRequest("Invalid query", parsed.error.flatten().fieldErrors);
  }
  res.json({ success: true, data: await payouts.listPayouts(parsed.data) });
});

// The Paystack balance that payouts are paid from
router.get("/balance", adminOnly, async (_req, res) => {
  res.json({ success: true, data: await payouts.paystackBalance() });
});

router.get("/technicians/:profileId", async (req, res) => {
  res.json({ success: true, data: await payouts.getTechnicianEarnings(String(req.params.profileId)) });
});

router.get("/:id", async (req, res) => {
  res.json({ success: true, data: await payouts.getPayoutDetail(id(req)) });
});

router.post("/:id/approve", adminOnly, async (req, res) => {
  const data = await payouts.approvePayout(id(req), ctx(req));
  res.json({ success: true, message: "Payout approved", data });
});

router.post("/:id/reject", adminOnly, validate(rejectPayoutSchema), async (req, res) => {
  const data = await payouts.rejectPayout(id(req), req.body.reason, ctx(req));
  res.json({ success: true, message: "Payout rejected", data });
});

router.post("/:id/sync", adminOnly, async (req, res) => {
  res.json({ success: true, data: await payouts.syncPayout(id(req)) });
});

export default router;