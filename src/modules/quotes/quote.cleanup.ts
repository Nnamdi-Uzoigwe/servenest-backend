import type { Types } from "mongoose";
import { Quotation } from "@/modules/quotes/quote.model";

// Called after a booking is cancelled, so a quote cannot be accepted for a booking that is gone.
// It lives in its own file so the booking code can use it without a circular import.
export async function closeQuotesForBooking(bookingId: Types.ObjectId | string) {
  await Quotation.updateMany(
    { booking: bookingId, status: "sent" },
    {
      $set: {
        status: "withdrawn",
        respondedAt: new Date(),
        withdrawnReason: "The booking was cancelled",
      },
    }
  );
}