import type { JobStage } from "@/constants/booking";
import { formatLongDate } from "@/utils/lagosTime";
import type { IBooking } from "@/modules/bookings/booking.model";

export type JobGroup = "new" | "upcoming" | "active" | "completed";
export type NextKey = "accept" | "on_the_way" | "arrived" | "start" | "complete";

export interface NextAction {
  key: NextKey;
  label: string;
  // Why it cannot be done yet, for example "You can set off from Tuesday 3 December 2026"
  blockedReason?: string;
}

type Basics = Pick<IBooking, "status" | "jobStage" | "preferredDate">;

export const stageOf = (b: Pick<IBooking, "jobStage">): JobStage => b.jobStage ?? "assigned";

// Where a job sits on the technician's dashboard
export function groupOf(b: Basics, today: string): JobGroup {
  if (b.status === "completed") return "completed";

  const stage = stageOf(b);
  if (stage === "assigned") return "new";
  if (stage === "accepted" && b.preferredDate > today) return "upcoming";
  return "active";
}

// The one thing the technician can do next
export function nextActionOf(b: Basics, today: string): NextAction | null {
  if (b.status === "completed" || b.status === "cancelled") return null;

  switch (stageOf(b)) {
    case "assigned":
      return { key: "accept", label: "Accept job" };
    case "accepted":
      return {
        key: "on_the_way",
        label: "I am on my way",
        ...(b.preferredDate > today
          ? { blockedReason: `You can set off from ${formatLongDate(b.preferredDate)}` }
          : {}),
      };
    case "on_the_way":
      return { key: "arrived", label: "I have arrived" };
    case "arrived":
      return { key: "start", label: "Start work" };
    case "in_progress":
      return { key: "complete", label: "Complete job" };
    default:
      return null;
  }
}

interface PopulatedCustomer {
  fullName: string;
}

// What a technician may see. Before they accept: the service, the problem and the area.
// After: the street, the customer's name and phone number.
export function presentJob(b: IBooking, today: string, detailed: boolean) {
  const stage = stageOf(b);
  const accepted = stage !== "assigned";
  const customer = b.customer as unknown as PopulatedCustomer | undefined;
  const job = b.job;

  return {
    _id: b._id,
    reference: b.reference,
    status: b.status,
    jobStage: stage,
    group: groupOf(b, today),
    next: nextActionOf(b, today),
    service: {
      name: b.serviceSnapshot.name,
      categoryName: b.serviceSnapshot.categoryName,
      estimatedDurationMinutes: b.serviceSnapshot.estimatedDurationMinutes,
    },
    description: b.description,
    preferredDate: b.preferredDate,
    preferredWindow: b.preferredWindow,
    address: accepted
      ? {
          label: b.address.label,
          street: b.address.street,
          landmark: b.address.landmark,
          city: b.address.city,
          state: b.address.state,
        }
      : { city: b.address.city, state: b.address.state },
    ...(accepted
      ? { customer: { name: customer?.fullName ?? "Customer", phone: b.contactPhone } }
      : {}),
    times: {
      acceptedAt: job?.acceptedAt,
      onTheWayAt: job?.onTheWayAt,
      arrivedAt: job?.arrivedAt,
      startedAt: job?.startedAt,
      completedAt: job?.completedAt,
    },
    createdAt: b.createdAt,
    ...(detailed
      ? {
          problemPhotos: b.photos,
          evidence: {
            photos: job?.photos ?? [],
            notes: job?.notes ?? [],
            // Whether staff have followed up, but not what they wrote
            issues: (job?.issues ?? []).map((i) => ({
              _id: i._id,
              note: i.note,
              photo: i.photo,
              at: i.at,
              resolved: !!i.resolvedAt,
            })),
            summary: job?.summary,
          },
        }
      : { problemPhotoCount: b.photos.length }),
  };
}