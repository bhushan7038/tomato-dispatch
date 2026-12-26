import { Hono } from "hono";
import { z } from "zod";
import { verifyWebhookSignature } from "../lib/crypto";
import { AppError } from "../lib/errors";
import type { AppVariables, Env } from "../types";
import { getCityDispatch } from "./helpers";

const webhookSchema = z.object({
  id: z.string().trim().min(1),
  type: z.string().trim().min(1),
  data: z.object({
    order_id: z.string().trim().min(1),
    amount: z.number().finite().nonnegative()
  })
});

export const paymentRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

/**
 * Exact test hook:
 * POST /api/payments/webhook
 * Body: {"id", "type": "payment.succeeded", "data": {"order_id", "amount"}}
 * Header: X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
 */
paymentRoutes.post("/webhook", async (c) => {
  const secret = c.env.PAYMENT_WEBHOOK_SECRET;
  if (!secret) {
    throw new AppError(500, "MISCONFIGURED", "PAYMENT_WEBHOOK_SECRET is not configured");
  }

  const rawBody = await c.req.text();
  const sigHeader = c.req.header("X-Signature") ?? c.req.header("x-signature");
  const toleranceSec = Number(c.env.WEBHOOK_TOLERANCE_SECONDS ?? "300");

  const verification = await verifyWebhookSignature(
    sigHeader,
    rawBody,
    secret,
    toleranceSec
  );

  if (!verification.ok) {
    const messageMap: Record<string, string> = {
      MISSING_HEADER: "Missing X-Signature header",
      MALFORMED_HEADER: "Malformed X-Signature header (expected t=<ts>,v1=<hex>)",
      TIMESTAMP_EXPIRED: `Webhook timestamp outside tolerance window (±${toleranceSec}s)`,
      INVALID_SIGNATURE: "Invalid webhook HMAC-SHA256 signature"
    };
    const code =
      verification.reason === "TIMESTAMP_EXPIRED"
        ? "WEBHOOK_TIMESTAMP_EXPIRED"
        : "INVALID_SIGNATURE";
    throw new AppError(
      401,
      code,
      messageMap[verification.reason ?? "INVALID_SIGNATURE"] ?? "Invalid webhook signature"
    );
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(rawBody);
  } catch {
    throw new AppError(400, "INVALID_JSON", "Webhook body must be valid JSON");
  }
  const event = webhookSchema.parse(parsedRaw);

  const stub = getCityDispatch(c.env);
  const result = await stub.processPaymentWebhook({
    eventId: event.id,
    eventType: event.type,
    orderId: event.data.order_id,
    amount: event.data.amount,
    rawPayload: rawBody
  });

  return c.json(result, 200);
});
