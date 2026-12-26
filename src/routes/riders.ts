import { Hono } from "hono";
import { z } from "zod";
import { AppError } from "../lib/errors";
import type { AppVariables, Env } from "../types";
import { getCityDispatch, parseJsonBody, requireAuth } from "./helpers";

const locationPingSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  heading: z.number().finite().min(0).max(360).nullable().optional(),
  speed_kmh: z.number().finite().min(0).max(160).nullable().optional(),
  online: z.boolean().optional()
});

export const riderRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

riderRoutes.get("/nearby", async (c) => {
  await requireAuth(c, ["admin", "restaurant", "customer", "rider"]);
  const lat = Number(c.req.query("lat"));
  const lng = Number(c.req.query("lng"));
  const radiusKm = Number(c.req.query("radius_km") ?? "5");

  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    throw new AppError(400, "VALIDATION_ERROR", "Valid numeric 'lat' and 'lng' query params are required");
  }
  const safeRadius = Number.isFinite(radiusKm) && radiusKm > 0 ? Math.min(100, radiusKm) : 5;
  const stub = getCityDispatch(c.env);
  const riders = await stub.findNearbyRiders({ lat, lng }, safeRadius);
  return c.json({ riders, radius_km: safeRadius });
});

riderRoutes.get("/:id", async (c) => {
  const auth = await requireAuth(c);
  const riderId = c.req.param("id");
  if (auth.role !== "admin" && auth.sub !== riderId) {
    throw new AppError(403, "FORBIDDEN", "Cannot view another rider's private profile");
  }
  const stub = getCityDispatch(c.env);
  const rider = await stub.getRider(riderId);
  if (!rider) {
    throw new AppError(404, "RIDER_NOT_FOUND", `Rider '${riderId}' not found`);
  }
  return c.json(rider);
});

riderRoutes.post("/:id/location", async (c) => {
  const auth = await requireAuth(c, ["rider", "admin"]);
  const riderId = c.req.param("id");
  if (auth.role === "rider" && auth.sub !== riderId) {
    throw new AppError(403, "FORBIDDEN", "Cannot update another rider's location");
  }
  const body = await parseJsonBody(c, locationPingSchema);
  const stub = getCityDispatch(c.env);
  const result = await stub.ingestRiderLocation({
    riderId,
    lat: body.lat,
    lng: body.lng,
    heading: body.heading,
    speed_kmh: body.speed_kmh,
    online: body.online
  });
  return c.json(result);
});

/**
 * Exact test hook:
 * GET /api/riders/:id/offers returns {"offers": [{"offer_id", "order_id", ...}]}
 */
riderRoutes.get("/:id/offers", async (c) => {
  const auth = await requireAuth(c, ["rider", "admin"]);
  const riderId = c.req.param("id");
  if (auth.role === "rider" && auth.sub !== riderId) {
    throw new AppError(403, "FORBIDDEN", "Cannot read another rider's offers");
  }
  const stub = getCityDispatch(c.env);
  const offers = await stub.getRiderOffers(riderId);
  return c.json({ offers });
});

riderRoutes.post("/:id/offers/:offerId/accept", async (c) => {
  const auth = await requireAuth(c, ["rider", "admin"]);
  const riderId = c.req.param("id");
  const offerId = c.req.param("offerId");
  if (auth.role === "rider" && auth.sub !== riderId) {
    throw new AppError(403, "FORBIDDEN", "Cannot accept another rider's offer");
  }
  const stub = getCityDispatch(c.env);
  const result = await stub.acceptOffer({
    riderId,
    offerId,
    actorId: auth.sub,
    actorRole: auth.role
  });
  return c.json(result);
});
