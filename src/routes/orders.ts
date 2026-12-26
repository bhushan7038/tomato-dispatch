import { Hono } from "hono";
import { z } from "zod";
import { AppError } from "../lib/errors";
import { round2 } from "../lib/geo";
import type { AppVariables, Env, OrderDTO, OrderItem, TrackingEvent } from "../types";
import { getCityDispatch, getOrderRoom, latLngSchema, parseJsonBody, requireAuth } from "./helpers";

const orderItemSchema = z.object({
  name: z.string().trim().min(1).max(160).default("Item"),
  price: z.number().finite().positive().max(1_000_000),
  qty: z.number().int().min(1).max(100).default(1)
});

const createOrderSchema = z
  .object({
    restaurant_id: z.string().trim().min(1),
    items: z.array(orderItemSchema).min(1).max(50).optional(),
    total: z.number().finite().positive().max(10_000_000).optional(),
    pickup: latLngSchema.optional(),
    dropoff: latLngSchema.optional(),
    delivery_location: latLngSchema.optional(),
    notes: z.string().max(500).optional()
  })
  .refine((data) => (data.items && data.items.length > 0) || data.total !== undefined, {
    message: "Either non-empty 'items' array or positive 'total' must be provided"
  });

const statusUpdateSchema = z.object({
  status: z.enum(["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"]),
  reason: z.string().max(300).optional()
});

function canAccessOrder(order: OrderDTO, actorId: string, role: string): boolean {
  if (role === "admin") return true;
  if (role === "customer" && order.customer_id === actorId) return true;
  if (role === "restaurant" && order.restaurant_id === actorId) return true;
  if (role === "rider" && order.assigned_rider_id === actorId) return true;
  return false;
}

export const orderRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

orderRoutes.get("/", async (c) => {
  const auth = await requireAuth(c);
  const status = c.req.query("status");
  const limitRaw = c.req.query("limit");
  const limit = limitRaw ? Number(limitRaw) : 50;
  const stub = getCityDispatch(c.env);
  const orders = await stub.listOrders({
    actorId: auth.sub,
    role: auth.role,
    status: status || undefined,
    limit: Number.isFinite(limit) ? limit : 50
  });
  return c.json({ orders });
});

orderRoutes.post("/", async (c) => {
  const auth = await requireAuth(c, ["customer", "admin"]);
  const body = await parseJsonBody(c, createOrderSchema);
  const idempotencyKey = c.req.header("Idempotency-Key")?.trim() || undefined;

  const items: OrderItem[] = body.items ?? [
    { name: "Order Total", price: round2(body.total ?? 0), qty: 1 }
  ];
  // Compute authoritative total from items when items are provided
  const computedTotal = body.items
    ? round2(body.items.reduce((sum, it) => sum + it.price * it.qty, 0))
    : round2(body.total ?? 0);

  if (computedTotal <= 0) {
    throw new AppError(400, "VALIDATION_ERROR", "Order total must be greater than zero");
  }

  const stub = getCityDispatch(c.env);
  const { order, replayed } = await stub.createOrder({
    customerId: auth.sub,
    restaurantId: body.restaurant_id,
    items,
    total: computedTotal,
    pickup: body.pickup,
    dropoff: body.dropoff ?? body.delivery_location,
    notes: body.notes,
    idempotencyKey
  });

  if (replayed) {
    c.header("X-Idempotent-Replay", "true");
    return c.json(order, 200);
  }
  return c.json(order, 201);
});

orderRoutes.get("/:id", async (c) => {
  const auth = await requireAuth(c);
  const orderId = c.req.param("id");
  const stub = getCityDispatch(c.env);
  const order = await stub.getOrder(orderId);
  if (!order) {
    throw new AppError(404, "ORDER_NOT_FOUND", `Order '${orderId}' not found`);
  }
  if (!canAccessOrder(order, auth.sub, auth.role)) {
    throw new AppError(403, "FORBIDDEN", "You do not have access to this order");
  }
  return c.json(order);
});

orderRoutes.post("/:id/status", async (c) => {
  const auth = await requireAuth(c);
  const orderId = c.req.param("id");
  const body = await parseJsonBody(c, statusUpdateSchema);
  const stub = getCityDispatch(c.env);
  const { order } = await stub.transitionOrderStatus({
    orderId,
    nextStatus: body.status,
    actorId: auth.sub,
    actorRole: auth.role,
    reason: body.reason
  });
  return c.json(order);
});

orderRoutes.get("/:id/track", async (c) => {
  const auth = await requireAuth(c);
  const orderId = c.req.param("id");
  const stub = getCityDispatch(c.env);
  const order = await stub.getOrder(orderId);
  if (!order) {
    throw new AppError(404, "ORDER_NOT_FOUND", `Order '${orderId}' not found`);
  }
  if (!canAccessOrder(order, auth.sub, auth.role)) {
    throw new AppError(403, "FORBIDDEN", "You do not have access to track this order");
  }

  const snapshot: TrackingEvent = {
    type: "snapshot",
    order_id: order.id,
    timestamp: Date.now(),
    data: {
      id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      dispatch_status: order.dispatch_status,
      assigned_rider_id: order.assigned_rider_id,
      rider_id: order.assigned_rider_id,
      rider_location: order.rider_location,
      eta_seconds: order.eta_seconds,
      surge_multiplier: order.surge_multiplier,
      pickup: order.pickup,
      dropoff: order.dropoff
    }
  };

  const room = getOrderRoom(c.env, orderId);
  const roomUrl = new URL(`https://order-room.internal/stream?order_id=${encodeURIComponent(orderId)}&mode=sse`);
  const headers = new Headers();
  headers.set("X-Initial-Snapshot", JSON.stringify(snapshot));
  return room.fetch(new Request(roomUrl.toString(), { headers, signal: c.req.raw.signal }));
});

orderRoutes.get("/:id/ws", async (c) => {
  const upgrade = c.req.header("Upgrade");
  if (!upgrade || upgrade.toLowerCase() !== "websocket") {
    throw new AppError(426, "UPGRADE_REQUIRED", "Expected Upgrade: websocket header");
  }
  const auth = await requireAuth(c);
  const orderId = c.req.param("id");
  const stub = getCityDispatch(c.env);
  const order = await stub.getOrder(orderId);
  if (!order) {
    throw new AppError(404, "ORDER_NOT_FOUND", `Order '${orderId}' not found`);
  }
  if (!canAccessOrder(order, auth.sub, auth.role)) {
    throw new AppError(403, "FORBIDDEN", "You do not have access to track this order");
  }

  const snapshot: TrackingEvent = {
    type: "snapshot",
    order_id: order.id,
    timestamp: Date.now(),
    data: {
      id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      dispatch_status: order.dispatch_status,
      assigned_rider_id: order.assigned_rider_id,
      rider_id: order.assigned_rider_id,
      rider_location: order.rider_location,
      eta_seconds: order.eta_seconds,
      surge_multiplier: order.surge_multiplier,
      pickup: order.pickup,
      dropoff: order.dropoff
    }
  };

  const room = getOrderRoom(c.env, orderId);
  const roomUrl = new URL(`https://order-room.internal/stream?order_id=${encodeURIComponent(orderId)}&mode=ws`);
  const headers = new Headers(c.req.raw.headers);
  headers.set("X-Initial-Snapshot", JSON.stringify(snapshot));
  return room.fetch(new Request(roomUrl.toString(), { headers }));
});
