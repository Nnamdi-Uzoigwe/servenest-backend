import { Router, type Request, type Response } from "express";
import { verifyPaystackWebhook } from "@/modules/payments/paystack.signature";
import { settlePayment } from "@/modules/payments/payment.service";

const router = Router();

interface PaystackEvent {
  event?: string;
  data?: { reference?: string };
}

router.post("/paystack", async (req: Request, res: Response) => {
  const raw = (req as unknown as { rawBody?: Buffer }).rawBody;

  const valid = verifyPaystackWebhook(raw, {
    signed: req.get("paystack-signature"),
    legacy: req.get("x-paystack-signature"),
  });

  if (!valid) {
    console.warn("Paystack webhook rejected: the signature did not match");
    res.sendStatus(401);
    return;
  }

  const event = req.body as PaystackEvent;

  try {
    // The event only tells us which payment to look at. It is checked with Paystack before anything happens.
    if (event.event === "charge.success" && typeof event.data?.reference === "string") {
      await settlePayment(event.data.reference, "webhook");
    }
    // Refund and transfer events are handled in the steps that need them
  } catch (err) {
    console.error("Paystack webhook processing failed:", err);
    // Paystack tries again later, and settling a payment is safe to repeat
    res.sendStatus(500);
    return;
  }

  res.sendStatus(200);
});

export default router;