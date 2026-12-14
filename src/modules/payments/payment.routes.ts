import { Router } from "express";
import { authenticate } from "@/middleware/auth";
import { customerOnly } from "@/middleware/authorize";
import { paymentLimiter } from "@/middleware/rateLimit";
import * as payments from "@/modules/payments/payment.service";

const router = Router();

// Paystack sends the customer's browser here after checkout. It never says whether the payment worked:
// only the server's own check with Paystack decides that.
const RETURN_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>ServeNest</title>
<style>
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    background: #fdf8ec; color: #064e3b; font-family: Poppins, system-ui, sans-serif; padding: 24px; }
  main { max-width: 420px; }
  h1 { font-size: 26px; margin: 0 0 12px; }
  p { font-size: 16px; line-height: 1.6; margin: 0; color: #3f5f55; }
</style>
</head>
<body>
<main>
  <h1>Thank you</h1>
  <p>We are confirming your payment. You can close this window and return to the ServeNest app. Your booking updates as soon as the payment is confirmed.</p>
</main>
</body>
</html>`;

router.get("/return", (_req, res) => {
  res.type("html").send(RETURN_PAGE);
});

router.use(authenticate, customerOnly);

// Reading is cheap, because it only looks at our own records, so it is not rate limited
router.get("/bookings/:idOrRef", async (req, res) => {
  const data = await payments.listMyBookingPayments(req.auth!.userId, String(req.params.idOrRef));
  res.json({ success: true, data });
});

router.get("/:reference", async (req, res) => {
  const data = await payments.getMyPayment(req.auth!.userId, String(req.params.reference));
  res.json({ success: true, data });
});

// Anything that talks to Paystack is limited
router.use(paymentLimiter);

router.post("/bookings/:idOrRef/initialize", async (req, res) => {
  const data = await payments.initializePayment(req.auth!.userId, String(req.params.idOrRef));
  res.status(201).json({ success: true, data });
});

router.post("/:reference/verify", async (req, res) => {
  const data = await payments.verifyMyPayment(req.auth!.userId, String(req.params.reference));
  res.json({ success: true, data });
});

export default router;