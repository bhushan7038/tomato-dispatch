/**
 * Integration test suite covering M1-M7 + concurrency dispatch races (G1)
 * Runs against any running Tomato Dispatch URL (local wrangler dev or deployed).
 *
 * Usage:
 *   BASE_URL=http://127.0.0.1:8787 WEBHOOK_SECRET=whsec_aiopen_r2_test npx tsx scripts/integration-test.ts
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

const BASE_URL = (process.env.BASE_URL ?? "http://127.0.0.1:8787").replace(/\/$/, "");
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";

function signWebhook(body: string, ts = Math.floor(Date.now() / 1000), secret = WEBHOOK_SECRET): string {
  const sig = createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");
  return `t=${ts},v1=${sig}`;
}

async function req<T = any>(
  path: string,
  options: RequestInit & { token?: string; idempotencyKey?: string } = {}
): Promise<{ status: number; data: T; headers: Headers }> {
  const headers = new Headers(options.headers);
  if (!headers.has("Content-Type") && options.body && typeof options.body === "string") {
    headers.set("Content-Type", "application/json");
  }
  if (options.token) headers.set("Authorization", `Bearer ${options.token}`);
  if (options.idempotencyKey) headers.set("Idempotency-Key", options.idempotencyKey);
  const res = await fetch(`${BASE_URL}${path}`, { ...options, headers });
  const text = await res.text();
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {
    // leave text
  }
  return { status: res.status, data, headers: res.headers };
}

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  console.log(`\nRunning Tomato Dispatch integration tests against ${BASE_URL}\n`);

  // 1. Health & OpenAPI Docs
  const health = await req("/health");
  assert.equal(health.status, 200, "Health endpoint must return 200");
  assert.equal(health.data.ok, true);
  const docs = await req("/docs");
  assert.equal(docs.status, 200, "/docs must return 200");
  const openapi = await req("/openapi.json");
  assert.equal(openapi.status, 200, "/openapi.json must return 200");
  assert.equal(openapi.data.openapi, "3.1.0");
  console.log("✓ Health & OpenAPI docs (/docs, /openapi.json)");

  // 2. Eval actors hook (exact contract)
  const near = { lat: 12.9716, lng: 77.5946 };
  const seeded = await req("/api/eval/actors", {
    method: "POST",
    body: JSON.stringify({
      riders: 12,
      restaurants: 2,
      customers: 10,
      near,
      rider_capacity: 2
    })
  });
  assert.equal(seeded.status, 200, "POST /api/eval/actors must return 200");
  assert.equal(seeded.data.riders.length, 12);
  assert.equal(seeded.data.restaurants.length, 2);
  assert.equal(seeded.data.customers.length, 10);
  assert.equal(seeded.data.riders[0].capacity, 2);
  console.log("✓ Eval actors hook seeded 12 riders, 2 restaurants, 10 customers");

  const rest = seeded.data.restaurants[0];
  const cust = seeded.data.customers[0];
  const riderA = seeded.data.riders[0];
  const riderB = seeded.data.riders[1];

  // 3. M1 Auth & RBAC + validation error format
  const noAuth = await req("/api/orders", { method: "POST", body: JSON.stringify({}) });
  assert.equal(noAuth.status, 401);
  assert.ok(noAuth.data.error?.code && noAuth.data.error?.message, "Consistent error envelope");

  const badRole = await req("/api/orders", {
    method: "POST",
    token: riderA.token,
    body: JSON.stringify({ restaurant_id: rest.id, total: 100 })
  });
  assert.equal(badRole.status, 403);
  console.log("✓ M1 Auth, RBAC, and consistent error format");

  // 4. M2 Idempotent order creation
  const idemKey = `idem_${Date.now()}`;
  const orderBody = JSON.stringify({
    restaurant_id: rest.id,
    items: [{ name: "Paneer Tikka", price: 249.5, qty: 2 }],
    pickup: near,
    dropoff: { lat: 12.985, lng: 77.61 }
  });
  const o1 = await req("/api/orders", {
    method: "POST",
    token: cust.token,
    idempotencyKey: idemKey,
    body: orderBody
  });
  assert.equal(o1.status, 201);
  assert.equal(o1.data.status, "PLACED");
  assert.equal(o1.data.total, 499);
  assert.ok(o1.data.id);

  const o1Replay = await req("/api/orders", {
    method: "POST",
    token: cust.token,
    idempotencyKey: idemKey,
    body: orderBody
  });
  assert.equal(o1Replay.status, 200);
  assert.equal(o1Replay.data.id, o1.data.id, "Duplicate Idempotency-Key must return same order");
  assert.equal(o1Replay.headers.get("X-Idempotent-Replay"), "true");

  const o1Conflict = await req("/api/orders", {
    method: "POST",
    token: cust.token,
    idempotencyKey: idemKey,
    body: JSON.stringify({ restaurant_id: rest.id, total: 999 })
  });
  assert.equal(o1Conflict.status, 409, "Reused Idempotency-Key with different body must 409");
  console.log("✓ M2 Idempotent order creation & conflict detection");

  // 5. M6 Cannot accept before payment + forged/replayed webhook rejection
  const earlyAccept = await req(`/api/orders/${o1.data.id}/status`, {
    method: "POST",
    token: rest.token,
    body: JSON.stringify({ status: "ACCEPTED" })
  });
  assert.equal(earlyAccept.status, 409);
  assert.equal(earlyAccept.data.error.code, "PAYMENT_REQUIRED");

  const skipToReady = await req(`/api/orders/${o1.data.id}/status`, {
    method: "POST",
    token: rest.token,
    body: JSON.stringify({ status: "READY" })
  });
  assert.equal(skipToReady.status, 409);
  assert.equal(skipToReady.data.error.code, "INVALID_TRANSITION");

  const whEventId = `evt_${Date.now()}`;
  const whBody = JSON.stringify({
    id: whEventId,
    type: "payment.succeeded",
    data: { order_id: o1.data.id, amount: o1.data.total }
  });

  // Forged signature
  const forged = await req("/api/payments/webhook", {
    method: "POST",
    headers: { "X-Signature": signWebhook(whBody, undefined, "wrong_secret") },
    body: whBody
  });
  assert.equal(forged.status, 401);

  // Stale replay (> 5 min old)
  const staleTs = Math.floor(Date.now() / 1000) - 600;
  const stale = await req("/api/payments/webhook", {
    method: "POST",
    headers: { "X-Signature": signWebhook(whBody, staleTs) },
    body: whBody
  });
  assert.equal(stale.status, 401);

  // Amount mismatch
  const badAmtBody = JSON.stringify({
    id: `evt_bad_${Date.now()}`,
    type: "payment.succeeded",
    data: { order_id: o1.data.id, amount: 1 }
  });
  const badAmt = await req("/api/payments/webhook", {
    method: "POST",
    headers: { "X-Signature": signWebhook(badAmtBody) },
    body: badAmtBody
  });
  assert.equal(badAmt.status, 422);

  // Valid payment webhook
  const goodWh = await req("/api/payments/webhook", {
    method: "POST",
    headers: { "X-Signature": signWebhook(whBody) },
    body: whBody
  });
  assert.equal(goodWh.status, 200);
  assert.equal(goodWh.data.payment_status, "PAID");

  // Idempotent duplicate delivery
  const dupWh = await req("/api/payments/webhook", {
    method: "POST",
    headers: { "X-Signature": signWebhook(whBody) },
    body: whBody
  });
  assert.equal(dupWh.status, 200);
  assert.equal(dupWh.data.duplicate, true);
  console.log("✓ M6 Payment webhook HMAC verification, replay protection & idempotency");

  // 6. M3 + M4 Full order flow with SSE tracking check (M5)
  const accepted = await req(`/api/orders/${o1.data.id}/status`, {
    method: "POST",
    token: rest.token,
    body: JSON.stringify({ status: "ACCEPTED" })
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.data.status, "ACCEPTED");

  // Position riderA directly on top of restaurant
  const ping = await req(`/api/riders/${riderA.id}/location`, {
    method: "POST",
    token: riderA.token,
    body: JSON.stringify({ lat: near.lat, lng: near.lng, speed_kmh: 25 })
  });
  assert.equal(ping.status, 200);

  // Start SSE stream before READY transition
  const sseAbort = new AbortController();
  const sseRes = await fetch(
    `${BASE_URL}/api/orders/${o1.data.id}/track?token=${encodeURIComponent(cust.token)}`,
    { signal: sseAbort.signal }
  );
  assert.equal(sseRes.status, 200);
  assert.ok(sseRes.headers.get("Content-Type")?.includes("text/event-stream"));
  const reader = sseRes.body!.getReader();
  const decoder = new TextDecoder();
  let sseText = "";
  const readChunk = async () => {
    const res = await Promise.race([
      reader.read(),
      sleep(3000).then(() => ({ value: undefined, done: true }))
    ]);
    if (res.value) sseText += decoder.decode(res.value, { stream: true });
  };
  await readChunk(); // snapshot

  // Move to READY (enqueues async dispatch job)
  const ready = await req(`/api/orders/${o1.data.id}/status`, {
    method: "POST",
    token: rest.token,
    body: JSON.stringify({ status: "READY" })
  });
  assert.equal(ready.status, 200);
  assert.equal(ready.data.status, "READY");
  assert.equal(ready.data.dispatch_status, "QUEUED", "Dispatch must be queued asynchronously");

  // Poll offers until async worker emits offer
  let foundOffer: { rider: any; offer: any } | null = null;
  for (let attempt = 0; attempt < 25; attempt++) {
    await sleep(200);
    for (const r of seeded.data.riders) {
      const offRes = await req(`/api/riders/${r.id}/offers`, { token: r.token });
      const match = (offRes.data.offers ?? []).find((o: any) => o.order_id === o1.data.id);
      if (match) {
        foundOffer = { rider: r, offer: match };
        break;
      }
    }
    if (foundOffer) break;
  }
  const found = foundOffer;
  assert.ok(found, "Async dispatch worker must offer order within seconds");

  // Test race: riderB tries to accept riderA's offer -> 403
  const hijack = await req(
    `/api/riders/${found.rider.id === riderA.id ? riderB.id : riderA.id}/offers/${found.offer.offer_id}/accept`,
    {
      method: "POST",
      token: found.rider.id === riderA.id ? riderB.token : riderA.token
    }
  );
  assert.equal(hijack.status, 403);

  // Parallel double-accept race by the same rider -> exactly one 200, rest 409!
  const [acc1, acc2] = await Promise.all([
    req(`/api/riders/${found.rider.id}/offers/${found.offer.offer_id}/accept`, {
      method: "POST",
      token: found.rider.token
    }),
    req(`/api/riders/${found.rider.id}/offers/${found.offer.offer_id}/accept`, {
      method: "POST",
      token: found.rider.token
    })
  ]);
  const statuses = [acc1.status, acc2.status].sort();
  assert.deepEqual(statuses, [200, 409], "Parallel offer accept must yield exactly one 200 and one 409");

  // Rider moves live and updates ETA
  await req(`/api/riders/${found.rider.id}/location`, {
    method: "POST",
    token: found.rider.token,
    body: JSON.stringify({ lat: 12.978, lng: 77.602, speed_kmh: 28, heading: 45 })
  });
  await readChunk();
  await readChunk();
  sseAbort.abort();
  assert.ok(sseText.includes("event: snapshot"), "SSE must emit snapshot event");

  // Pickup -> Illegal cancel rejected -> Deliver
  const picked = await req(`/api/orders/${o1.data.id}/status`, {
    method: "POST",
    token: found.rider.token,
    body: JSON.stringify({ status: "PICKED_UP" })
  });
  assert.equal(picked.status, 200);
  assert.ok(picked.data.eta_seconds > 0);

  const badCancel = await req(`/api/orders/${o1.data.id}/status`, {
    method: "POST",
    token: rest.token,
    body: JSON.stringify({ status: "CANCELLED" })
  });
  assert.equal(badCancel.status, 409, "Cannot cancel after PICKED_UP");

  // M7 AI Support grounded check while PICKED_UP
  const ai = await req("/api/support/ask", {
    method: "POST",
    token: cust.token,
    body: JSON.stringify({
      order_id: o1.data.id,
      question: "Where is my order and why is it late?"
    })
  });
  assert.equal(ai.status, 200);
  assert.equal(ai.data.grounded, true);
  assert.equal(ai.data.order_status, "PICKED_UP");
  assert.ok(ai.data.answer.toUpperCase().includes("PICKED_UP"));
  assert.ok(ai.data.tool_calls.length >= 4);
  assert.ok(ai.data.delay_classification?.reason_code);
  console.log(`✓ M7 AI support grounded (${ai.data.model_used}): ${ai.data.delay_classification.reason_code}`);

  const delivered = await req(`/api/orders/${o1.data.id}/status`, {
    method: "POST",
    token: found.rider.token,
    body: JSON.stringify({ status: "DELIVERED" })
  });
  assert.equal(delivered.status, 200);
  assert.equal(delivered.data.eta_seconds, 0);
  console.log("✓ M3 + M4 + M5 full order lifecycle, SSE tracking, ETA & late-cancel guard");

  // 7. G1 Parallel dispatch race test: 16 orders across 10 remaining riders (capacity 2)
  const batchCount = 16;
  const createdOrderIds: string[] = [];
  await Promise.all(
    Array.from({ length: batchCount }, async (_, i) => {
      const c = seeded.data.customers[i % seeded.data.customers.length];
      const r = seeded.data.restaurants[i % seeded.data.restaurants.length];
      const ord = await req("/api/orders", {
        method: "POST",
        token: c.token,
        idempotencyKey: `race_${Date.now()}_${i}`,
        body: JSON.stringify({
          restaurant_id: r.id,
          items: [{ name: "Biryani", price: 320, qty: 1 }],
          pickup: near,
          dropoff: { lat: near.lat + 0.012 + (i % 4) * 0.002, lng: near.lng + 0.01 }
        })
      });
      assert.equal(ord.status, 201);
      createdOrderIds.push(ord.data.id);
      const body = JSON.stringify({
        id: `evt_race_${Date.now()}_${i}`,
        type: "payment.succeeded",
        data: { order_id: ord.data.id, amount: ord.data.total }
      });
      await req("/api/payments/webhook", {
        method: "POST",
        headers: { "X-Signature": signWebhook(body) },
        body
      });
      await req(`/api/orders/${ord.data.id}/status`, {
        method: "POST",
        token: r.token,
        body: JSON.stringify({ status: "ACCEPTED" })
      });
      await req(`/api/orders/${ord.data.id}/status`, {
        method: "POST",
        token: r.token,
        body: JSON.stringify({ status: "READY" })
      });
    })
  );

  // Riders poll and accept concurrently
  const assignedByOrder = new Map<string, string>();
  const loadByRider = new Map<string, number>();

  for (let round = 0; round < 12; round++) {
    await sleep(300);
    await Promise.all(
      seeded.data.riders.map(async (r: any) => {
        const res = await req(`/api/riders/${r.id}/offers`, { token: r.token });
        for (const off of res.data.offers ?? []) {
          if (!createdOrderIds.includes(off.order_id)) continue;
          const acc = await req(`/api/riders/${r.id}/offers/${off.offer_id}/accept`, {
            method: "POST",
            token: r.token
          });
          if (acc.status === 200) {
            assert.equal(
              assignedByOrder.has(off.order_id),
              false,
              `DOUBLE ASSIGNMENT detected on ${off.order_id}`
            );
            assignedByOrder.set(off.order_id, r.id);
            const nextLoad = (loadByRider.get(r.id) ?? 0) + 1;
            assert.ok(nextLoad <= r.capacity, `CAPACITY EXCEEDED for ${r.id}: ${nextLoad} > ${r.capacity}`);
            loadByRider.set(r.id, nextLoad);
          }
        }
      })
    );
    if (assignedByOrder.size === batchCount) break;
  }

  assert.equal(assignedByOrder.size, batchCount, `Expected all ${batchCount} orders assigned, got ${assignedByOrder.size}`);
  console.log(`✓ G1 Dispatch race test: ${assignedByOrder.size}/${batchCount} assigned, 0 double assignments, 0 capacity violations`);

  console.log("\nALL INTEGRATION TESTS PASSED!\n");
}

main().catch((err) => {
  console.error("\n✗ INTEGRATION TEST FAILED:", err);
  process.exit(1);
});
