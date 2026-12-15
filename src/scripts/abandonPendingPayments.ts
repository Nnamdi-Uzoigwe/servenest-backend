import { connectDB, disconnectDB } from "@/config/db";
import { Payment } from "@/modules/payments/payment.model";

// Run this after switching to a different Paystack key. Unfinished checkouts belong to the old business,
// so they are set aside and the next tap on Pay starts a fresh one.
async function main() {
  await connectDB();

  const result = await Payment.updateMany(
    { method: "paystack", status: "pending" },
    {
      $set: { status: "abandoned" },
      $push: { events: { type: "set_aside_key_changed", at: new Date() } },
    }
  );

  console.log(`Set aside ${result.modifiedCount} unfinished payments.`);
}

main()
  .catch((err) => {
    console.error("Failed:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await disconnectDB();
  });