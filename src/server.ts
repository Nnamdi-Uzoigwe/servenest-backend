import http from "http";
import app from "@/app";
import { env } from "@/config/env";
import { connectDB, disconnectDB } from "@/config/db";
import { sweepExpiredQuotes } from "@/modules/quotes/quote.service";

const SWEEP_EVERY_MS = 15 * 60 * 1000;

async function sweep() {
  try {
    const count = await sweepExpiredQuotes();
    if (count > 0) console.log(`Expired ${count} quote${count === 1 ? "" : "s"}`);
  } catch (err) {
    console.error("Quote sweep failed:", err);
  }
}

async function main() {
  await connectDB();

  // Socket.IO will attach to this http server in Phase 4
  const server = http.createServer(app);

  server.listen(env.PORT, () => {
    console.log(`API running on http://localhost:${env.PORT}/api/v1`);
  });

  void sweep();
  const timer = setInterval(sweep, SWEEP_EVERY_MS);
  timer.unref();

  const shutdown = async (signal: string) => {
    console.log(`${signal} received, shutting down`);
    clearInterval(timer);
    server.close(async () => {
      await disconnectDB();
      process.exit(0);
    });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});