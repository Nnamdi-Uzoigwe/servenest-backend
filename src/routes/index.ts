import { Router } from "express";
import mongoose from "mongoose";
import authRoutes from "@/modules/auth/auth.routes";
import userSelfRoutes from "@/modules/users/user.self.routes";
import technicianSelfRoutes from "@/modules/technicians/technician.self.routes";
import technicianAdminRoutes from "@/modules/technicians/technician.admin.routes";
import catalogPublicRoutes from "@/modules/catalog/catalog.public.routes";
import catalogAdminRoutes from "@/modules/catalog/catalog.admin.routes";
import addressRoutes from "@/modules/addresses/address.routes";
import bookingRoutes from "@/modules/bookings/booking.routes";
import bookingAdminRoutes from "@/modules/bookings/booking.admin.routes";
import jobRoutes from "@/modules/jobs/job.routes";
import paymentRoutes from "@/modules/payments/payment.routes";
import paymentAdminRoutes from "@/modules/payments/payment.admin.routes";
import webhookRoutes from "@/modules/payments/webhook.routes";
import earningsRoutes from "@/modules/earnings/earnings.routes";
import payoutAdminRoutes from "@/modules/earnings/payout.admin.routes";
import uploadRoutes from "@/modules/uploads/uploads.routes";
import auditRoutes from "@/modules/audit/audit.routes";

const router = Router();

router.get("/health", (_req, res) => {
  res.json({
    success: true,
    service: "servenest-backend",
    uptime: process.uptime(),
    db: mongoose.connection.readyState === 1 ? "connected" : "disconnected",
    timestamp: new Date().toISOString(),
  });
});

router.use("/auth", authRoutes);
router.use("/users", userSelfRoutes);
router.use("/technicians", technicianSelfRoutes);
router.use("/catalog", catalogPublicRoutes);
router.use("/customers/me/addresses", addressRoutes);
router.use("/bookings", bookingRoutes);
router.use("/jobs", jobRoutes);
router.use("/earnings", earningsRoutes);
router.use("/payments", paymentRoutes);
router.use("/webhooks", webhookRoutes);
router.use("/uploads", uploadRoutes);
router.use("/admin/technicians", technicianAdminRoutes);
router.use("/admin/catalog", catalogAdminRoutes);
router.use("/admin/bookings", bookingAdminRoutes);
router.use("/admin/payments", paymentAdminRoutes);
router.use("/admin/payouts", payoutAdminRoutes);
router.use("/admin/audit-logs", auditRoutes);

export default router;