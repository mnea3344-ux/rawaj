import Fastify from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import { config } from "./config.js";
import { checkDatabase, pool } from "./db.js";

const app = Fastify({
  logger: { level: config.LOG_LEVEL },
  trustProxy: config.NODE_ENV === "production",
  bodyLimit: 1_048_576
});

await app.register(helmet);
await app.register(cors, {
  origin: config.CORS_ORIGIN.split(",").map((value) => value.trim().replace(/\/+$/, "")).filter(Boolean),
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]
});
await app.register(rateLimit, {
  max: 100,
  timeWindow: "1 minute"
});

app.get("/health/live", async () => ({
  status: "ok",
  service: "rawaj-api"
}));

app.get("/health/ready", async (_request, reply) => {
  try {
    const database = await checkDatabase();
    if (!database) {
      return reply.code(503).send({ status: "not_ready", checks: { database: "not_configured" } });
    }
    return { status: "ready", checks: { database: "ok" } };
  } catch {
    return reply.code(503).send({ status: "not_ready", checks: { database: "error" } });
  }
});

app.setErrorHandler((error, _request, reply) => {
  const statusCandidate =
    typeof error === "object" && error !== null && "statusCode" in error
      ? (error as { statusCode?: unknown }).statusCode
      : undefined;
  const statusCode =
    typeof statusCandidate === "number" && statusCandidate >= 400 && statusCandidate <= 599
      ? statusCandidate
      : 500;
  const message = error instanceof Error ? error.message : "Request failed";

  app.log.error({ err: error instanceof Error ? error : String(error) }, "Request failed");
  return reply.code(statusCode).send({
    error: statusCode >= 500 ? "internal_server_error" : "request_error",
    message: statusCode >= 500 ? "حدث خطأ غير متوقع." : message
  });
});

app.addHook("onClose", async () => {
  await pool?.end();
});

try {
  await app.listen({ host: config.HOST, port: config.PORT });
} catch (error) {
  app.log.error(error instanceof Error ? error : String(error));
  process.exit(1);
}
