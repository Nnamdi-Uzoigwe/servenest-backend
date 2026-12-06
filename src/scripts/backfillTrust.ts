import { connectDB, disconnectDB } from "@/config/db";
import { TechnicianProfile } from "@/modules/technicians/technicianProfile.model";

// Technicians created before the trust step have no references field. This adds an empty one.
// Safe to run more than once.
async function main() {
  await connectDB();

  const refs = await TechnicianProfile.collection.updateMany(
    { references: { $exists: false } },
    { $set: { references: [] } }
  );
  const reasons = await TechnicianProfile.collection.updateMany(
    { rejectionReasons: { $exists: false } },
    { $set: { rejectionReasons: [] } }
  );

  console.log(
    `Updated ${refs.modifiedCount} profiles with references and ${reasons.modifiedCount} with rejection reasons.`
  );
}

main()
  .catch((err) => {
    console.error("Backfill failed:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await disconnectDB();
  });