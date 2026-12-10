import { Router, type Request } from "express";
import { requireApprovedTechnician } from "@/middleware/authorize";
import { authenticate } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import { ApiError } from "@/utils/ApiError";
import type { AuditContext } from "@/modules/audit/audit.service";
import {
  completeSchema,
  declineSchema,
  issueSchema,
  listJobsQuerySchema,
  noteSchema,
  photoSchema,
} from "@/modules/jobs/job.schemas";
import * as jobs from "@/modules/jobs/job.service";

const router = Router();

// Business rules 3 and 7: only an approved technician, and only the jobs assigned to them.
// Every service call below is filtered by the technician's own profile.
router.use(authenticate, requireApprovedTechnician);

const ctx = (req: Request): AuditContext => ({
  actorId: req.auth!.userId,
  actorRole: req.auth!.role,
  ip: req.ip,
  userAgent: req.get("user-agent"),
});

const me = (req: Request) => req.auth!.technicianProfileId!;
const ref = (req: Request) => String(req.params.ref);

router.get("/summary", async (req, res) => {
  res.json({ success: true, data: await jobs.jobSummary(me(req)) });
});

router.get("/", async (req, res) => {
  const parsed = listJobsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    throw ApiError.badRequest("Invalid query", parsed.error.flatten().fieldErrors);
  }
  res.json({ success: true, data: await jobs.listJobs(me(req), parsed.data) });
});

router.get("/:ref", async (req, res) => {
  res.json({ success: true, data: await jobs.getJob(me(req), ref(req)) });
});

router.post("/:ref/accept", async (req, res) => {
  const data = await jobs.acceptJob(me(req), ref(req), ctx(req));
  res.json({ success: true, message: "Job accepted", data });
});

router.post("/:ref/decline", validate(declineSchema), async (req, res) => {
  const data = await jobs.declineJob(me(req), ref(req), req.body.reason, ctx(req));
  res.json({ success: true, message: "Job declined", data });
});

router.post("/:ref/on-the-way", async (req, res) => {
  const data = await jobs.setOffForJob(me(req), ref(req), ctx(req));
  res.json({ success: true, data });
});

router.post("/:ref/arrived", async (req, res) => {
  const data = await jobs.arriveAtJob(me(req), ref(req), ctx(req));
  res.json({ success: true, data });
});

router.post("/:ref/start", async (req, res) => {
  const data = await jobs.startJob(me(req), ref(req), ctx(req));
  res.json({ success: true, data });
});

router.post("/:ref/complete", validate(completeSchema), async (req, res) => {
  const data = await jobs.completeJob(me(req), ref(req), req.body.summary, ctx(req));
  res.json({ success: true, message: "Job completed", data });
});

router.post("/:ref/photos", validate(photoSchema), async (req, res) => {
  const data = await jobs.addPhoto(me(req), ref(req), req.auth!.userId, req.body);
  res.status(201).json({ success: true, data });
});

router.delete("/:ref/photos/:photoId", async (req, res) => {
  const data = await jobs.removePhoto(me(req), ref(req), String(req.params.photoId));
  res.json({ success: true, data });
});

router.post("/:ref/notes", validate(noteSchema), async (req, res) => {
  const data = await jobs.addNote(me(req), ref(req), req.body.text);
  res.status(201).json({ success: true, data });
});

router.post("/:ref/issues", validate(issueSchema), async (req, res) => {
  const data = await jobs.flagIssue(me(req), ref(req), req.auth!.userId, req.body);
  res.status(201).json({ success: true, message: "The team has been told", data });
});

export default router;