# Tomato Dispatch

Real-time food delivery backend built on **Cloudflare Workers**, **Hono**, **SQLite-backed Durable Objects**, and **Workers AI** (`@cf/zai-org/glm-4.7-flash`).

[Live docs](https://tomato-dispatch.bhushandhale.workers.dev/docs) · [OpenAPI](https://tomato-dispatch.bhushandhale.workers.dev/openapi.json)

The design target is 50,000 orders per city per day. The API queues ready orders for asynchronous assignment. Customers receive tracking and ETA updates over SSE or WebSocket.

See the [architecture diagram and data model](ARCHITECTURE.md), [local test guide](#run-locally) and [AI usage log](#ai-usage-log).

## Feature status

| Area | Implementation | How to check |
| --- | --- | --- |
| M1–M2 | JWT roles, validation, order transitions and customer-scoped idempotency | Unit and integration suites |
| M3–M4 | Rider grid, offline detection, SQLite job queue, expiring offers and transactional acceptance | Dispatch scoring tests, acceptance races and simulator |
| M5 | Order snapshots, ETA, SSE and WebSocket updates | Integration suite and manual tracking below |
| M6 | Signed mock payments and event deduplication | Integration suite checks signatures and duplicate acknowledgements |
| M7 | Order support tools, delay classification and fallback responses | Inspect support responses and tool results for a known order |
| G1–G2 and bonuses | Race tests, moving riders, batching, surge and rate limits | Compare simulator counters with order and offer records |

## Deployment test results

### Live Cloudflare checks

The [300-order benchmark](#300-order-benchmark) completed in **57.8 seconds** against the [deployed Worker](https://tomato-dispatch.bhushandhale.workers.dev). The simulator used 100 moving riders, 10 restaurants and two slots per rider.

| Created | Assigned | Delivered | Double assignments observed | Capacity violations observed | Batched offers |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 300 | 300 | 300 | 0 | 0 | 0 |

The simulator checked pickup and delivery responses and finished within the 120-second target. It submitted waves of 25 orders and handled each rider's offers sequentially. This run did not test simultaneous claims on a single rider's last slot or measure individual dispatch latency.

The mock payment check used a fresh evaluation order. A signature made with an incorrect key returned HTTP 401 and left the order pending. Signing with the competition test key returned HTTP 200 and changed payment status to `PAID`. Replaying the same signed event returned HTTP 200 with `duplicate: true` and the original payment ID. The test order was then cancelled.

### Earlier integration and simulation results

The integration suite passed auth, idempotency, payment, AI support, tracking and lifecycle checks. The race test assigned 16 of 16 orders with no reported duplicates or capacity violations.

| Orders | Riders | Restaurants | Assigned | Accepted offers marked batched | Elapsed |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 200 | 100 | 10 | 200 | 0 | 66.5 s |
| 500 | 50 | 10 | 500 | 0 | 94.7 s |
| 100 | 5 | 1 | 100 | 7 | 21.8 s |

All runs used capacity two and waves of 25. The original simulator reported zero duplicates and capacity violations. It processed offers sequentially per rider and counted deliveries without checking HTTP responses. Simultaneous capacity enforcement, delivery totals, dispatch latency and sustained daily volume remain unverified. The updated simulator checks pickup and delivery responses and fails incomplete runs.

## Architecture

1. The Hono API routes authenticated city operations to CityDispatchDO.
2. A Durable Object alarm drains SQLite dispatch jobs and offers orders to nearby riders. Acceptance checks order availability and rider capacity.
3. OrderRoomDO distributes tracking events to connected customers.

### Module Layout
- `src/index.ts` — Hono app entrypoint, CORS, structured JSON logging, rate limiter, Durable Object exports, optional Cloudflare Queue `queue()` consumer.
- `src/durable-objects/city-dispatch.ts` — Strongly consistent SQLite store, spatial grid index, write-behind location persistence, async dispatch queue worker + alarm loop, atomic offer acceptance, surge & delay analytics.
- `src/durable-objects/order-room.ts` — Per-order realtime room supporting both **SSE** (`GET /api/orders/:id/track`) and **WebSocket Hibernation** (`GET /api/orders/:id/ws`).
- `src/modules/dispatch.ts` — Pure nearest-rider scoring, expanding radius search (`3 → 6 → 12 → 25 → 100 km`), **route batching** (2 orders), **surge-aware assignment**, and rule-grounded delay reason classifier.
- `src/modules/ai-support.ts` — Grounded AI support agent calling read-only tools (`get_order`, `get_rider_eta`, `get_dispatch_state`, `classify_delay_reason`) with post-generation status verification and deterministic fallback.
- `src/lib/` — Web Crypto JWT & HMAC (`crypto.ts`), Haversine/grid/ETA math (`geo.ts`), order state machine (`state-machine.ts`), error envelope (`errors.ts`), rate limiter (`rate-limit.ts`), OpenAPI 3.1 spec (`openapi.ts`).
- `scripts/integration-test.ts` — End-to-end integration test suite (M1–M7 + dispatch race test).
- `scripts/simulate.ts` — Simulator spawning **200 orders** and **100 moving riders** with 5s GPS pings.

---

## API Contract & Required Hooks

Interactive OpenAPI 3.1 docs are served at **`/docs`** (raw spec at **`/openapi.json`**). A minimal live ops dashboard is served at **`/`**.

### Core Endpoints
| Method | Path | Auth | Purpose |
|---|---|---|---|
| `POST` | `/api/auth/register` | Public | Register `customer`, `restaurant`, `rider`, or `admin` |
| `POST` | `/api/auth/login` | Public | Sign in and obtain HS256 JWT |
| `GET` | `/api/auth/me` | JWT | Current authenticated actor |
| `POST` | `/api/orders` | `customer`, `admin` | Create order (supports `Idempotency-Key` header) |
| `GET` | `/api/orders/:id` | Owner / Admin | Order details (always includes `id`, `status`, `total`, `eta_seconds`) |
| `POST` | `/api/orders/:id/status` | Role-gated | Transition `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` or `CANCELLED` |
| `GET` | `/api/orders/:id/track` | Owner / Admin | Live **SSE** tracking stream (`snapshot`, `status`, `location`, `offer`, `payment`, `heartbeat`) |
| `GET` | `/api/orders/:id/ws` | Owner / Admin | Live **WebSocket** tracking stream (identical JSON event schema; supports `?token=<JWT>`) |
| `POST` | `/api/riders/:id/location` | `rider`, `admin` | Ingest 5s GPS ping (`lat`, `lng`, `heading`, `speed_kmh`) |
| `GET` | `/api/riders/:id/offers` | `rider`, `admin` | Returns `{"offers": [{"offer_id", "order_id", ...}]}` |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | `rider`, `admin` | Atomically accept offer & claim order |
| `GET` | `/api/riders/nearby` | JWT | Nearest online riders sorted by Haversine distance |
| `POST` | `/api/payments/webhook` | HMAC-SHA256 | Process `payment.succeeded` / `payment.failed` idempotently |
| `POST` | `/api/support/ask` | Owner / Admin | Grounded AI answers + `tool_calls` trace + `delay_classification` |
| `GET` | `/api/ops/surge` | Public | Live zone surge multiplier & supply/demand |
| `GET` | `/api/ops/metrics` | `admin` | Order, dispatch, spatial grid, and webhook metrics |
| `GET` | `/api/ops/delays` | `admin` | Delay reason breakdown across recent orders |

### Test Hooks
1. **Eval actor seeding** (enabled when `ENABLE_EVAL_ACTORS=true`):
   `POST /api/eval/actors`
   ```json
   { "riders": 10, "restaurants": 2, "customers": 10, "near": { "lat": 12.9716, "lng": 77.5946 }, "rider_capacity": 2 }
   ```
   Returns:
   ```json
   { "riders": [{ "id": "...", "token": "...", "capacity": 2 }], "restaurants": [{ "id": "...", "token": "..." }], "customers": [{ "id": "...", "token": "..." }] }
   ```
2. **Rider offers**: `GET /api/riders/:id/offers` returns `{"offers": [{"offer_id": "...", "order_id": "...", ...}]}`.
3. **Payment webhook**: `POST /api/payments/webhook` verified against `PAYMENT_WEBHOOK_SECRET` using header:
   `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`

### Realtime WebSocket Protocol
Connect to `wss://<host>/api/orders/:id/ws?token=<JWT>` (or pass `Authorization: Bearer <JWT>`).
Send `"ping"` to receive `{"type":"pong","timestamp":...}`.
Server emits JSON `TrackingEvent` frames:
```json
{
  "type": "location",
  "order_id": "ord_...",
  "timestamp": 1766779200000,
  "data": {
    "rider_id": "rider_...",
    "rider_location": { "lat": 12.975, "lng": 77.598, "heading": 45, "speed_kmh": 24, "online": true, "last_seen_at": 1766779200000 },
    "eta_seconds": 312
  }
}
```

---

## Walkthrough Deep-Dive

### 1. How do we prevent double assignment and capacity violations?
Every offer claim executes inside `CityDispatchDO`'s single-threaded SQLite engine wrapped in `this.ctx.storage.transactionSync(() => { ... })` with **no `await` between reads and writes** and three conditional guards:
1. `UPDATE rider_offers SET status = 'ACCEPTED' WHERE id = ? AND status = 'PENDING' AND expires_at > ? RETURNING id`
2. `UPDATE riders SET active_orders = active_orders + 1 WHERE id = ? AND active_orders < capacity RETURNING active_orders, capacity`
3. `UPDATE orders SET assigned_rider_id = ?, dispatch_status = 'ASSIGNED' WHERE id = ? AND status = 'READY' AND assigned_rider_id IS NULL RETURNING id`

If any guard returns 0 rows, `throwRpcError(...)` aborts and SQLite rolls back the entire transaction atomically. In addition, the dispatch worker tracks **reserved capacity** (`active_orders + pending_offers < capacity`) so a burst of parallel orders never spams a single rider with more offers than they can carry.

### 2. What happens when a rider accepts after the 30-second timeout?
Even if the Durable Object alarm hasn't swept yet at millisecond `30,001`, the accept transaction checks `offer.expires_at <= now` directly. When expired:
- The offer is marked `EXPIRED` (`late_accept: true` recorded in `order_events`).
- A new `dispatch_jobs` row is enqueued for `attempt + 1` (excluding riders already offered this order).
- The alarm is scheduled immediately (~20ms) to offer the order to the next nearest eligible rider.
- The late rider receives **`409 Conflict`** with error code `OFFER_EXPIRED`.

### 3. How do location writes scale?
- **In-memory spatial grid (`GRID_CELL_DEG = 0.01°`, ~1.1 km cells)**: Every 5s ping updates the hot in-memory map in O(1) and moves the rider between cell buckets only when crossing a boundary. Nearest-rider queries inspect only surrounding cells instead of scanning all riders.
- **Write-behind checkpointing**: SQLite writes are coalesced — we flush to the `riders` table only when the rider moves ≥ 15m, ≥ 15s elapses, or online state changes (cutting DB writes by ~65–80% while still guaranteeing instant cold-start recovery and live 5s SSE/WS broadcasts to customers).
- **60-second offline detection**: Riders silent for >60s are excluded immediately from dispatch queries and swept `online = 0` by the DO alarm.
- **Horizontal sharding**: `CityDispatchDO` is addressed by `city_id` (`idFromName(cityId)`), so scaling beyond one city or zone partitions traffic linearly across independent Durable Objects.

---

## Bonus Features
- **Route batching (2 orders)**: When a rider with `capacity >= 2` already holds 1 active order, `scoreDispatchCandidates` computes the optimal 2-order route detour (`computeBatchDetourKm`). If detour ≤ 2.5 km (or pickup ≤ 1.2 km), the second order is offered as batched (`is_batched: true`, `batch_order_id`, `detour_km`) with a scoring discount.
- **Surge-aware assignment**: Real-time `surge_multiplier` (`1.0x`, `1.25x`, `1.5x`, `2.0x`) derived from unassigned ready orders divided by free rider slots. Adjusts dispatch search radii, batching discount, and ETA traffic factor.
- **Rate limiting**: Per-IP token-bucket middleware returning `429 RATE_LIMITED` with `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, and `Retry-After` headers.

---

## 🚀 Quick Start — Test Your First Order

Use Postman to register a customer and restaurant, get JWTs, create an order and track it live. If you already have both accounts and the restaurant ID, start at Step 3.

**Base URL**

```text
https://tomato-dispatch.bhushandhale.workers.dev
```

Append each endpoint to the base URL. In Postman, choose **Body → raw → JSON** for each request. Use **No Auth** for Steps 1–3. Replace the sample email addresses with unique test addresses and use different private passwords. The response examples show selected fields only.

### Step 1 — Register a customer

**POST** `/api/auth/register`

```json
{
  "name": "Rahul Sharma",
  "email": "rahul.test01@example.com",
  "password": "<CUSTOMER_PASSWORD>",
  "role": "customer"
}
```

**Example response**

```json
{
  "token": "<CUSTOMER_JWT>",
  "user": {
    "id": "<CUSTOMER_ID>",
    "role": "customer",
    "name": "Rahul Sharma"
  }
}
```

Save the complete `token` value privately as `CUSTOMER_TOKEN`.

### Step 2 — Register a restaurant

**POST** `/api/auth/register`

```json
{
  "name": "Tomato Pizza House",
  "email": "pizza.test01@example.com",
  "password": "<RESTAURANT_PASSWORD>",
  "role": "restaurant",
  "lat": 18.5204,
  "lng": 73.8567
}
```

**Example response**

```json
{
  "token": "<RESTAURANT_JWT>",
  "user": {
    "id": "<RESTAURANT_ID>",
    "role": "restaurant"
  }
}
```

Save `user.id` as `RESTAURANT_ID` and `token` as `RESTAURANT_TOKEN`.

### Step 3 — Generate a JWT for an existing account

**POST** `/api/auth/login`

Skip this step if you just registered. Otherwise, use the email and password from registration.

```json
{
  "email": "rahul.test01@example.com",
  "password": "<CUSTOMER_PASSWORD>"
}
```

Copy the returned `token` as `CUSTOMER_TOKEN`. To get a restaurant JWT, repeat the request with the restaurant credentials.

### Step 4 — Create an order

**POST** `/api/orders`

Replace the token and restaurant ID placeholders with your saved values.

| Header | Value |
| --- | --- |
| Authorization | `Bearer <CUSTOMER_TOKEN>` |
| Content-Type | `application/json` |
| Idempotency-Key | `demo-order-001` |

```json
{
  "restaurant_id": "<RESTAURANT_ID>",
  "items": [
    { "name": "Margherita Pizza", "price": 299, "qty": 1 },
    { "name": "Coca Cola", "price": 60, "qty": 1 }
  ],
  "delivery_location": {
    "lat": 18.5314,
    "lng": 73.8446
  }
}
```

**Example response (HTTP 201)**

```json
{
  "id": "ord_example123",
  "status": "PLACED",
  "payment_status": "PENDING",
  "dispatch_status": "NOT_READY",
  "total": 359
}
```

Copy the actual order `id` from the response. Use a new idempotency key for each new order. Reuse the same key when retrying an identical request.

### Step 5 — Track your order live

Open the [Live Tracking Dashboard](https://tomato-dispatch-seven.vercel.app/) and scroll to **Live Order SSE Stream**.

| Input field | Value |
| --- | --- |
| Order ID | The order ID returned in Step 4 |
| JWT Bearer token | The customer's raw JWT from Step 1 or 3, without the `Bearer` prefix |

Click **Track**. Keep tokens and passwords private.

### Step 6 — Understand live tracking events

| Event | Meaning |
| --- | --- |
| `snapshot` | Current order information |
| `heartbeat` | Connection active, every 15 seconds |
| `payment` | Payment confirmation or failure |
| `status` | Order lifecycle update |
| `offer` | Rider dispatch update |
| `location` | Rider GPS location and ETA update |

### Order lifecycle

```text
PLACED
   ↓ Payment succeeds and the restaurant accepts
ACCEPTED
   ↓ Restaurant marks the food ready
READY
   ↓ Rider accepts the offer and picks up the order
PICKED_UP
   ↓ Rider completes delivery
DELIVERED
```

Payment must succeed before the restaurant can accept the order. Heartbeats keep the connection active without changing order status. To simulate payment and delivery, follow the [local integration test instructions](#run-locally). The suite creates separate test orders.

---

## Test accounts and tracking

Use an isolated test deployment. The [actor seeding request](#test-hooks) creates fresh accounts and returns tokens directly. There is no shared test password. For repeat logins, register an account with `POST /api/auth/register` using `name`, `role`, `email` and `password`, then send the same email and password to `POST /api/auth/login`.

1. In Postman, send the actor seeding request with **No Auth**. Keep the returned tokens private. Choose a restaurant ID and a customer token from the response.
2. Select **Authorization → Bearer Token** and paste the customer token. Send `POST /api/orders` with a unique `Idempotency-Key` header and the following JSON. Replace the restaurant ID first.

   ```json
   {
     "restaurant_id": "REPLACE_WITH_RESTAURANT_ID",
     "items": [{ "name": "Pizza", "price": 299, "qty": 1 }],
     "dropoff": { "lat": 12.975, "lng": 77.602 }
   }
   ```

3. Expect HTTP 201 and save the returned `id`. Repeat the same request with the same key. Expect HTTP 200 and the same order ID.
4. Open the dashboard at `/` on the same deployment. Enter the order ID and the raw customer token, then select **Track**. Expect a snapshot followed by heartbeats every 15 seconds. Heartbeats confirm connectivity. A pending payment blocks restaurant acceptance.
5. For a complete lifecycle with signed mock payments, run the integration suite below. It creates its own orders and leaves the manual order unchanged.

## Run locally

Use Node.js 22 and npm. In Windows CMD, skip the copy command if local settings already exist. On macOS or Linux use cp instead of copy.

```cmd
npm ci
if not exist .dev.vars copy .dev.vars.example .dev.vars
npm run typecheck
npm test
npm run dev
```

Keep the Worker running. Open a fresh CMD window in the project folder. Use the sample local key or supply WEBHOOK_SECRET matching your local PAYMENT_WEBHOOK_SECRET.

```cmd
set "BASE_URL=http://127.0.0.1:8787"
npx tsx scripts/integration-test.ts
npm run simulate -- --orders 200 --riders 100
npm run simulate -- --orders 500 --riders 50
npm run simulate -- --orders 100 --riders 5 --restaurants 1 --capacity 2
```

These scripts seed actors and create orders. Use an isolated evaluation environment with `ENABLE_EVAL_ACTORS=true`. Run each scenario against a fresh test city or wait for earlier riders to go offline so they do not receive the new run's offers.

### Reading test results

- **Unit tests.** Run `npm test` without a server. Vitest runs the tests under `test/`. Run the integration script separately with the Worker running.
- **Integration.** Check `GET /health` for `ok: true` and `eval_actors_enabled: true`. The suite should print `ALL INTEGRATION TESTS PASSED!`. It races two accepts for one offer and exercises 16 orders across 10 riders.
- **Simulator.** Check that created, assigned and delivered counts all equal the requested order count. Double assignments and capacity violations must both be zero. A zero batch count is possible when routes or timing do not overlap.

### 300-order benchmark

With the same local server and CMD environment, run this scenario separately.

```cmd
npm run simulate -- --orders 300 --riders 100 --restaurants 10 --capacity 2
```

Record the elapsed seconds and all six counters. Compare elapsed time with the 120-second target manually. The script checks counts and violations but does not enforce a time limit. It creates waves of 25 orders and processes offers sequentially for each rider. A passing run alone cannot establish how simultaneous accepts for different offers on the same rider behave under the evaluator's traffic pattern.

## Deploy to Cloudflare

Use an account with Workers AI access. Enter distinct private values at the prompts. Keep .dev.vars out of Git. Disable ENABLE_EVAL_ACTORS in wrangler.jsonc before serving real customers.

```cmd
npx wrangler login
npx wrangler secret put JWT_SECRET
npx wrangler secret put PAYMENT_WEBHOOK_SECRET
npm run deploy
```

For remote evaluation set BASE_URL to the deployed test URL and supply WEBHOOK_SECRET through the environment using the deployed PAYMENT_WEBHOOK_SECRET value.

## AI usage log

This summary covers development assistance recorded in the project history. The runtime support feature is documented separately in the [architecture](ARCHITECTURE.md#location-tracking-and-support).

| Stage | AI assistance | Checks and limitations |
| --- | --- | --- |
| Initial implementation | A coding assistant scaffolded the Worker and generated substantial portions of the API, Durable Objects, dispatch logic, support tools, dashboard and OpenAPI documentation. | The development log records TypeScript and local integration failures followed by edits and successful reruns. |
| Tests and simulation | The assistant wrote unit tests, the integration suite and the moving-rider simulator. It adjusted rider rate limiting after testing shared-IP traffic. | The log records a local 200-order run with 100 riders. The historical results above explain limitations of the original counters. |
| Deployment and review | Codex deployed the dashboard to Vercel with API requests routed to the Cloudflare Worker, checked public endpoints and reviewed the submission requirements. | Type checking and 10 unit tests passed during review. Endpoint availability alone does not validate concurrency or webhook configuration. |
| Documentation | Codex drafted the architecture guide and expanded the setup, test instructions and AI disclosure using the source code and supplied development history. | Codex checked the eight table names against the schema, validated JSON examples and checked local links. |
| Live payment verification | Codex sent invalid, valid and repeated mock payment events to the deployed Worker. | It checked the order after each request and confirmed that the repeated event preserved the payment ID. |
| Live simulation | Codex ran the repository simulator and recorded the [Cloudflare results](#live-cloudflare-checks). | All 300 deliveries completed in 57.8 seconds. The simulator's per-rider sequencing limits what this run establishes about concurrent acceptance. |
