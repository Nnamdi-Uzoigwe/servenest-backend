import { Schema, model, type Types } from "mongoose";
import { QUOTE_STATUSES, type QuoteStatus } from "@/constants/quote";
import { ROLES, type Role } from "@/constants/enums";

export interface IQuoteItem {
  label: string;
  quantity: number;
  // Whole kobo
  unitPrice: number;
  // quantity times unitPrice, in whole kobo
  amount: number;
}

export interface IQuotation {
  _id: Types.ObjectId;
  booking: Types.ObjectId;
  customer: Types.ObjectId;
  bookingReference: string;
  // 1 for the first quote on a booking, 2 for a revised one, and so on
  version: number;
  items: IQuoteItem[];
  subtotal: number;
  discount: number;
  total: number;
  notes: string;
  // YYYY-MM-DD in Nigerian time. The quote is valid through the end of this day.
  validUntil: string;
  status: QuoteStatus;
  createdBy: Types.ObjectId;
  createdByRole: Role;
  respondedAt?: Date;
  declineReason?: string;
  // Internal, never shown to the customer
  withdrawnReason?: string;
  withdrawnBy?: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const kobo = {
  validator: (v: number) => Number.isInteger(v) && v >= 0,
  message: "{PATH} must be a whole number of kobo",
};

const itemSchema = new Schema<IQuoteItem>(
  {
    label: { type: String, required: true, trim: true, maxlength: 80 },
    quantity: { type: Number, required: true, min: 1, max: 999, validate: kobo },
    unitPrice: { type: Number, required: true, validate: kobo },
    amount: { type: Number, required: true, validate: kobo },
  },
  { _id: false }
);

const quotationSchema = new Schema<IQuotation>(
  {
    booking: { type: Schema.Types.ObjectId, ref: "Booking", required: true },
    customer: { type: Schema.Types.ObjectId, ref: "User", required: true },
    bookingReference: { type: String, required: true },
    version: { type: Number, required: true, min: 1 },
    items: { type: [itemSchema], validate: (v: unknown[]) => v.length > 0 },
    subtotal: { type: Number, required: true, validate: kobo },
    discount: { type: Number, default: 0, validate: kobo },
    total: { type: Number, required: true, validate: kobo },
    notes: { type: String, default: "", trim: true, maxlength: 500 },
    validUntil: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
    status: { type: String, enum: QUOTE_STATUSES, default: "sent" },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    createdByRole: { type: String, enum: ROLES, required: true },
    respondedAt: Date,
    declineReason: { type: String, maxlength: 300 },
    withdrawnReason: { type: String, maxlength: 500 },
    withdrawnBy: { type: Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true }
);

quotationSchema.index({ booking: 1, version: 1 }, { unique: true });
// A booking can only ever have one open quote, enforced by the database itself
quotationSchema.index({ booking: 1 }, { unique: true, partialFilterExpression: { status: "sent" } });
// Finds quotes that ran out
quotationSchema.index({ status: 1, validUntil: 1 });
quotationSchema.index({ customer: 1, createdAt: -1 });

export const Quotation = model<IQuotation>("Quotation", quotationSchema);