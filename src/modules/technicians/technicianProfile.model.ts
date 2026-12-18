import { Schema, model, type HydratedDocument, type Types } from "mongoose";
import {
  DOCUMENT_TYPES,
  TECHNICIAN_APPROVAL_STATUSES,
  WEEKDAYS,
  type DocumentType,
  type TechnicianApprovalStatus,
  type Weekday,
} from "@/constants/enums";
import {
  MAX_REFERENCES,
  REFERENCE_OUTCOMES,
  REFERENCE_RELATIONSHIPS,
  REJECTION_REASON_CODES,
  type ReferenceOutcome,
  type ReferenceRelationship,
  type RejectionReasonCode,
} from "@/constants/trust";

export interface ITechnicianDocument {
  _id?: Types.ObjectId;
  type: DocumentType;
  name: string;
  url: string;
  publicId: string;
  uploadedAt: Date;
}

export interface IWorkingLocation {
  state: string;
  city: string;
}

export interface IAvailabilitySlot {
  day: Weekday;
  startTime: string; // "08:00"
  endTime: string; // "17:00"
}

// Someone who can vouch for the technician. Staff call them and record the result.
export interface IReference {
  _id: Types.ObjectId;
  name: string;
  phone: string;
  relationship: ReferenceRelationship;
  outcome: ReferenceOutcome;
  // Internal, never shown to the technician
  note?: string;
  checkedBy?: Types.ObjectId;
  checkedAt?: Date;
}

// What was checked when the technician was approved
export interface IVerification {
  idReviewed?: boolean;
  verifiedAt?: Date;
  verifiedBy?: Types.ObjectId;
}

// Where a technician's payouts go. Only what is needed is kept: the full account number stays with Paystack.
export interface IPayoutAccount {
  bankCode: string;
  bankName: string;
  accountLast4: string;
  accountName: string;
  // False when the name could not be checked with the bank, which only happens in test mode
  nameVerified: boolean;
  recipientCode: string;
  addedAt: Date;
}

export interface ITechnicianProfile {
  _id: Types.ObjectId;
  user: Types.ObjectId;
  residentialAddress: string;
  bio?: string;
  yearsOfExperience: number;
  specializations: string[];
  serviceCategories: Types.ObjectId[];
  workingLocations: IWorkingLocation[];
  weeklyAvailability: IAvailabilitySlot[];
  isAvailable: boolean;
  documents: ITechnicianDocument[];
  references: IReference[];
  approvalStatus: TechnicianApprovalStatus;
  // The readable message the technician sees
  rejectionReason?: string;
  // The ticked reasons, so the app can point at exactly what to fix
  rejectionReasons: RejectionReasonCode[];
  suspensionReason?: string;
  verification?: IVerification;
  payoutAccount?: IPayoutAccount;
  reviewedBy?: Types.ObjectId;
  reviewedAt?: Date;
  ratingAverage: number;
  ratingCount: number;
  completedJobsCount: number;
  createdAt: Date;
  updatedAt: Date;
}

export type TechnicianProfileDocument = HydratedDocument<ITechnicianProfile>;

const documentSchema = new Schema<ITechnicianDocument>(
  {
    type: { type: String, enum: DOCUMENT_TYPES, required: true },
    name: { type: String, required: true, trim: true },
    url: { type: String, required: true },
    publicId: { type: String, required: true },
    uploadedAt: { type: Date, default: Date.now },
  },
  { _id: true }
);

const referenceSchema = new Schema<IReference>(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    phone: { type: String, required: true, trim: true },
    relationship: { type: String, enum: REFERENCE_RELATIONSHIPS, required: true },
    outcome: { type: String, enum: REFERENCE_OUTCOMES, default: "pending" },
    note: { type: String, maxlength: 300 },
    checkedBy: { type: Schema.Types.ObjectId, ref: "User" },
    checkedAt: Date,
  },
  { _id: true }
);

const locationSchema = new Schema<IWorkingLocation>(
  {
    state: { type: String, required: true, trim: true },
    city: { type: String, required: true, trim: true },
  },
  { _id: false }
);

const slotSchema = new Schema<IAvailabilitySlot>(
  {
    day: { type: String, enum: WEEKDAYS, required: true },
    startTime: { type: String, required: true, match: /^([01]\d|2[0-3]):[0-5]\d$/ },
    endTime: { type: String, required: true, match: /^([01]\d|2[0-3]):[0-5]\d$/ },
  },
  { _id: false }
);

const technicianProfileSchema = new Schema<ITechnicianProfile>(
  {
    user: { type: Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    residentialAddress: { type: String, required: true, trim: true },
    bio: { type: String, trim: true, maxlength: 1000 },
    yearsOfExperience: { type: Number, required: true, min: 0, max: 60 },
    specializations: { type: [String], default: [] },
    serviceCategories: [{ type: Schema.Types.ObjectId, ref: "ServiceCategory" }],
    workingLocations: { type: [locationSchema], default: [] },
    weeklyAvailability: { type: [slotSchema], default: [] },
    isAvailable: { type: Boolean, default: false },
    documents: { type: [documentSchema], default: [] },
    references: {
      type: [referenceSchema],
      default: [],
      validate: {
        validator: (v: unknown[]) => v.length <= MAX_REFERENCES,
        message: `At most ${MAX_REFERENCES} references`,
      },
    },
    approvalStatus: {
      type: String,
      enum: TECHNICIAN_APPROVAL_STATUSES,
      default: "pending",
      index: true,
    },
    rejectionReason: String,
    rejectionReasons: { type: [{ type: String, enum: REJECTION_REASON_CODES }], default: [] },
    suspensionReason: String,
    verification: {
      idReviewed: Boolean,
      verifiedAt: Date,
      verifiedBy: { type: Schema.Types.ObjectId, ref: "User" },
    },
    payoutAccount: {
      bankCode: String,
      bankName: String,
      accountLast4: String,
      accountName: String,
      nameVerified: Boolean,
      recipientCode: String,
      addedAt: Date,
    },
    reviewedBy: { type: Schema.Types.ObjectId, ref: "User" },
    reviewedAt: Date,
    ratingAverage: { type: Number, default: 0, min: 0, max: 5 },
    ratingCount: { type: Number, default: 0, min: 0 },
    completedJobsCount: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true }
);

technicianProfileSchema.index({ approvalStatus: 1, isAvailable: 1 });
technicianProfileSchema.index({ "workingLocations.state": 1, "workingLocations.city": 1 });

export const TechnicianProfile = model<ITechnicianProfile>(
  "TechnicianProfile",
  technicianProfileSchema
);