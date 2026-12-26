import { Hono } from "hono";
import { z } from "zod";
import { AppError } from "../lib/errors";
import type { AppVariables, Env } from "../types";
import { getCityDispatch, latLngSchema, parseJsonBody, requireAuth } from "./helpers";

const registerSchema = z.object({
  role: z.enum(["customer", "restaurant", "rider", "admin"]),
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().email().max(200),
  password: z.string().min(6).max(128),
  lat: z.number().finite().min(-90).max(90).optional(),
  lng: z.number().finite().min(-180).max(180).optional(),
  near: latLngSchema.optional(),
  capacity: z.number().int().min(1).max(10).optional()
});

const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1)
});

export const authRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

authRoutes.post("/register", async (c) => {
  const body = await parseJsonBody(c, registerSchema);
  const stub = getCityDispatch(c.env);
  const res = await stub.registerActor({
    role: body.role,
    name: body.name,
    email: body.email,
    password: body.password,
    lat: body.lat ?? body.near?.lat,
    lng: body.lng ?? body.near?.lng,
    capacity: body.capacity
  });
  return c.json(
    {
      token: res.token,
      user: res.actor
    },
    201
  );
});

authRoutes.post("/login", async (c) => {
  const body = await parseJsonBody(c, loginSchema);
  const stub = getCityDispatch(c.env);
  const res = await stub.loginActor(body.email, body.password);
  return c.json({
    token: res.token,
    user: res.actor
  });
});

authRoutes.get("/me", async (c) => {
  const auth = await requireAuth(c);
  const stub = getCityDispatch(c.env);
  const actor = await stub.getActor(auth.sub);
  if (!actor) {
    throw new AppError(404, "USER_NOT_FOUND", "Authenticated actor not found");
  }
  return c.json({ user: actor });
});
