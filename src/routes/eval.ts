import { Hono } from "hono";
import { z } from "zod";
import { AppError } from "../lib/errors";
import type { AppVariables, Env } from "../types";
import { getCityDispatch, latLngSchema, parseJsonBody } from "./helpers";

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(200),
  restaurants: z.number().int().min(0).max(50),
  customers: z.number().int().min(0).max(200),
  near: latLngSchema,
  rider_capacity: z.number().int().min(1).max(10).default(2)
});

export const evalRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

/**
 * Exact test hook:
 * POST /api/eval/actors with {"riders": n, "restaurants": n, "customers": n, "near": {"lat", "lng"}, "rider_capacity": 2}
 * returns {"riders": [{"id", "token", "capacity"}], "restaurants": [{"id", "token"}], "customers": [{"id", "token"}]}
 */
evalRoutes.post("/actors", async (c) => {
  if (c.env.ENABLE_EVAL_ACTORS !== "true") {
    throw new AppError(
      404,
      "NOT_FOUND",
      "Eval actor seeding endpoint is disabled on this deployment"
    );
  }
  const body = await parseJsonBody(c, evalActorsSchema);
  const stub = getCityDispatch(c.env);
  const seeded = await stub.seedEvalActors(body);
  return c.json(seeded, 200);
});
