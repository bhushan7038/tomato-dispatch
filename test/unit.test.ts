import { describe, expect, it } from "vitest";
import {
  computeWebhookSignature,
  signJwt,
  verifyJwt,
  verifyWebhookSignature
} from "../src/lib/crypto";
import { computeBatchDetourKm, estimateEtaSeconds, haversineKm } from "../src/lib/geo";
import { checkTransition } from "../src/lib/state-machine";
import {
  classifyOrderDelay,
  computeSurgeMultiplier,
  scoreDispatchCandidates
} from "../src/modules/dispatch";
import type { OrderRecord, RiderLocationSnapshot } from "../src/types";

describe("Order state machine (M2)", () => {
  it("allows full legal lifecycle when paid", () => {
    expect(checkTransition({ from: "PLACED", to: "ACCEPTED", role: "restaurant", paymentStatus: "PAID" }).allowed).toBe(true);
    expect(checkTransition({ from: "ACCEPTED", to: "READY", role: "restaurant", paymentStatus: "PAID" }).allowed).toBe(true);
    expect(checkTransition({ from: "READY", to: "PICKED_UP", role: "rider", paymentStatus: "PAID" }).allowed).toBe(true);
    expect(checkTransition({ from: "PICKED_UP", to: "DELIVERED", role: "rider", paymentStatus: "PAID" }).allowed).toBe(true);
  });

  it("blocks accepting an unpaid order (M6)", () => {
    const res = checkTransition({
      from: "PLACED",
      to: "ACCEPTED",
      role: "restaurant",
      paymentStatus: "PENDING"
    });
    expect(res.allowed).toBe(false);
    expect(res.code).toBe("PAYMENT_REQUIRED");
  });

  it("rejects skipped or backward transitions", () => {
    expect(checkTransition({ from: "PLACED", to: "READY", role: "restaurant", paymentStatus: "PAID" }).code).toBe("INVALID_TRANSITION");
    expect(checkTransition({ from: "ACCEPTED", to: "DELIVERED", role: "admin", paymentStatus: "PAID" }).code).toBe("INVALID_TRANSITION");
    expect(checkTransition({ from: "PICKED_UP", to: "CANCELLED", role: "admin", paymentStatus: "PAID" }).code).toBe("INVALID_TRANSITION");
    expect(checkTransition({ from: "DELIVERED", to: "CANCELLED", role: "admin", paymentStatus: "PAID" }).code).toBe("INVALID_TRANSITION");
  });

  it("enforces role permissions on transitions", () => {
    expect(checkTransition({ from: "PLACED", to: "ACCEPTED", role: "customer", paymentStatus: "PAID" }).code).toBe("FORBIDDEN");
    expect(checkTransition({ from: "READY", to: "PICKED_UP", role: "restaurant", paymentStatus: "PAID" }).code).toBe("FORBIDDEN");
    expect(checkTransition({ from: "READY", to: "CANCELLED", role: "customer", paymentStatus: "PAID" }).code).toBe("FORBIDDEN");
  });
});

describe("Crypto, JWT & webhook verification (M1 & M6)", () => {
  it("signs and verifies JWTs and rejects tampering/expiration", async () => {
    const token = await signJwt("cust_1", "customer", "super-secret-key", "Alice", 60);
    const valid = await verifyJwt(token, "super-secret-key");
    expect(valid?.sub).toBe("cust_1");
    expect(valid?.role).toBe("customer");

    expect(await verifyJwt(token, "wrong-secret")).toBeNull();
    expect(await verifyJwt(`${token}x`, "super-secret-key")).toBeNull();

    const expired = await signJwt("cust_1", "customer", "super-secret-key", "Alice", -10);
    expect(await verifyJwt(expired, "super-secret-key")).toBeNull();
  });

  it("verifies HMAC-SHA256 webhook signature and rejects forged/replayed payloads", async () => {
    const secret = "whsec_aiopen_r2_test";
    const now = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      id: "evt_1",
      type: "payment.succeeded",
      data: { order_id: "ord_1", amount: 250 }
    });
    const sig = await computeWebhookSignature(secret, now, rawBody);

    expect((await verifyWebhookSignature(sig, rawBody, secret, 300, now)).ok).toBe(true);
    expect((await verifyWebhookSignature(sig, rawBody + " ", secret, 300, now)).reason).toBe("INVALID_SIGNATURE");
    expect((await verifyWebhookSignature(sig, rawBody, "wrong_secret", 300, now)).reason).toBe("INVALID_SIGNATURE");
    expect((await verifyWebhookSignature(undefined, rawBody, secret, 300, now)).reason).toBe("MISSING_HEADER");

    const stale = await computeWebhookSignature(secret, now - 600, rawBody);
    expect((await verifyWebhookSignature(stale, rawBody, secret, 300, now)).reason).toBe("TIMESTAMP_EXPIRED");
  });
});

describe("Geo, ETA, batching & surge dispatch (M3, M4, M5, Bonus)", () => {
  const rest = { lat: 12.9716, lng: 77.5946 };
  const drop = { lat: 12.9866, lng: 77.6146 };

  it("computes sensible ETA across order lifecycle", () => {
    const placed = estimateEtaSeconds({ status: "PLACED", pickup: rest, dropoff: drop, riderLocation: null })!;
    const accepted = estimateEtaSeconds({ status: "ACCEPTED", pickup: rest, dropoff: drop, riderLocation: null })!;
    const ready = estimateEtaSeconds({
      status: "READY",
      pickup: rest,
      dropoff: drop,
      riderLocation: { lat: 12.972, lng: 77.595, speed_kmh: 24 }
    })!;
    const picked = estimateEtaSeconds({
      status: "PICKED_UP",
      pickup: rest,
      dropoff: drop,
      riderLocation: { lat: 12.982, lng: 77.608, speed_kmh: 24 }
    })!;
    const delivered = estimateEtaSeconds({ status: "DELIVERED", pickup: rest, dropoff: drop, riderLocation: null });

    expect(placed).toBeGreaterThan(accepted);
    expect(accepted).toBeGreaterThan(ready);
    expect(ready).toBeGreaterThan(picked);
    expect(delivered).toBe(0);
    expect(haversineKm(rest, drop)).toBeGreaterThan(2);
  });

  it("filters offline (>60s), full-capacity, and excluded riders during dispatch scoring", () => {
    const now = 1_000_000;
    const riders: RiderLocationSnapshot[] = [
      { id: "r_offline", lat: rest.lat, lng: rest.lng, heading: 0, speed_kmh: 22, online: true, last_seen_at: now - 61_000, capacity: 2, active_orders: 0 },
      { id: "r_full", lat: rest.lat, lng: rest.lng, heading: 0, speed_kmh: 22, online: true, last_seen_at: now - 5_000, capacity: 2, active_orders: 2 },
      { id: "r_far", lat: rest.lat + 0.03, lng: rest.lng + 0.03, heading: 0, speed_kmh: 22, online: true, last_seen_at: now - 5_000, capacity: 2, active_orders: 0 },
      { id: "r_near", lat: rest.lat + 0.002, lng: rest.lng + 0.002, heading: 0, speed_kmh: 22, online: true, last_seen_at: now - 5_000, capacity: 2, active_orders: 0 },
      { id: "r_excluded", lat: rest.lat, lng: rest.lng, heading: 0, speed_kmh: 22, online: true, last_seen_at: now - 5_000, capacity: 2, active_orders: 0 }
    ];

    const ranked = scoreDispatchCandidates({
      pickup: rest,
      dropoff: drop,
      candidates: riders,
      pendingOffersByRider: new Map(),
      activeOrdersByRider: new Map(),
      excludedRiderIds: new Set(["r_excluded"]),
      surgeMultiplier: 1.0,
      now,
      offlineMs: 60_000
    });

    expect(ranked.map((r) => r.riderId)).toEqual(["r_near", "r_far"]);
  });

  it("supports batching a 2nd order on a nearby route and computes surge multiplier", () => {
    const now = 1_000_000;
    const detour = computeBatchDetourKm(
      rest,
      rest,
      drop,
      { lat: rest.lat + 0.001, lng: rest.lng + 0.001 },
      { lat: drop.lat + 0.001, lng: drop.lng + 0.001 },
      false
    );
    expect(detour).toBeLessThan(1.0);

    const riders: RiderLocationSnapshot[] = [
      { id: "r_batch", lat: rest.lat + 0.0005, lng: rest.lng, heading: 0, speed_kmh: 22, online: true, last_seen_at: now - 2000, capacity: 2, active_orders: 1 }
    ];
    const ranked = scoreDispatchCandidates({
      pickup: { lat: rest.lat + 0.001, lng: rest.lng + 0.001 },
      dropoff: { lat: drop.lat + 0.001, lng: drop.lng + 0.001 },
      candidates: riders,
      pendingOffersByRider: new Map(),
      activeOrdersByRider: new Map([
        ["r_batch", [{ id: "ord_active", pickup: rest, dropoff: drop, pickedUp: false }]]
      ]),
      excludedRiderIds: new Set(),
      surgeMultiplier: 1.5,
      now,
      offlineMs: 60_000
    });

    expect(ranked[0]?.isBatched).toBe(true);
    expect(ranked[0]?.batchOrderId).toBe("ord_active");

    expect(computeSurgeMultiplier(0, 10)).toBe(1.0);
    expect(computeSurgeMultiplier(8, 10)).toBe(1.25);
    expect(computeSurgeMultiplier(15, 10)).toBe(1.5);
    expect(computeSurgeMultiplier(30, 10)).toBe(2.0);
    expect(computeSurgeMultiplier(5, 0)).toBe(2.0);
  });

  it("classifies delay reasons accurately from order telemetry (M7)", () => {
    const now = 2_000_000;
    const base: OrderRecord = {
      id: "ord_x",
      customer_id: "c1",
      restaurant_id: "r1",
      items_json: "[]",
      total: 300,
      status: "READY",
      payment_status: "PAID",
      payment_id: "pay_1",
      dispatch_status: "OFFERED",
      assigned_rider_id: null,
      batch_order_id: null,
      pickup_lat: rest.lat,
      pickup_lng: rest.lng,
      dropoff_lat: drop.lat,
      dropoff_lng: drop.lng,
      surge_multiplier: 1,
      eta_seconds: 600,
      promised_eta_seconds: 900,
      notes: null,
      created_at: now - 1_200_000,
      paid_at: now - 1_190_000,
      accepted_at: now - 1_150_000,
      ready_at: now - 300_000,
      assigned_at: null,
      picked_up_at: null,
      delivered_at: null,
      cancelled_at: null,
      updated_at: now - 60_000
    };

    const timeout = classifyOrderDelay({
      order: base,
      events: [],
      riderOnline: null,
      riderLastSeenAt: null,
      offerStats: { total: 2, expired: 2, pending: 0 },
      now
    });
    expect(timeout.reason_code).toBe("RIDER_OFFER_TIMEOUT");
    expect(timeout.delayed).toBe(true);

    const noRider = classifyOrderDelay({
      order: { ...base, dispatch_status: "WAITING_RIDER" },
      events: [],
      riderOnline: null,
      riderLastSeenAt: null,
      offerStats: { total: 0, expired: 0, pending: 0 },
      now
    });
    expect(noRider.reason_code).toBe("NO_RIDER_AVAILABLE");
  });
});
