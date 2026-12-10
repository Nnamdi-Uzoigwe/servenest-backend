import { Schema, model, type Types } from "mongoose";
import {
  BOOKING_STATUSES,
  BOOKING_WINDOWS,
  JOB_PHOTO_KINDS,
  JOB_STAGES,
  type BookingStatus,
  type BookingWindow,
  type JobPhotoKind,
  type JobStage,
} from "@/constants/booking";
import { ROLES, type Role } from "@/constants/enums";

export interface IBookingPhoto {
  url: string;
  publicId: string;
}

// A copy of the address at the time of booking
export interface IBookingAddress {
  label: string;
  street: string;
  landmark: string;
  city: string;
  state: string;
}

// A copy of the service at the time of booking
export interface IServiceSnapshot {
  name: string;
  categoryName: string;
  // Whole kobo
  startingPrice: number;
  estimatedDurationMinutes: number;
}

export interface IStatusEvent {
  status: BookingStatus;
  at: Date;
  by?: Types.ObjectId;
  byRole?: Role;
  // Shown to the customer, so keep internal remarks out of it
  note?: string;
}

export interface IBookingCancellation {
  by: "customer" | "admin";
  reason?: string;
  at: Date;
}

export type AssignmentEventType = "assigned" | "reassigned" | "unassigned" | "declined";

// Staff only. Customers never receive this log.
export interface IAssignmentEvent {
  type: AssignmentEventType;
  technician: Types.ObjectId;
  previousTechnician?: Types.ObjectId;
  by?: Types.ObjectId;
  byRole?: Role;
  at: Date;
  // Why it was reassigned, unassigned or declined
  note?: string;
  // Why a technician outside the job's service, area or hours was chosen anyway
  override?: string;
}

// Set when staff confirm a booking without online payment
export interface IManualConfirmation {
  reason: string;
  by: Types.ObjectId;
  at: Date;
}

export interface IJobPhoto {
  _id: Types.ObjectId;
  kind: JobPhotoKind;
  url: string;
  publicId: string;
  at: Date;
}

export interface IJobNote {
  _id: Types.ObjectId;
  text: string;
  at: Date;
}

// "More is needed" or "something is wrong", raised by the technician. Staff follow up by phone.
export interface IJobIssue {
  _id: Types.ObjectId;
  note: string;
  photo?: IBookingPhoto;
  at: Date;
  resolvedAt?: Date;
  resolvedBy?: Types.ObjectId;
  resolution?: string;
}

// What the technician records while doing the job. Never sent to the customer.
export interface IJob {
  acceptedAt?: Date;
  onTheWayAt?: Date;
  arrivedAt?: Date;
  startedAt?: Date;
  completedAt?: Date;
  summary?: string;
  photos: IJobPhoto[];
  notes: IJobNote[];
  issues: IJobIssue[];
}

export interface IBooking {
  _id: Types.ObjectId;
  // Readable number, for example SN-000123
  reference: string;
  customer: Types.ObjectId;
  service: Types.ObjectId;
  serviceSnapshot: IServiceSnapshot;
  description: string;
  photos: IBookingPhoto[];
  address: IBookingAddress;
  contactPhone: string;
  // YYYY-MM-DD in Nigerian time
  preferredDate: string;
  preferredWindow: BookingWindow;
  status: BookingStatus;
  statusHistory: IStatusEvent[];
  rejectionReason?: string;
  cancellation?: IBookingCancellation;

  // Dispatch
  technician?: Types.ObjectId;
  technicianUser?: Types.ObjectId;
  assignedAt?: Date;
  assignedBy?: Types.ObjectId;
  assignmentHistory: IAssignmentEvent[];
  // True while a technician holds this date and time window. Backs the no double booking rule.
  holdsSlot?: boolean;
  jobStage?: JobStage;
  manualConfirmation?: IManualConfirmation;

  // The job itself
  job?: IJob;
  // True while a flagged issue has not been followed up
  jobIssueOpen?: boolean;

  // Sent by the app so a retry returns the same booking instead of creating a second one
  clientRequestId?: string;
  createdAt: Date;
  updatedAt: Date;
}

const photoSchema = new Schema<IBookingPhoto>(
  { url: { type: String, required: true }, publicId: { type: String, required: true } },
  { _id: false }
);

const addressSchema = new Schema<IBookingAddress>(
  {
    label: { type: String, default: "", trim: true },
    street: { type: String, required: true, trim: true },
    landmark: { type: String, default: "", trim: true },
    city: { type: String, required: true, trim: true },
    state: { type: String, required: true, trim: true },
  },
  { _id: false }
);

const snapshotSchema = new Schema<IServiceSnapshot>(
  {
    name: { type: String, required: true },
    categoryName: { type: String, required: true },
    startingPrice: { type: Number, required: true, min: 0 },
    estimatedDurationMinutes: { type: Number, required: true, min: 1 },
  },
  { _id: false }
);

const eventSchema = new Schema<IStatusEvent>(
  {
    status: { type: String, enum: BOOKING_STATUSES, required: true },
    at: { type: Date, required: true },
    by: { type: Schema.Types.ObjectId, ref: "User" },
    byRole: { type: String, enum: ROLES },
    note: { type: String, maxlength: 500 },
  },
  { _id: false }
);

const cancellationSchema = new Schema<IBookingCancellation>(
  {
    by: { type: String, enum: ["customer", "admin"], required: true },
    reason: { type: String, maxlength: 500 },
    at: { type: Date, required: true },
  },
  { _id: false }
);

const assignmentEventSchema = new Schema<IAssignmentEvent>(
  {
    type: { type: String, enum: ["assigned", "reassigned", "unassigned", "declined"], required: true },
    technician: { type: Schema.Types.ObjectId, ref: "TechnicianProfile", required: true },
    previousTechnician: { type: Schema.Types.ObjectId, ref: "TechnicianProfile" },
    by: { type: Schema.Types.ObjectId, ref: "User" },
    byRole: { type: String, enum: ROLES },
    at: { type: Date, required: true },
    note: { type: String, maxlength: 300 },
    override: { type: String, maxlength: 300 },
  },
  { _id: false }
);

const manualConfirmationSchema = new Schema<IManualConfirmation>(
  {
    reason: { type: String, required: true, maxlength: 300 },
    by: { type: Schema.Types.ObjectId, ref: "User", required: true },
    at: { type: Date, required: true },
  },
  { _id: false }
);

const jobPhotoSchema = new Schema<IJobPhoto>({
  kind: { type: String, enum: JOB_PHOTO_KINDS, required: true },
  url: { type: String, required: true },
  publicId: { type: String, required: true },
  at: { type: Date, required: true },
});

const jobNoteSchema = new Schema<IJobNote>({
  text: { type: String, required: true, maxlength: 500 },
  at: { type: Date, required: true },
});

const jobIssueSchema = new Schema<IJobIssue>({
  note: { type: String, required: true, maxlength: 500 },
  photo: { type: photoSchema },
  at: { type: Date, required: true },
  resolvedAt: Date,
  resolvedBy: { type: Schema.Types.ObjectId, ref: "User" },
  resolution: { type: String, maxlength: 500 },
});

const jobSchema = new Schema<IJob>(
  {
    acceptedAt: Date,
    onTheWayAt: Date,
    arrivedAt: Date,
    startedAt: Date,
    completedAt: Date,
    summary: { type: String, maxlength: 1000 },
    photos: { type: [jobPhotoSchema], default: [] },
    notes: { type: [jobNoteSchema], default: [] },
    issues: { type: [jobIssueSchema], default: [] },
  },
  { _id: false }
);

const bookingSchema = new Schema<IBooking>(
  {
    reference: { type: String, required: true, unique: true },
    customer: { type: Schema.Types.ObjectId, ref: "User", required: true },
    service: { type: Schema.Types.ObjectId, ref: "Service", required: true },
    serviceSnapshot: { type: snapshotSchema, required: true },
    description: { type: String, required: true, trim: true, minlength: 10, maxlength: 1000 },
    photos: { type: [photoSchema], default: [] },
    address: { type: addressSchema, required: true },
    contactPhone: { type: String, required: true, trim: true },
    preferredDate: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
    preferredWindow: { type: String, enum: BOOKING_WINDOWS, required: true },
    status: { type: String, enum: BOOKING_STATUSES, default: "pending_review" },
    statusHistory: { type: [eventSchema], default: [] },
    rejectionReason: { type: String, maxlength: 500 },
    cancellation: cancellationSchema,

    technician: { type: Schema.Types.ObjectId, ref: "TechnicianProfile" },
    technicianUser: { type: Schema.Types.ObjectId, ref: "User" },
    assignedAt: Date,
    assignedBy: { type: Schema.Types.ObjectId, ref: "User" },
    assignmentHistory: { type: [assignmentEventSchema], default: [] },
    holdsSlot: Boolean,
    jobStage: { type: String, enum: JOB_STAGES },
    manualConfirmation: manualConfirmationSchema,

    job: jobSchema,
    jobIssueOpen: Boolean,

    clientRequestId: { type: String, minlength: 8, maxlength: 64 },
  },
  { timestamps: true }
);

bookingSchema.index({ customer: 1, createdAt: -1 });
bookingSchema.index({ customer: 1, status: 1 });
// The admin queue: oldest waiting first
bookingSchema.index({ status: 1, createdAt: 1 });
bookingSchema.index({ status: 1, preferredDate: 1 });
bookingSchema.index({ preferredDate: 1 });
bookingSchema.index({ technician: 1, status: 1 });
bookingSchema.index(
  { customer: 1, clientRequestId: 1 },
  { unique: true, partialFilterExpression: { clientRequestId: { $type: "string" } } }
);
// A technician can hold only one job per date and time window. The database refuses a second one,
// so two dispatchers assigning at the same moment can never double book.
bookingSchema.index(
  { technician: 1, preferredDate: 1, preferredWindow: 1 },
  { unique: true, partialFilterExpression: { holdsSlot: true } }
);

export const Booking = model<IBooking>("Booking", bookingSchema);