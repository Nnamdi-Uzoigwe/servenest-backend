import { z } from "zod";
import { JOB_PHOTO_KINDS } from "@/constants/booking";

const image = z.object({
  url: z.string().url().max(500),
  publicId: z.string().min(10).max(200),
});

export const listJobsQuerySchema = z.object({
  group: z.enum(["new", "upcoming", "active", "completed"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const declineSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(5, "Give a reason of at least 5 characters")
    .max(300, "Keep the reason under 300 characters"),
});

export const completeSchema = z.object({
  summary: z
    .string()
    .trim()
    .min(10, "Describe what you did in at least 10 characters")
    .max(1000, "Keep the summary under 1000 characters"),
});

export const photoSchema = image.extend({ kind: z.enum(JOB_PHOTO_KINDS) });

export const noteSchema = z.object({
  text: z.string().trim().min(2, "Write a note").max(500, "Keep the note under 500 characters"),
});

export const issueSchema = z.object({
  note: z
    .string()
    .trim()
    .min(5, "Describe the problem in at least 5 characters")
    .max(500, "Keep it under 500 characters"),
  photo: image.optional(),
});

export const resolveIssueSchema = z.object({
  // Internal. The technician only sees that the team followed up.
  resolution: z
    .string()
    .trim()
    .min(5, "Say what you did, in at least 5 characters")
    .max(500, "Keep it under 500 characters"),
});

export type ListJobsQuery = z.infer<typeof listJobsQuerySchema>;
export type PhotoInput = z.infer<typeof photoSchema>;
export type IssueInput = z.infer<typeof issueSchema>;