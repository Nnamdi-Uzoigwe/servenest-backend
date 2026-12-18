import { Schema, model, type Types } from "mongoose";
import { PAYOUT_STATUSES, type PayoutStatus } from "@/constants/earnings";

export interface IPayoutEvent {
  type: string;
  at: Date;
  note?: string;
}

export interface IPayout {
  _id: Types.ObjectId;
  // The technician's profile, which is what the ledger is keyed by
  technician: Types.ObjectId;
  technicianUser: Types.ObjectId;
  // Whole kobo
  amount: number;
  status: PayoutStatus;
  // True while the payout is waiting or being sent. At most one per technician.
  open?: boolean;
  // Sent to Paystack with the transfer and never changed, so a retry can never pay twice
  reference: string;
  // A copy taken when it was requested, so changing the bank account later does not redirect it
  recipientCode: string;
  bank: { bankName: string; accountName: string; accountLast4: string };
  requestedAt: Date;
  reviewedBy?: Types.ObjectId;
  reviewedAt?: Date;
  paidAt?: Date;
  rejectionReason?: string;
  // Why the last attempt did not go through, for staff
  lastError?: string;
  // True when we do not know whether Paystack received the transfer
  unconfirmed?: boolean;
  paystack?: { transferCode?: string; status?: string; fee?: number };
  events: IPayoutEvent[];
  createdAt: Date;
  updatedAt: Date;
}

const eventSchema = new Schema<IPayoutEvent>(
  {
    type: { type: String, required: true },
    at: { type: Date, required: true },
    note: { type: String, maxlength: 300 },
  },
  { _id: false }
);

const payoutSchema = new Schema<IPayout>(
  {
    technician: { type: Schema.Types.ObjectId, ref: "TechnicianProfile", required: true },
    technicianUser: { type: Schema.Types.ObjectId, ref: "User", required: true },
    amount: {
      type: Number,
      required: true,
      validate: { validator: (v: number) => Number.isInteger(v) && v > 0, message: "Whole kobo above zero" },
    },
    status: { type: String, enum: PAYOUT_STATUSES, default: "requested" },
    open: Boolean,
    reference: { type: String, required: true, unique: true },
    recipientCode: { type: String, required: true },
    bank: {
      bankName: { type: String, required: true },
      accountName: { type: String, required: true },
      accountLast4: { type: String, required: true },
    },
    requestedAt: { type: Date, required: true },
    reviewedBy: { type: Schema.Types.ObjectId, ref: "User" },
    reviewedAt: Date,
    paidAt: Date,
    rejectionReason: { type: String, maxlength: 300 },
    lastError: { type: String, maxlength: 300 },
    unconfirmed: Boolean,
    paystack: { transferCode: String, status: String, fee: Number },
    events: { type: [eventSchema], default: [] },
  },
  { timestamps: true }
);

payoutSchema.index({ technician: 1, createdAt: -1 });
payoutSchema.index({ status: 1, createdAt: -1 });
// A technician can have only one payout in progress. A second request at the same moment is refused by the database.
payoutSchema.index({ technician: 1 }, { unique: true, partialFilterExpression: { open: true } });

export const Payout = model<IPayout>("Payout", payoutSchema);