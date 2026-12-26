/**
 * G2 Simulator: Creates N orders (default 200) and M moving riders (default 100)
 * sending GPS pings every 5s, accepting dispatch offers, picking up, and delivering.
 * Validates zero double-assignments and zero rider capacity violations.
 *
 * Usage:
 *   BASE_URL=http://127.0.0.1:8787 npx tsx scripts/simulate.ts --orders 200 --riders 100
 */
import { createHmac } from "node:crypto";

const args = process.argv.slice(2);
function getArg(name: string, fallback: string): string {
  const idx = args.indexOf(`--${name}`);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
}

const BASE_URL = (process.env.BASE_URL ?? getArg("url", "http://127.0.0.1:8787")).replace(/\/$/, "");
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";
const NUM_ORDERS = Number(getArg("orders", "200"));
const NUM_RIDERS = Number(getArg("riders", "100"));
const NUM_RESTAURANTS = Number(getArg("restaurants", "10"));
const RIDER_CAPACITY = Number(getArg("capacity", "2"));

const CITY_CENTER = { lat: 12.9716, lng: 77.5946 };

function signWebhook(body: string): string {
  const ts = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${body}`).digest("hex");
  return `t=${ts},v1=${sig}`;
}

async function api<T = any>(path: string, init: RequestInit & { token?: string; idem?: string } = {}): Promise<{ status: number; data: T }> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  if (init.token) headers.set("Authorization", `Bearer ${init.token}`);
  if (init.idem) headers.set("Idempotency-Key", init.idem);
  const res = await fetch(`${BASE_URL}${path}`, { ...init, headers });
  const data = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, data };
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const start = Date.now();
  console.log(`\n🍅 Tomato Dispatch Simulator`);
  console.log(`   Target: ${BASE_URL}`);
  console.log(`   Orders: ${NUM_ORDERS} | Riders: ${NUM_RIDERS} | Restaurants: ${NUM_RESTAURANTS} | Capacity: ${RIDER_CAPACITY}\n`);

  const seed = await api<any>("/api/eval/actors", {
    method: "POST",
    body: JSON.stringify({
      riders: NUM_RIDERS,
      restaurants: NUM_RESTAURANTS,
      customers: Math.min(NUM_ORDERS, 100),
      near: CITY_CENTER,
      rider_capacity: RIDER_CAPACITY
    })
  });
  if (seed.status !== 200) throw new Error(`Seed failed: ${seed.status} ${JSON.stringify(seed.data)}`);

  const riders: Array<{ id: string; token: string; capacity: number; lat: number; lng: number; active: Set<string> }> =
    seed.data.riders.map((r: any, i: number) => ({
      ...r,
      lat: CITY_CENTER.lat + Math.sin(i) * 0.015,
      lng: CITY_CENTER.lng + Math.cos(i) * 0.015,
      active: new Set<string>()
    }));
  const restaurants = seed.data.restaurants;
  const customers = seed.data.customers;

  const riderAssignments = new Map<string, string>(); // order_id -> rider_id
  let doubleAssignments = 0;
  let capacityViolations = 0;
  let deliveredCount = 0;
  let batchedCount = 0;
  let createdCount = 0;

  // Periodic rider GPS pings every 5s
  let stopPinging = false;
  const pingLoop = (async () => {
    while (!stopPinging) {
      await Promise.all(
        riders.map(async (r) => {
          r.lat += (Math.random() - 0.5) * 0.002;
          r.lng += (Math.random() - 0.5) * 0.002;
          await api(`/api/riders/${r.id}/location`, {
            method: "POST",
            token: r.token,
            body: JSON.stringify({
              lat: r.lat,
              lng: r.lng,
              speed_kmh: 18 + Math.random() * 14,
              heading: Math.floor(Math.random() * 360)
            })
          });
        })
      );
      await sleep(5000);
    }
  })();

  // Create & advance orders in waves of 25
  const waveSize = 25;
  for (let offset = 0; offset < NUM_ORDERS; offset += waveSize) {
    const batch = Array.from({ length: Math.min(waveSize, NUM_ORDERS - offset) }, (_, k) => offset + k);
    await Promise.all(
      batch.map(async (i) => {
        const cust = customers[i % customers.length];
        const rest = restaurants[i % restaurants.length];
        const created = await api<any>("/api/orders", {
          method: "POST",
          token: cust.token,
          idem: `sim_${start}_${i}`,
          body: JSON.stringify({
            restaurant_id: rest.id,
            items: [{ name: "Masala Dosa", price: 180, qty: 1 }],
            pickup: CITY_CENTER,
            dropoff: {
              lat: CITY_CENTER.lat + (Math.random() - 0.5) * 0.03,
              lng: CITY_CENTER.lng + (Math.random() - 0.5) * 0.03
            }
          })
        });
        if (created.status !== 201) return;
        createdCount++;
        const orderId = created.data.id;

        const whBody = JSON.stringify({
          id: `sim_pay_${start}_${i}`,
          type: "payment.succeeded",
          data: { order_id: orderId, amount: created.data.total }
        });
        await api("/api/payments/webhook", {
          method: "POST",
          headers: { "X-Signature": signWebhook(whBody) },
          body: whBody
        });
        await api(`/api/orders/${orderId}/status`, {
          method: "POST",
          token: rest.token,
          body: JSON.stringify({ status: "ACCEPTED" })
        });
        await api(`/api/orders/${orderId}/status`, {
          method: "POST",
          token: rest.token,
          body: JSON.stringify({ status: "READY" })
        });
      })
    );

    // Let riders accept & progress deliveries between waves
    await drainOffers();
    console.log(
      `   Progress: created=${createdCount}/${NUM_ORDERS}, assigned=${riderAssignments.size}, delivered=${deliveredCount}, batched=${batchedCount}`
    );
  }

  async function drainOffers() {
    for (let tick = 0; tick < 6; tick++) {
      await sleep(300);
      await Promise.all(
        riders.map(async (r) => {
          const offersRes = await api<any>(`/api/riders/${r.id}/offers`, { token: r.token });
          for (const off of offersRes.data.offers ?? []) {
            const acc = await api<any>(`/api/riders/${r.id}/offers/${off.offer_id}/accept`, {
              method: "POST",
              token: r.token
            });
            if (acc.status === 200) {
              if (riderAssignments.has(off.order_id)) doubleAssignments++;
              riderAssignments.set(off.order_id, r.id);
              r.active.add(off.order_id);
              if (r.active.size > r.capacity) capacityViolations++;
              if (off.is_batched) batchedCount++;

              for (const status of ["PICKED_UP", "DELIVERED"]) {
                const result = await api(`/api/orders/${off.order_id}/status`, {
                  method: "POST",
                  token: r.token,
                  body: JSON.stringify({ status })
                });
                if (result.status < 200 || result.status >= 300) {
                  throw new Error(`Order ${off.order_id} failed ${status} (HTTP ${result.status})`);
                }
              }
              r.active.delete(off.order_id);
              deliveredCount++;
            }
          }
        })
      );
      if (deliveredCount >= createdCount && createdCount === NUM_ORDERS) break;
    }
  }

  for (let extra = 0; extra < 10 && deliveredCount < createdCount; extra++) {
    await drainOffers();
  }

  stopPinging = true;
  await pingLoop;

  const durationSec = ((Date.now() - start) / 1000).toFixed(1);
  console.log(`\n=== Simulation Complete (${durationSec}s) ===`);
  console.log(`Orders created:       ${createdCount}/${NUM_ORDERS}`);
  console.log(`Orders assigned:      ${riderAssignments.size}`);
  console.log(`Orders delivered:     ${deliveredCount}`);
  console.log(`Batched offers:       ${batchedCount}`);
  console.log(`Double assignments:   ${doubleAssignments}`);
  console.log(`Capacity violations:  ${capacityViolations}\n`);

  if (createdCount !== NUM_ORDERS || riderAssignments.size !== NUM_ORDERS ||
      deliveredCount !== NUM_ORDERS || doubleAssignments > 0 || capacityViolations > 0) {
    console.error("Simulation failed the order count or assignment checks.");
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Simulation failed:", err);
  process.exit(1);
});
