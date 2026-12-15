import { Router, type Request } from "express";
import { authenticate } from "@/middleware/auth";
import { adminOnly, staffOnly } from "@/middleware/authorize";
import { validate } from "@/middleware/validate";
import { ApiError } from "@/utils/ApiError";
import type { AuditContext } from "@/modules/audit/audit.service";
import { listPaymentsQuerySchema, refundSchema } from "@/modules/payments/payment.schemas";
import * as payments from "@/modules/payments/payment.service";
import * as refunds from "@/modules/payments/refund.service";

const router = Router();

// Administrators and dispatchers can look. Only administrators can refund.
router.use(authenticate, staffOnly);

const ctx = (req: Request): AuditContext => ({
  actorId: req.auth!.userId,
  actorRole: req.auth!.role,
  ip: req.ip,
  userAgent: req.get("user-agent"),
});

const reference = (req: Request) => String(req.params.reference);

router.get("/", async (req, res) => {
  const parsed = listPaymentsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    throw ApiError.badRequest("Invalid query", parsed.error.flatten().fieldErrors);
  }
  res.json({ success: true, data: await payments.listPayments(parsed.data) });
});

router.get("/:reference", async (req, res) => {
  res.json({ success: true, data: await payments.getPayment(reference(req)) });
});

router.post("/:reference/refund", adminOnly, validate(refundSchema), async (req, res) => {
  const data = await refunds.requestRefund({
    paymentReference: reference(req),
    amount: req.body.amount,
    reason: req.body.reason,
    kind: "staff",
    ctx: ctx(req),
  });
  res.status(201).json({ success: true, message: "Refund recorded", data });
});

router.post("/:reference/refunds/:refundId/sync", adminOnly, async (req, res) => {
  const data = await refunds.syncRefund(reference(req), String(req.params.refundId));
  res.json({ success: true, data });
});

export default router;