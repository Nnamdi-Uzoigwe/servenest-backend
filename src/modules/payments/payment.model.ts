import { Schema, model, type Types } from "mongoose";
import {
  PAYMENT_METHODS,
  PAYMENT_STATUSES,
  type PaymentMethod,
  type PaymentStatus,
} from "@/constants/payment";

export interface IPaymentEvent {
  type: string;
  at: Date;
  note?: string;
}

export interface IPayment {
  _id: Types.ObjectId;
  // Our own reference, sent to Paystack. For example SNP-M3K9Q2-1A2B3C4D5E
  reference: string;
  booking: Types.ObjectId;
  bookingReference: string;
  quote: Types.ObjectId;
  customer: Types.ObjectId;
  // Whole kobo, taken from the accepted quote and never from the app
  amount: number;
  currency: string;
  status: PaymentStatus;
  method: PaymentMethod;
  channel?: string;
  paidAt?: Date;
  // The share ServeNest keeps, recorded when the payment was made so later changes never rewrite it
  commissionPercent: number;
  paystack?: {
    accessCode?: string;
    authorizationUrl?: string;
    transactionId?: number;
    gatewayResponse?: string;
    fees?: number;
  };
  offline?: { reason: string; by: Types.ObjectId };
  // Paid, but the booking no longer needed it (for example it was already paid another way)
  needsRefund?: boolean;
  // Something staff should look at, for example an amount that did not match
  flag?: string;
  refundedAmount: number;
  // The last few things that happened to this payment
  events: IPaymentEvent[];
  createdAt: Date;
  updatedAt: Date;
}

const eventSchema = new Schema<IPaymentEvent>(
  {
    type: { type: String, required: true },
    at: { type: Date, required: true },
    note: { type: String, maxlength: 300 },
  },
  { _id: false }
);

const kobo = {
  validator: (v: number) => Number.isInteger(v) && v >= 0,
  message: "{PATH} must be a whole number of kobo",
};

const paymentSchema = new Schema<IPayment>(
  {
    reference: { type: String, required: true, unique: true },
    booking: { type: Schema.Types.ObjectId, ref: "Booking", required: true },
    bookingReference: { type: String, required: true },
    quote: { type: Schema.Types.ObjectId, ref: "Quotation", required: true },
    customer: { type: Schema.Types.ObjectId, ref: "User", required: true },
    amount: { type: Number, required: true, validate: kobo },
    currency: { type: String, required: true, default: "NGN" },
    status: { type: String, enum: PAYMENT_STATUSES, default: "pending" },
    method: { type: String, enum: PAYMENT_METHODS, required: true },
    channel: String,
    paidAt: Date,
    commissionPercent: { type: Number, required: true, min: 0, max: 100 },
    paystack: {
      accessCode: String,
      authorizationUrl: String,
      transactionId: Number,
      gatewayResponse: String,
      fees: Number,
    },
    offline: {
      reason: { type: String, maxlength: 300 },
      by: { type: Schema.Types.ObjectId, ref: "User" },
    },
    needsRefund: Boolean,
    flag: String,
    refundedAmount: { type: Number, default: 0, validate: kobo },
    events: { type: [eventSchema], default: [] },
  },
  { timestamps: true }
);

paymentSchema.index({ booking: 1, createdAt: -1 });
paymentSchema.index({ customer: 1, createdAt: -1 });
paymentSchema.index({ status: 1, createdAt: -1 });
paymentSchema.index({ needsRefund: 1 }, { sparse: true });

export const Payment = model<IPayment>("Payment", paymentSchema);