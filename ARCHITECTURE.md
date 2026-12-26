# Tomato Dispatch architecture

One Cloudflare Worker serves the API. A city owns the order and rider records needed to make an assignment. Each order has a separate tracking room so a slow subscriber does not participate in the assignment transaction.

## Request and event flow

```text
Customers, restaurants, riders, admins         Mock payment provider
                 | JWT                              | signed webhook
                 v                                  v
          Hono API on Cloudflare Workers ----------------> Workers AI
                 |          |                              support only
       city RPC  |          | authorized subscription + snapshot
                 v          v
       CityDispatchDO ----> OrderRoomDO ----> SSE / WebSocket clients
       (one per city)       (one per order)
          |       ^       status, payment, offer and location events
          v       |
       SQLite     | alarm processes due jobs
       orders + dispatch_jobs
```

The [router](src/index.ts) validates requests through route handlers and selects the city using `DEFAULT_CITY_ID`. The [deployment configuration](wrangler.jsonc) binds two Durable Object classes and Workers AI. The active dispatch queue is a SQLite table drained by a Durable Object alarm. The optional Cloudflare Queues consumer has no queue binding in this configuration.

## From checkout to delivery

1. **Create.** The customer posts an order with an `Idempotency-Key`. The city stores the order and a customer-scoped key together. A matching retry returns the existing order. A different request hash for the same key causes a conflict. Omitting the header removes this retry protection.
2. **Confirm payment.** The [webhook handler](src/routes/payments.ts) checks the timestamp and HMAC over the timestamp and raw body. The city checks the amount on success and records the event ID transactionally. A repeated event ID returns a duplicate acknowledgement without applying payment twice.
3. **Prepare.** The [state machine](src/lib/state-machine.ts) requires payment before acceptance. The restaurant moves the order from `PLACED` to `ACCEPTED`, then to `READY`. The ready transition inserts a dispatch job in the same transaction. The request schedules an alarm and leaves rider selection to the worker.
4. **Offer.** Each alarm sweeps silent riders and expired offers, then reads up to 50 due jobs in scheduled order. The [dispatch scorer](src/modules/dispatch.ts) ranks eligible riders within an expanding radius. Distance, current load and the detour for a second delivery influence ranking. A nearby rider already following a compatible route can outrank the closest idle rider.
5. **Assign.** A pending offer gives its rider 30 seconds to accept. A late acceptance receives HTTP 409. The expiry sweep requeues the order and dispatch excludes previously attempted riders during candidate selection. If no rider qualifies, dispatch retries with backoff.
6. **Deliver.** Assignment sets the dispatch status to `ASSIGNED` while the order remains `READY`. Pickup and delivery advance the order to `PICKED_UP` and `DELIVERED`. Delivery or an allowed cancellation releases occupied capacity.

## Why concurrent accepts cannot both claim an order

The [city object](src/durable-objects/city-dispatch.ts) runs three conditional writes inside one synchronous SQLite transaction.

| Write | Required condition | Conflict prevented |
| --- | --- | --- |
| Claim the offer | The offer belongs to the rider, is pending and has time left | Repeated or late acceptance |
| Reserve one slot | `active_orders < capacity` | Two orders consuming the last slot |
| Assign the order | `status = 'READY' AND assigned_rider_id IS NULL` | Two riders owning one order |

If a write fails, the transaction rolls back earlier writes. For example, losing the order claim also restores the rider's slot. Candidate selection can use cached positions because the database checks ownership and capacity again at acceptance.

## Data model

All eight tables live in the city's SQLite database. The relationships below describe application-level references. The schema is defined in [CityDispatchDO](src/durable-objects/city-dispatch.ts).

| Table | Primary key | Purpose and relationships |
| --- | --- | --- |
| `actors` | `id` | Identity, role, unique email, password hash and profile coordinates |
| `riders` | `id` | Shares the rider actor ID. Holds capacity, active order count, availability, position and last ping |
| `orders` | `id` | References customer, restaurant and optional assigned rider. Stores items, total, payment, lifecycle, dispatch, route, ETA and optional paired order |
| `idempotency_keys` | `scope_key` | Maps customer ID plus client key to a request hash and order ID |
| `order_events` | `id` | Ordered history indexed by order ID and event ID |
| `rider_offers` | `id` | Links a rider and order for one attempt. Tracks status, expiration and batching |
| `dispatch_jobs` | `id` | Records order ID, attempt, reason and scheduled time. Indexed by status and due time |
| `processed_webhooks` | `event_id` | Records provider event type, order reference, payload and processing time |

## Location, tracking and support

- **Rider writes.** Five-second pings update a memory map and spatial grid. A ping triggers persistence on availability changes, initial persistence, movement of at least 15 metres or 15 seconds since the last persisted position. Silent riders become ineligible after 60 seconds. The grid can be rebuilt from SQLite after eviction.
- **Customer reads.** The [order routes](src/routes/orders.ts) check order access and pass a snapshot to the [tracking room](src/durable-objects/order-room.ts). The room distributes subsequent events by SSE or WebSocket. SSE heartbeats every 15 seconds indicate connectivity. Location updates refresh the ETA. Reconnecting clients should use the latest snapshot because the stream does not guarantee replay of missed events.
- **Support.** The [support module](src/modules/ai-support.ts) reads order, ETA and dispatch data through tools and classifies the delay. Workers AI can explain these results. A deterministic fallback handles model failures. Support tools have no assignment or payment write path.

## Trade-offs and limits

| Decision | Benefit | Cost |
| --- | --- | --- |
| One city object | A single transaction covers both rider and order | One busy city can bottleneck. Splitting zones requires a cross-zone ownership protocol |
| SQLite jobs and alarms | The ready transition and job commit together | Alarm scheduling and queue depth affect offer latency. Monitor oldest pending job age |
| In-memory spatial grid | Frequent pings avoid unnecessary database writes | Eviction can lose recent movement. Wide searches can scan all cached riders |
| Per-order tracking rooms | Subscribers are isolated from city writes | A committed change can precede its notification. Clients must resynchronise after disconnects |
| Distance-based ETA and batching | Fast local estimates and fewer detours on compatible routes | Road layouts and actual traffic can differ from the estimate |

The design target is 50,000 orders per city per day. Daily averages do not establish peak capacity. Measure ready-to-offer latency, assignment conflicts, rider load and completed deliveries under concurrent traffic before claiming that target.
