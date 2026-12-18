import { Schema, model, type Types } from "mongoose";
import { LEDGER_TYPES, type LedgerType } from "@/constants/earnings";

// One line of a technician's money. Lines are added and never edited, so the balance can always be explained.
export interface ILedgerEntry {
  _id: Types.ObjectId;
  type: LedgerType;
  technician: Types.ObjectId;
  // Whole kobo. Positive adds to the balance, negative takes away.
  amount: number;
  booking?: Types.ObjectId;
  bookingReference?: string;
  payment?: Types.ObjectId;
  payout?: Types.ObjectId;
  // For an earning: what the customer paid (after refunds) and the commission rate it was paid at
  gross?: number;
  commissionPercent?: number;
  // When the money can be withdrawn. Earnings wait out the hold.
  availableAt: Date;
  description: string;
  // Written when a refund recalculates this earning, so two refunds at once take turns
  syncedAt?: Date;
  createdAt: Date;
}

const ledgerSchema = new Schema<ILedgerEntry>(
  {
    type: { type: String, enum: LEDGER_TYPES, required: true },
    technician: { type: Schema.Types.ObjectId, ref: "TechnicianProfile", required: true },
    amount: {
      type: Number,
      required: true,
      validate: { validator: Number.isInteger, message: "Whole kobo only" },
    },
    booking: { type: Schema.Types.ObjectId, ref: "Booking" },
    bookingReference: String,
    payment: { type: Schema.Types.ObjectId, ref: "Payment" },
    payout: { type: Schema.Types.ObjectId, ref: "Payout" },
    gross: Number,
    commissionPercent: Number,
    availableAt: { type: Date, required: true },
    description: { type: String, required: true, maxlength: 200 },
    syncedAt: Date,
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

ledgerSchema.index({ technician: 1, createdAt: -1 });
ledgerSchema.index({ technician: 1, availableAt: 1 });
// A job earns once
ledgerSchema.index({ booking: 1 }, { unique: true, partialFilterExpression: { type: "earning" } });
// A payout is reserved once, and given back at most once
ledgerSchema.index({ payout: 1, type: 1 }, { unique: true, partialFilterExpression: { payout: { $exists: true } } });

export const LedgerEntry = model<ILedgerEntry>("LedgerEntry", ledgerSchema);