import "dotenv/config";
import { z } from "zod";

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOST: z.string().default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z.string().url().optional(),
  CORS_ORIGIN: z.string().default("http://localhost:5173"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info")
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  throw new Error(`Invalid environment configuration: ${parsed.error.message}`);
}

if (parsed.data.NODE_ENV === "production") {
  if (!parsed.data.DATABASE_URL) {
    throw new Error("DATABASE_URL is required in production.");
  }
  const origins = parsed.data.CORS_ORIGIN.split(",").map((value) => value.trim());
  if (origins.length === 0 || origins.some((origin) => !origin.startsWith("https://"))) {
    throw new Error("Production CORS_ORIGIN must contain only explicit HTTPS origins.");
  }
}

export const config = parsed.data;
