import type { PopulateOptions } from "mongoose";
import type { BookingStatus, JobStage } from "@/constants/booking";

// The technician is shown to the customer while the job is on, and after it is done
export const TECHNICIAN_VISIBLE: readonly BookingStatus[] = ["assigned", "ongoing", "completed"];

export interface PopulatedTechnician {
  user?: { fullName: string; avatar?: { url: string }; phone?: string } | null;
  yearsOfExperience: number;
  completedJobsCount: number;
  ratingAverage: number;
  verification?: { idReviewed?: boolean };
  references?: { outcome: string }[];
}

// Only what the customer's screens need, so nothing else can leak by accident
export const DETAIL_TECHNICIAN: PopulateOptions = {
  path: "technician",
  select: "user ratingAverage completedJobsCount yearsOfExperience verification references.outcome",
  populate: { path: "user", select: "fullName avatar phone" },
};

export const LIST_TECHNICIAN: PopulateOptions = {
  path: "technician",
  select: "user",
  populate: { path: "user", select: "fullName" },
};

interface BookingState {
  status: BookingStatus;
  jobStage?: JobStage;
}

// What a customer is allowed to know about the technician on their job
export function customerTechnician(tech: PopulatedTechnician | null | undefined, booking: BookingState) {
  const user = tech?.user;
  if (!tech || !user || !TECHNICIAN_VISIBLE.includes(booking.status)) return undefined;

  // The number is shared once the technician has accepted, and only while the job is active
  const contactable =
    (booking.status === "assigned" || booking.status === "ongoing") &&
    !!booking.jobStage &&
    booking.jobStage !== "assigned";

  return {
    name: user.fullName,
    ...(user.avatar?.url ? { avatarUrl: user.avatar.url } : {}),
    yearsOfExperience: tech.yearsOfExperience,
    completedJobsCount: tech.completedJobsCount,
    ...(tech.ratingAverage > 0 ? { ratingAverage: tech.ratingAverage } : {}),
    // Counts only. Who the references are stays private.
    checks: {
      idReviewed: !!tech.verification?.idReviewed,
      referencesVouched: (tech.references ?? []).filter((r) => r.outcome === "vouched").length,
    },
    ...(contactable && user.phone ? { phone: user.phone } : {}),
  };
}