import { Hono } from "hono";
import type { AppVariables, Env } from "../types";
import { getCityDispatch, requireAuth } from "./helpers";

export const opsRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

opsRoutes.get("/surge", async (c) => {
  const stub = getCityDispatch(c.env);
  const metrics = await stub.getOpsMetrics();
  return c.json({
    surge_multiplier: metrics.surge.multiplier,
    unassigned_ready_orders: metrics.surge.unassigned_ready_orders,
    free_rider_slots: metrics.surge.free_rider_slots,
    online_riders: metrics.riders.online,
    timestamp: metrics.timestamp
  });
});

opsRoutes.get("/metrics", async (c) => {
  await requireAuth(c, ["admin"]);
  const stub = getCityDispatch(c.env);
  const metrics = await stub.getOpsMetrics();
  return c.json(metrics);
});

opsRoutes.get("/delays", async (c) => {
  await requireAuth(c, ["admin"]);
  const limitRaw = c.req.query("limit");
  const limit = limitRaw ? Number(limitRaw) : 100;
  const stub = getCityDispatch(c.env);
  const report = await stub.getOpsDelays(Number.isFinite(limit) ? limit : 100);
  return c.json(report);
});
