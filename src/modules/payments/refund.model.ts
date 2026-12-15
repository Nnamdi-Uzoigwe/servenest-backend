import { Schema, model, type Types } from "mongoose";

export const REFUND_STATUSES = [
  "requested",
  "unconfirmed",
  "pending",
  "processing",
  "needs_attention",
  "processed",
  "failed",
] as const;
export type RefundStatus = (typeof REFUND_STATUSES)[number];

// "cancellation" is the system refunding a cancelled booking. "staff" is an administrator's decision.
export const REFUND_KINDS = ["cancellation", "staff"] as const;
export type RefundKind = (typeof REFUND_KINDS)[number];

export interface IRefundEvent {
  type: string;
  at: Date;
  note?: string;
}

export interface IRefund {
  _id: Types.ObjectId;
  payment: Types.ObjectId;
  paymentReference: string;
  booking: Types.ObjectId;
  bookingReference: string;
  customer: Types.ObjectId;
  // Whole kobo
  amount: number;
  currency: string;
  method: "paystack" | "offline";
  kind: RefundKind;
  status: RefundStatus;
  // Internal, never shown to the customer
  reason: string;
  // Missing when the system did it
  initiatedBy?: Types.ObjectId;
  paystack?: { refundId?: number; expectedAt?: Date; lastStatus?: string };
  events: IRefundEvent[];
  createdAt: Date;
  updatedAt: Date;
}

const eventSchema = new Schema<IRefundEvent>(
  {
    type: { type: String, required: true },
    at: { type: Date, required: true },
    note: { type: String, maxlength: 300 },
  },
  { _id: false }
);

const refundSchema = new Schema<IRefund>(
  {
    payment: { type: Schema.Types.ObjectId, ref: "Payment", required: true },
    paymentReference: { type: String, required: true },
    booking: { type: Schema.Types.ObjectId, ref: "Booking", required: true },
    bookingReference: { type: String, required: true },
    customer: { type: Schema.Types.ObjectId, ref: "User", required: true },
    amount: {
      type: Number,
      required: true,
      validate: { validator: (v: number) => Number.isInteger(v) && v > 0, message: "Whole kobo above zero" },
    },
    currency: { type: String, required: true },
    method: { type: String, enum: ["paystack", "offline"], required: true },
    kind: { type: String, enum: REFUND_KINDS, required: true },
    status: { type: String, enum: REFUND_STATUSES, default: "requested" },
    reason: { type: String, required: true, maxlength: 300 },
    initiatedBy: { type: Schema.Types.ObjectId, ref: "User" },
    paystack: {
      refundId: Number,
      expectedAt: Date,
      lastStatus: String,
    },
    events: { type: [eventSchema], default: [] },
  },
  { timestamps: true }
);

refundSchema.index({ payment: 1, createdAt: -1 });
refundSchema.index({ booking: 1 });
refundSchema.index({ status: 1 });

export const Refund = model<IRefund>("Refund", refundSchema);