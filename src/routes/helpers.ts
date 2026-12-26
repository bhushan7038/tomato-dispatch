import type { Context } from "hono";
import { z } from "zod";
import { verifyJwt } from "../lib/crypto";
import { AppError } from "../lib/errors";
import type { AppVariables, Env, JwtPayload, Role } from "../types";

export type AppContext = Context<{ Bindings: Env; Variables: AppVariables }>;

export function getCityDispatch(env: Env) {
  const cityId = env.DEFAULT_CITY_ID ?? "default";
  return env.CITY_DISPATCH.get(env.CITY_DISPATCH.idFromName(cityId));
}

export function getOrderRoom(env: Env, orderId: string) {
  return env.ORDER_ROOM.get(env.ORDER_ROOM.idFromName(orderId));
}

export async function requireAuth(
  c: AppContext,
  allowedRoles?: readonly Role[]
): Promise<JwtPayload> {
  let token: string | undefined;
  const authHeader = c.req.header("Authorization");
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    token = authHeader.slice(7).trim();
  } else {
    // Allow ?token= for SSE EventSource and WebSocket clients
    const queryToken = c.req.query("token");
    if (queryToken) token = queryToken.trim();
  }

  if (!token) {
    throw new AppError(401, "UNAUTHORIZED", "Missing Bearer JWT token");
  }

  const payload = await verifyJwt(token, c.env.JWT_SECRET);
  if (!payload) {
    throw new AppError(401, "INVALID_TOKEN", "Invalid or expired JWT token");
  }

  if (allowedRoles && !allowedRoles.includes(payload.role)) {
    throw new AppError(
      403,
      "FORBIDDEN",
      `Role '${payload.role}' is not authorized for this endpoint`
    );
  }

  c.set("auth", payload);
  return payload;
}

export async function parseJsonBody<T extends z.ZodTypeAny>(
  c: AppContext,
  schema: T
): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new AppError(400, "INVALID_JSON", "Request body must be valid JSON");
  }
  return schema.parse(raw);
}

export const latLngSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180)
});
