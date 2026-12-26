import { Hono } from "hono";
import { z } from "zod";
import { AppError } from "../lib/errors";
import { answerSupportQuestion } from "../modules/ai-support";
import type { AppVariables, Env } from "../types";
import { getCityDispatch, parseJsonBody, requireAuth } from "./helpers";

const askSchema = z.object({
  order_id: z.string().trim().min(1),
  question: z.string().trim().min(2).max(1000)
});

export const supportRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

supportRoutes.post("/ask", async (c) => {
  const auth = await requireAuth(c);
  const body = await parseJsonBody(c, askSchema);
  const stub = getCityDispatch(c.env);
  const context = await stub.getOrderContextForSupport(body.order_id);
  if (!context) {
    throw new AppError(404, "ORDER_NOT_FOUND", `Order '${body.order_id}' not found`);
  }

  const order = context.order;
  const authorized =
    auth.role === "admin" ||
    (auth.role === "customer" && order.customer_id === auth.sub) ||
    (auth.role === "restaurant" && order.restaurant_id === auth.sub) ||
    (auth.role === "rider" && order.assigned_rider_id === auth.sub);
  if (!authorized) {
    throw new AppError(403, "FORBIDDEN", "You do not have access to this order");
  }

  const response = await answerSupportQuestion(c.env, body.question, context);
  return c.json(response);
});
