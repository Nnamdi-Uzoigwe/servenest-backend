import { Router, type Request } from "express";
import { authenticate } from "@/middleware/auth";
import { adminOnly, staffOnly } from "@/middleware/authorize";
import { validate } from "@/middleware/validate";
import { ApiError } from "@/utils/ApiError";
import type { AuditContext } from "@/modules/audit/audit.service";
import { resolveIssueSchema } from "@/modules/jobs/job.schemas";
import { resolveIssue } from "@/modules/jobs/job.review.service";
import {
  adminBookingsQuerySchema,
  reasonSchema,
  rescheduleSchema,
} from "@/modules/bookings/booking.admin.schemas";
import * as bookings from "@/modules/bookings/booking.admin.service";
import {
  assignSchema,
  candidatesQuerySchema,
  reasonOnlySchema,
  reassignSchema,
} from "@/modules/dispatch/dispatch.schemas";
import * as dispatch from "@/modules/dispatch/dispatch.service";
import { createQuoteSchema } from "@/modules/quotes/quote.schemas";
import * as quotes from "@/modules/quotes/quote.service";

const router = Router();

// Administrators and dispatchers both manage bookings
router.use(authenticate, staffOnly);

const ctx = (req: Request): AuditContext => ({
  actorId: req.auth!.userId,
  actorRole: req.auth!.role,
  ip: req.ip,
  userAgent: req.get("user-agent"),
});

const refParam = (req: Request) => String(req.params.idOrRef);

router.get("/stats", async (_req, res) => {
  res.json({ success: true, data: await bookings.getBookingStats() });
});

router.get("/", async (req, res) => {
  const parsed = adminBookingsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    throw ApiError.badRequest("Invalid query", parsed.error.flatten().fieldErrors);
  }
  res.json({ success: true, data: await bookings.listBookings(parsed.data) });
});

router.get("/:idOrRef", async (req, res) => {
  res.json({ success: true, data: await bookings.getBookingDetail(refParam(req)) });
});

router.post("/:idOrRef/approve", async (req, res) => {
  const data = await bookings.approveBooking(refParam(req), ctx(req));
  res.json({ success: true, message: "Request approved", data });
});

router.post("/:idOrRef/reject", validate(reasonSchema), async (req, res) => {
  const data = await bookings.rejectBooking(refParam(req), req.body.reason, ctx(req));
  res.json({ success: true, message: "Request rejected", data });
});

router.post("/:idOrRef/reschedule", validate(rescheduleSchema), async (req, res) => {
  const data = await bookings.rescheduleBooking(refParam(req), req.body, ctx(req));
  res.json({ success: true, message: "Booking rescheduled", data });
});

router.post("/:idOrRef/cancel", validate(reasonSchema), async (req, res) => {
  const data = await bookings.cancelBookingByStaff(refParam(req), req.body.reason, ctx(req));
  res.json({ success: true, message: "Booking cancelled", data });
});

// Quotes

router.get("/:idOrRef/quotes", async (req, res) => {
  res.json({ success: true, data: await quotes.listBookingQuotes(refParam(req)) });
});

router.post("/:idOrRef/quotes", validate(createQuoteSchema), async (req, res) => {
  const data = await quotes.createQuote(refParam(req), req.body, ctx(req));
  res.status(201).json({ success: true, message: "Quote sent", data });
});

router.post("/:idOrRef/quotes/current/withdraw", validate(reasonSchema), async (req, res) => {
  const data = await quotes.withdrawCurrentQuote(refParam(req), req.body.reason, ctx(req));
  res.json({ success: true, message: "Quote withdrawn", data });
});

// Dispatch

router.get("/:idOrRef/candidates", async (req, res) => {
  const parsed = candidatesQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    throw ApiError.badRequest("Invalid query", parsed.error.flatten().fieldErrors);
  }
  res.json({ success: true, data: await dispatch.listCandidates(refParam(req), parsed.data.q) });
});

router.post("/:idOrRef/assign", validate(assignSchema), async (req, res) => {
  const data = await dispatch.assignBooking(refParam(req), req.body, ctx(req));
  res.json({ success: true, message: "Technician assigned", data });
});

router.post("/:idOrRef/reassign", validate(reassignSchema), async (req, res) => {
  const data = await dispatch.reassignBooking(refParam(req), req.body, ctx(req));
  res.json({ success: true, message: "Technician changed", data });
});

router.post("/:idOrRef/unassign", validate(reasonOnlySchema), async (req, res) => {
  const data = await dispatch.unassignBooking(refParam(req), req.body.reason, ctx(req));
  res.json({ success: true, message: "Technician removed", data });
});

router.post("/:idOrRef/issues/:issueId/resolve", validate(resolveIssueSchema), async (req, res) => {
  const data = await resolveIssue(
    refParam(req),
    String(req.params.issueId),
    req.body.resolution,
    ctx(req)
  );
  res.json({ success: true, message: "Marked as followed up", data });
});

// Administrators only: confirms a booking that was paid another way, until online payment exists
router.post("/:idOrRef/confirm-manually", adminOnly, validate(reasonOnlySchema), async (req, res) => {
  const data = await dispatch.confirmBookingManually(refParam(req), req.body.reason, ctx(req));
  res.json({ success: true, message: "Booking confirmed", data });
});

export default router;