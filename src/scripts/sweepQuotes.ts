import { connectDB, disconnectDB } from "@/config/db";
import { sweepExpiredQuotes } from "@/modules/quotes/quote.service";

async function main() {
  await connectDB();
  const count = await sweepExpiredQuotes(1000);
  console.log(`Expired ${count} quote${count === 1 ? "" : "s"}`);
}

main()
  .catch((err) => {
    console.error("Sweep failed:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await disconnectDB();
  });