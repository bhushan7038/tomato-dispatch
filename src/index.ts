import { Hono } from "hono";
import { cors } from "hono/cors";
import { errorResponse, formatErrorBody } from "./lib/errors";
import { buildOpenApiSpec, renderDocsHtml } from "./lib/openapi";
import { rateLimitMiddleware } from "./lib/rate-limit";
import { renderDashboardHtml } from "./modules/dashboard";
import { authRoutes } from "./routes/auth";
import { evalRoutes } from "./routes/eval";
import { opsRoutes } from "./routes/ops";
import { orderRoutes } from "./routes/orders";
import { paymentRoutes } from "./routes/payments";
import { riderRoutes } from "./routes/riders";
import { supportRoutes } from "./routes/support";
import type { AppVariables, DispatchQueueMessage, Env } from "./types";

// Export Durable Object classes required by Cloudflare Workers runtime
export { CityDispatchDO } from "./durable-objects/city-dispatch";
export { OrderRoomDO } from "./durable-objects/order-room";

const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();

app.use("*", async (c, next) => {
  const requestId = c.req.header("X-Request-Id") ?? crypto.randomUUID();
  c.set("requestId", requestId);
  c.set("auth", null);
  c.header("X-Request-Id", requestId);
  const started = Date.now();
  await next();
  if (c.req.path !== "/health") {
    console.log(
      JSON.stringify({
        level: "info",
        request_id: requestId,
        method: c.req.method,
        path: c.req.path,
        status: c.res.status,
        duration_ms: Date.now() - started
      })
    );
  }
});

app.use(
  "*",
  cors({
    origin: "*",
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization", "Idempotency-Key", "X-Signature", "X-Request-Id"],
    exposeHeaders: [
      "X-Request-Id",
      "X-Idempotent-Replay",
      "X-RateLimit-Limit",
      "X-RateLimit-Remaining",
      "X-RateLimit-Reset"
    ]
  })
);

app.use("*", rateLimitMiddleware());

app.onError((err, c) => errorResponse(c, err, c.get("requestId")));

app.notFound((c) =>
  c.json(
    formatErrorBody(
      "NOT_FOUND",
      `Route ${c.req.method} ${c.req.path} not found`,
      c.get("requestId")
    ),
    404
  )
);

// System & Docs
app.get("/", (c) => c.html(renderDashboardHtml()));
app.get("/health", (c) =>
  c.json({
    ok: true,
    service: "tomato-dispatch",
    environment: c.env.ENVIRONMENT ?? "production",
    eval_actors_enabled: c.env.ENABLE_EVAL_ACTORS === "true",
    timestamp: Date.now()
  })
);
app.get("/openapi.json", (c) => {
  const url = new URL(c.req.url);
  return c.json(buildOpenApiSpec(`${url.protocol}//${url.host}`));
});
app.get("/docs", (c) => c.html(renderDocsHtml()));

// API Routers
app.route("/api/auth", authRoutes);
app.route("/api/eval", evalRoutes);
app.route("/api/orders", orderRoutes);
app.route("/api/riders", riderRoutes);
app.route("/api/payments", paymentRoutes);
app.route("/api/support", supportRoutes);
app.route("/api/ops", opsRoutes);

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> {
    return app.fetch(request, env, ctx);
  },

  /**
   * Optional Cloudflare Queue consumer for async dispatch jobs.
   * When DISPATCH_QUEUE is bound, READY transitions publish directly here;
   * otherwise CityDispatchDO processes its transactional outbox via DO alarms.
   */
  async queue(batch: MessageBatch<DispatchQueueMessage>, env: Env): Promise<void> {
    for (const msg of batch.messages) {
      const payload = msg.body;
      try {
        const stub = env.CITY_DISPATCH.get(
          env.CITY_DISPATCH.idFromName(payload.city_id || env.DEFAULT_CITY_ID || "default")
        );
        await stub.processDispatchJob(payload.order_id, payload.attempt, payload.reason);
        msg.ack();
      } catch (err) {
        console.error(
          JSON.stringify({
            level: "error",
            msg: "dispatch_queue_job_failed",
            order_id: payload.order_id,
            error: err instanceof Error ? err.message : String(err)
          })
        );
        msg.retry();
      }
    }
  }
} satisfies ExportedHandler<Env, DispatchQueueMessage>;
