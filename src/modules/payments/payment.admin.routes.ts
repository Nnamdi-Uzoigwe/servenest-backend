import { Router } from "express";
import { authenticate } from "@/middleware/auth";
import { staffOnly } from "@/middleware/authorize";
import { ApiError } from "@/utils/ApiError";
import { listPaymentsQuerySchema } from "@/modules/payments/payment.schemas";
import * as payments from "@/modules/payments/payment.service";

const router = Router();

router.use(authenticate, staffOnly);

router.get("/", async (req, res) => {
  const parsed = listPaymentsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    throw ApiError.badRequest("Invalid query", parsed.error.flatten().fieldErrors);
  }
  res.json({ success: true, data: await payments.listPayments(parsed.data) });
});

router.get("/:reference", async (req, res) => {
  res.json({ success: true, data: await payments.getPayment(String(req.params.reference)) });
});

export default router;