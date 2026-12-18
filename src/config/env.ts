import "dotenv/config";
import { z } from "zod";

const schema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().default(5000),
  MONGODB_URI: z.string().min(1, "MONGODB_URI is required"),
  CLIENT_ORIGINS: z.string().default("http://localhost:3000"),

  JWT_ACCESS_SECRET: z.string().min(32, "JWT_ACCESS_SECRET must be at least 32 characters"),
  JWT_ACCESS_EXPIRES: z.string().default("15m"),
  REFRESH_TOKEN_DAYS: z.coerce.number().int().positive().default(30),

  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().default(587),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  EMAIL_FROM: z.string().default("ServeNest <no-reply@servenest.app>"),

  CLOUDINARY_CLOUD_NAME: z.string().optional(),
  CLOUDINARY_API_KEY: z.string().optional(),
  CLOUDINARY_API_SECRET: z.string().optional(),

  // Paystack. Payments run in test mode: a test key starts with sk_test_
  PAYSTACK_SECRET_KEY: z.string().optional(),
  // Created on the Paystack dashboard under Developers, API configuration. Starts with whsec_
  PAYSTACK_WEBHOOK_SECRET: z.string().optional(),
  // A live key is refused unless this is "true"
  PAYSTACK_ALLOW_LIVE: z.enum(["true", "false"]).default("false"),
  // The public address Paystack can reach: your tunnel while developing
  PUBLIC_API_URL: z.string().url().optional(),
  // The share of each payment that ServeNest keeps, as a percentage
  PLATFORM_COMMISSION_PERCENT: z.coerce.number().min(0).max(100).default(15),
  // How long after a job is completed before its earnings can be withdrawn
  EARNINGS_HOLD_HOURS: z.coerce.number().min(0).max(720).default(24),
});

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid environment variables:");
  console.error(parsed.error.flatten().fieldErrors);
  process.exit(1);
}

const paystackKey = parsed.data.PAYSTACK_SECRET_KEY;

if (paystackKey && !/^sk_(test|live)_/.test(paystackKey)) {
  console.error("PAYSTACK_SECRET_KEY is not a Paystack secret key. It should start with sk_test_.");
  process.exit(1);
}

// Payments run in test mode only, so a live key stops the server unless that is switched off on purpose
if (paystackKey?.startsWith("sk_live_") && parsed.data.PAYSTACK_ALLOW_LIVE !== "true") {
  console.error("PAYSTACK_SECRET_KEY is a live key. Payments run in test mode. Use an sk_test_ key.");
  process.exit(1);
}

export const env = {
  ...parsed.data,
  isProd: parsed.data.NODE_ENV === "production",
  clientOrigins: parsed.data.CLIENT_ORIGINS.split(",").map((o) => o.trim()),
};