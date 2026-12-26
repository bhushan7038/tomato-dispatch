import type { MiddlewareHandler } from "hono";
import type { AppVariables, Env } from "../types";
import { formatErrorBody } from "./errors";

interface Bucket {
  tokens: number;
  lastRefill: number;
}

export interface RateLimitRule {
  prefix: string;
  limit: number;
  windowMs: number;
}

/**
 * Per-isolate token-bucket rate limiter (bonus feature).
 * Generous defaults for normal API traffic & simulators while protecting
 * sensitive endpoints (like AI support and auth) from abuse.
 */
const DEFAULT_RULES: readonly RateLimitRule[] = [
  { prefix: "/api/support/", limit: 30, windowMs: 60_000 },
  { prefix: "/api/auth/", limit: 120, windowMs: 60_000 },
  { prefix: "/api/riders/", limit: 12000, windowMs: 60_000 },
  { prefix: "/api/orders", limit: 6000, windowMs: 60_000 },
  { prefix: "/api/", limit: 12000, windowMs: 60_000 }
];

const buckets = new Map<string, Bucket>();
let lastCleanup = 0;

function pickRule(path: string): RateLimitRule {
  for (const rule of DEFAULT_RULES) {
    if (path.startsWith(rule.prefix)) return rule;
  }
  return DEFAULT_RULES[DEFAULT_RULES.length - 1];
}

function cleanupStale(now: number): void {
  if (now - lastCleanup < 60_000) return;
  lastCleanup = now;
  if (buckets.size < 2000) return;
  for (const [key, bucket] of buckets) {
    if (now - bucket.lastRefill > 120_000) {
      buckets.delete(key);
    }
  }
}

export function rateLimitMiddleware(): MiddlewareHandler<{
  Bindings: Env;
  Variables: AppVariables;
}> {
  return async (c, next) => {
    const path = c.req.path;
    if (
      !path.startsWith("/api/") ||
      path === "/api/payments/webhook" ||
      path === "/api/eval/actors" ||
      path.endsWith("/track") ||
      path.endsWith("/ws")
    ) {
      return next();
    }

    const now = Date.now();
    cleanupStale(now);

    const rule = pickRule(path);
    const ip =
      c.req.header("CF-Connecting-IP") ??
      c.req.header("X-Forwarded-For")?.split(",")[0]?.trim() ??
      "local";
    // Scope rider endpoints per rider ID so multiple riders behind one NAT/eval IP
    // never starve each other's token bucket.
    const riderMatch = path.match(/^\/api\/riders\/([^/]+)/);
    const scope = riderMatch && riderMatch[1] !== "nearby" ? `rider:${riderMatch[1]}` : ip;
    const key = `${rule.prefix}:${scope}`;

    const refillRatePerMs = rule.limit / rule.windowMs;
    const existing = buckets.get(key);
    const bucket: Bucket = existing ?? { tokens: rule.limit, lastRefill: now };

    const elapsed = Math.max(0, now - bucket.lastRefill);
    bucket.tokens = Math.min(rule.limit, bucket.tokens + elapsed * refillRatePerMs);
    bucket.lastRefill = now;

    if (bucket.tokens < 1) {
      buckets.set(key, bucket);
      const retryAfterSec = Math.ceil((1 - bucket.tokens) / (refillRatePerMs * 1000));
      c.header("X-RateLimit-Limit", String(rule.limit));
      c.header("X-RateLimit-Remaining", "0");
      c.header("X-RateLimit-Reset", String(Math.floor(now / 1000) + retryAfterSec));
      c.header("Retry-After", String(retryAfterSec));
      return c.json(
        formatErrorBody(
          "RATE_LIMITED",
          `Rate limit exceeded (${rule.limit} requests per ${rule.windowMs / 1000}s). Retry in ${retryAfterSec}s.`,
          c.get("requestId")
        ),
        429
      );
    }

    bucket.tokens -= 1;
    buckets.set(key, bucket);

    c.header("X-RateLimit-Limit", String(rule.limit));
    c.header("X-RateLimit-Remaining", String(Math.floor(bucket.tokens)));
    c.header(
      "X-RateLimit-Reset",
      String(Math.floor((now + rule.windowMs) / 1000))
    );

    return next();
  };
}
