# Tomato Dispatch

Real-time food delivery backend built on **Cloudflare Workers**, **Hono**, **SQLite-backed Durable Objects**, and **Workers AI** (`@cf/zai-org/glm-4.7-flash`).

[Live docs](https://tomato-dispatch.bhushandhale.workers.dev/docs) · [OpenAPI](https://tomato-dispatch.bhushandhale.workers.dev/openapi.json)

The design target is 50,000 orders per city per day. The API queues ready orders for asynchronous assignment. Customers receive tracking and ETA updates over SSE or WebSocket.

## Deployment test results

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

## Run locally

Use Node.js 22 and npm. In Windows CMD, skip the copy command if local settings already exist. On macOS or Linux use cp instead of copy.

```cmd
npm ci
copy .dev.vars.example .dev.vars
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

These scripts seed actors and create orders. Use an isolated evaluation environment with ENABLE_EVAL_ACTORS enabled. Batching depends on timing and rider locations.

## Deploy to Cloudflare

Use an account with Workers AI access. Enter distinct private values at the prompts. Keep .dev.vars out of Git. Disable ENABLE_EVAL_ACTORS in wrangler.jsonc before serving real customers.

```cmd
npx wrangler login
npx wrangler secret put JWT_SECRET
npx wrangler secret put PAYMENT_WEBHOOK_SECRET
npm run deploy
```

For remote evaluation set BASE_URL to the deployed test URL and supply WEBHOOK_SECRET through the environment using the deployed PAYMENT_WEBHOOK_SECRET value.
