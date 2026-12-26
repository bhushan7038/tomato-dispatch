import { DurableObject } from "cloudflare:workers";
import {
  generateId,
  hashPassword,
  sha256Hex,
  signJwt,
  verifyPassword
} from "../lib/crypto";
import { throwRpcError } from "../lib/errors";
import {
  cellKeyForLatLng,
  estimateEtaSeconds,
  GRID_CELL_DEG,
  gridCellCoords,
  gridCellKey,
  haversineKm,
  round2,
  round3
} from "../lib/geo";
import { checkTransition } from "../lib/state-machine";
import {
  type ActiveOrderSummary,
  classifyOrderDelay,
  computeSurgeMultiplier,
  DISPATCH_RADII_KM,
  scoreDispatchCandidates
} from "../modules/dispatch";
import type {
  ActorRecord,
  DelayClassification,
  DispatchJobRecord,
  Env,
  LatLng,
  OfferDTO,
  OpsMetrics,
  OrderDTO,
  OrderEventRecord,
  OrderItem,
  OrderRecord,
  OrderStatus,
  RiderLocationSnapshot,
  RiderOfferRecord,
  RiderRecord,
  Role,
  TrackingEvent
} from "../types";

const WRITE_BEHIND_MOVE_KM = 0.015; // 15 meters
const WRITE_BEHIND_INTERVAL_MS = 15_000; // 15 seconds
const MAX_DISPATCH_ATTEMPTS = 24;

interface HotRider {
  id: string;
  lat: number;
  lng: number;
  heading: number | null;
  speed_kmh: number;
  online: boolean;
  capacity: number;
  active_orders: number;
  last_seen_at: number;
  last_persisted_at: number;
  last_persisted_lat: number;
  last_persisted_lng: number;
  cellKey: string;
}

export class CityDispatchDO extends DurableObject<Env> {
  private spatialIndex = new Map<string, Set<string>>();
  private hotRiders = new Map<string, HotRider>();
  private indexLoaded = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.initSchema();
      this.rebuildSpatialIndex();
    });
  }

  private get offerTimeoutMs(): number {
    return Number(this.env.OFFER_TIMEOUT_MS ?? 30_000);
  }

  private get offlineMs(): number {
    return Number(this.env.RIDER_OFFLINE_MS ?? 60_000);
  }

  private initSchema(): void {
    const sql = this.ctx.storage.sql;
    sql.exec(`
      CREATE TABLE IF NOT EXISTS actors (
        id TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        name TEXT NOT NULL,
        email TEXT UNIQUE,
        password_hash TEXT,
        lat REAL,
        lng REAL,
        capacity INTEGER NOT NULL DEFAULT 2,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS riders (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        capacity INTEGER NOT NULL DEFAULT 2,
        active_orders INTEGER NOT NULL DEFAULT 0,
        online INTEGER NOT NULL DEFAULT 0,
        lat REAL NOT NULL DEFAULT 0,
        lng REAL NOT NULL DEFAULT 0,
        heading REAL,
        speed_kmh REAL NOT NULL DEFAULT 22,
        last_seen_at INTEGER NOT NULL DEFAULT 0,
        last_persisted_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL,
        restaurant_id TEXT NOT NULL,
        items_json TEXT NOT NULL,
        total REAL NOT NULL,
        status TEXT NOT NULL,
        payment_status TEXT NOT NULL DEFAULT 'PENDING',
        payment_id TEXT,
        dispatch_status TEXT NOT NULL DEFAULT 'NOT_READY',
        assigned_rider_id TEXT,
        batch_order_id TEXT,
        pickup_lat REAL NOT NULL,
        pickup_lng REAL NOT NULL,
        dropoff_lat REAL NOT NULL,
        dropoff_lng REAL NOT NULL,
        surge_multiplier REAL NOT NULL DEFAULT 1.0,
        eta_seconds INTEGER,
        promised_eta_seconds INTEGER NOT NULL DEFAULT 1800,
        notes TEXT,
        created_at INTEGER NOT NULL,
        paid_at INTEGER,
        accepted_at INTEGER,
        ready_at INTEGER,
        assigned_at INTEGER,
        picked_up_at INTEGER,
        delivered_at INTEGER,
        cancelled_at INTEGER,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status, dispatch_status);
      CREATE INDEX IF NOT EXISTS idx_orders_rider ON orders(assigned_rider_id, status);
      CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id);
      CREATE INDEX IF NOT EXISTS idx_orders_restaurant ON orders(restaurant_id);

      CREATE TABLE IF NOT EXISTS idempotency_keys (
        scope_key TEXT PRIMARY KEY,
        request_hash TEXT NOT NULL,
        order_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS order_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        actor_id TEXT,
        actor_role TEXT,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events(order_id, id);

      CREATE TABLE IF NOT EXISTS rider_offers (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL,
        rider_id TEXT NOT NULL,
        status TEXT NOT NULL,
        distance_km REAL NOT NULL,
        score REAL NOT NULL,
        is_batched INTEGER NOT NULL DEFAULT 0,
        batch_order_id TEXT,
        detour_km REAL,
        surge_multiplier REAL NOT NULL DEFAULT 1.0,
        attempt INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        responded_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_offers_rider_status ON rider_offers(rider_id, status, expires_at);
      CREATE INDEX IF NOT EXISTS idx_offers_order_status ON rider_offers(order_id, status);
      CREATE INDEX IF NOT EXISTS idx_offers_expiry ON rider_offers(status, expires_at);

      CREATE TABLE IF NOT EXISTS dispatch_jobs (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL,
        run_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_error TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_dispatch_jobs_due ON dispatch_jobs(status, run_at);

      CREATE TABLE IF NOT EXISTS processed_webhooks (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        order_id TEXT,
        payload_json TEXT NOT NULL,
        processed_at INTEGER NOT NULL
      );
    `);
  }

  private rebuildSpatialIndex(): void {
    this.spatialIndex.clear();
    this.hotRiders.clear();
    const now = Date.now();
    const cutoff = now - this.offlineMs;
    const rows = this.ctx.storage.sql
      .exec<RiderRecord>(
        "SELECT * FROM riders WHERE online = 1 AND last_seen_at > ?",
        cutoff
      )
      .toArray();
    for (const r of rows) {
      this.upsertHotRider({
        id: r.id,
        lat: r.lat,
        lng: r.lng,
        heading: r.heading,
        speed_kmh: r.speed_kmh,
        online: true,
        capacity: r.capacity,
        active_orders: r.active_orders,
        last_seen_at: r.last_seen_at,
        last_persisted_at: r.last_persisted_at,
        last_persisted_lat: r.lat,
        last_persisted_lng: r.lng
      });
    }
    this.indexLoaded = true;
  }

  private upsertHotRider(data: Omit<HotRider, "cellKey">): void {
    const newCell = cellKeyForLatLng(data.lat, data.lng);
    const existing = this.hotRiders.get(data.id);
    if (existing && existing.cellKey !== newCell) {
      const oldSet = this.spatialIndex.get(existing.cellKey);
      if (oldSet) {
        oldSet.delete(data.id);
        if (oldSet.size === 0) this.spatialIndex.delete(existing.cellKey);
      }
    }
    const hot: HotRider = { ...data, cellKey: newCell };
    this.hotRiders.set(data.id, hot);
    if (data.online) {
      let bucket = this.spatialIndex.get(newCell);
      if (!bucket) {
        bucket = new Set();
        this.spatialIndex.set(newCell, bucket);
      }
      bucket.add(data.id);
    } else {
      const bucket = this.spatialIndex.get(newCell);
      if (bucket) {
        bucket.delete(data.id);
        if (bucket.size === 0) this.spatialIndex.delete(newCell);
      }
    }
  }

  private queryNearbyHotRiders(center: LatLng, radiusKm: number, now: number): RiderLocationSnapshot[] {
    if (!this.indexLoaded) this.rebuildSpatialIndex();
    const { cx, cy } = gridCellCoords(center.lat, center.lng);
    // Approximate degrees per km (lat: 111km, lng: 111 * cos(lat))
    const latCells = Math.ceil(radiusKm / (GRID_CELL_DEG * 111)) + 1;
    const cosLat = Math.max(0.2, Math.cos((center.lat * Math.PI) / 180));
    const lngCells = Math.ceil(radiusKm / (GRID_CELL_DEG * 111 * cosLat)) + 1;

    const results: RiderLocationSnapshot[] = [];
    // If search radius covers too many cells, scan hotRiders directly (still O(N) in-memory map)
    if (latCells * lngCells > 625) {
      for (const r of this.hotRiders.values()) {
        if (!r.online || now - r.last_seen_at > this.offlineMs) continue;
        if (haversineKm(center, r) <= radiusKm) {
          results.push({
            id: r.id,
            lat: r.lat,
            lng: r.lng,
            heading: r.heading,
            speed_kmh: r.speed_kmh,
            online: r.online,
            last_seen_at: r.last_seen_at,
            capacity: r.capacity,
            active_orders: r.active_orders
          });
        }
      }
      return results;
    }

    for (let dx = -latCells; dx <= latCells; dx++) {
      for (let dy = -lngCells; dy <= lngCells; dy++) {
        const bucket = this.spatialIndex.get(gridCellKey(cx + dx, cy + dy));
        if (!bucket) continue;
        for (const riderId of bucket) {
          const r = this.hotRiders.get(riderId);
          if (!r || !r.online || now - r.last_seen_at > this.offlineMs) continue;
          if (haversineKm(center, r) <= radiusKm) {
            results.push({
              id: r.id,
              lat: r.lat,
              lng: r.lng,
              heading: r.heading,
              speed_kmh: r.speed_kmh,
              online: r.online,
              last_seen_at: r.last_seen_at,
              capacity: r.capacity,
              active_orders: r.active_orders
            });
          }
        }
      }
    }
    return results;
  }

  private getCurrentSurge(now: number): {
    surge_multiplier: number;
    unassigned_ready_orders: number;
    free_rider_slots: number;
    online_riders: number;
  } {
    const readyRow = this.ctx.storage.sql
      .exec<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM orders WHERE status = 'READY' AND assigned_rider_id IS NULL"
      )
      .one();
    let onlineRiders = 0;
    let freeSlots = 0;
    for (const r of this.hotRiders.values()) {
      if (r.online && now - r.last_seen_at <= this.offlineMs) {
        onlineRiders++;
        freeSlots += Math.max(0, r.capacity - r.active_orders);
      }
    }
    return {
      surge_multiplier: computeSurgeMultiplier(readyRow.cnt, freeSlots),
      unassigned_ready_orders: readyRow.cnt,
      free_rider_slots: freeSlots,
      online_riders: onlineRiders
    };
  }

  private recordEvent(
    orderId: string,
    eventType: string,
    actorId: string | null,
    actorRole: string | null,
    payload: Record<string, unknown>,
    now = Date.now()
  ): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO order_events (order_id, event_type, actor_id, actor_role, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      orderId,
      eventType,
      actorId,
      actorRole,
      JSON.stringify(payload),
      now
    );
  }

  private toOrderDTO(order: OrderRecord): OrderDTO {
    const now = Date.now();
    let items: OrderItem[] = [];
    try {
      items = JSON.parse(order.items_json) as OrderItem[];
    } catch {
      items = [];
    }

    let riderLocation: OrderDTO["rider_location"] = null;
    if (order.assigned_rider_id) {
      const hot = this.hotRiders.get(order.assigned_rider_id);
      if (hot) {
        const isOnline = hot.online && now - hot.last_seen_at <= this.offlineMs;
        riderLocation = {
          lat: hot.lat,
          lng: hot.lng,
          heading: hot.heading,
          speed_kmh: hot.speed_kmh,
          online: isOnline,
          last_seen_at: hot.last_seen_at
        };
      } else {
        const row = this.ctx.storage.sql
          .exec<RiderRecord>("SELECT * FROM riders WHERE id = ?", order.assigned_rider_id)
          .toArray()[0];
        if (row && row.last_seen_at > 0) {
          riderLocation = {
            lat: row.lat,
            lng: row.lng,
            heading: row.heading,
            speed_kmh: row.speed_kmh,
            online: row.online === 1 && now - row.last_seen_at <= this.offlineMs,
            last_seen_at: row.last_seen_at
          };
        }
      }
    }

    const dynamicEta = estimateEtaSeconds({
      status: order.status,
      pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
      dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
      riderLocation,
      surgeMultiplier: order.surge_multiplier
    });

    return {
      id: order.id,
      customer_id: order.customer_id,
      restaurant_id: order.restaurant_id,
      items,
      total: order.total,
      status: order.status,
      payment_status: order.payment_status,
      paid: order.payment_status === "PAID",
      payment_id: order.payment_id,
      dispatch_status: order.dispatch_status,
      rider_id: order.assigned_rider_id,
      assigned_rider_id: order.assigned_rider_id,
      batch_order_id: order.batch_order_id,
      pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
      dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
      rider_location: riderLocation,
      surge_multiplier: order.surge_multiplier,
      eta_seconds: dynamicEta ?? order.eta_seconds,
      promised_eta_seconds: order.promised_eta_seconds,
      notes: order.notes,
      created_at: order.created_at,
      paid_at: order.paid_at,
      accepted_at: order.accepted_at,
      ready_at: order.ready_at,
      assigned_at: order.assigned_at,
      picked_up_at: order.picked_up_at,
      delivered_at: order.delivered_at,
      cancelled_at: order.cancelled_at,
      updated_at: order.updated_at
    };
  }

  private async publishOrderEvent(event: TrackingEvent): Promise<void> {
    try {
      const stub = this.env.ORDER_ROOM.get(this.env.ORDER_ROOM.idFromName(event.order_id));
      await stub.publish(event);
    } catch (err) {
      console.error(
        JSON.stringify({
          level: "warn",
          msg: "failed_to_publish_tracking_event",
          order_id: event.order_id,
          type: event.type,
          error: err instanceof Error ? err.message : String(err)
        })
      );
    }
  }

  private async scheduleAlarmSoon(targetTimeMs: number): Promise<void> {
    const now = Date.now();
    const clamped = Math.max(now + 20, targetTimeMs);
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null || clamped < existing) {
      await this.ctx.storage.setAlarm(clamped);
    }
  }

  private enqueueDispatchJob(orderId: string, attempt: number, reason: string, runAt: number): string {
    const now = Date.now();
    const jobId = generateId("job");
    this.ctx.storage.sql.exec(
      `INSERT INTO dispatch_jobs (id, order_id, attempt, reason, status, run_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'PENDING', ?, ?, ?)`,
      jobId,
      orderId,
      attempt,
      reason,
      runAt,
      now,
      now
    );
    return jobId;
  }

  // ==================== AUTH & ACTORS ====================

  async registerActor(input: {
    role: Role;
    name: string;
    email: string;
    password: string;
    lat?: number;
    lng?: number;
    capacity?: number;
  }): Promise<{ actor: Omit<ActorRecord, "password_hash">; token: string }> {
    const emailNorm = input.email.trim().toLowerCase();
    const existing = this.ctx.storage.sql
      .exec<{ id: string }>("SELECT id FROM actors WHERE email = ?", emailNorm)
      .toArray()[0];
    if (existing) {
      throwRpcError(409, "EMAIL_EXISTS", "An account with this email already exists");
    }

    const id = generateId(input.role.slice(0, 4));
    const now = Date.now();
    const passwordHash = await hashPassword(input.password);
    const capacity = input.role === "rider" ? Math.max(1, input.capacity ?? 2) : 0;

    this.ctx.storage.sql.exec(
      `INSERT INTO actors (id, role, name, email, password_hash, lat, lng, capacity, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.role,
      input.name.trim(),
      emailNorm,
      passwordHash,
      input.lat ?? null,
      input.lng ?? null,
      capacity,
      now
    );

    if (input.role === "rider") {
      this.ctx.storage.sql.exec(
        `INSERT INTO riders (id, name, capacity, active_orders, online, lat, lng, speed_kmh, last_seen_at, last_persisted_at)
         VALUES (?, ?, ?, 0, 0, ?, ?, 22, 0, ?)`,
        id,
        input.name.trim(),
        capacity,
        input.lat ?? 12.9716,
        input.lng ?? 77.5946,
        now
      );
    }

    const token = await signJwt(id, input.role, this.env.JWT_SECRET, input.name.trim());
    return {
      actor: {
        id,
        role: input.role,
        name: input.name.trim(),
        email: emailNorm,
        lat: input.lat ?? null,
        lng: input.lng ?? null,
        capacity,
        created_at: now
      },
      token
    };
  }

  async loginActor(
    email: string,
    password: string
  ): Promise<{ actor: Omit<ActorRecord, "password_hash">; token: string }> {
    const emailNorm = email.trim().toLowerCase();
    const row = this.ctx.storage.sql
      .exec<ActorRecord>("SELECT * FROM actors WHERE email = ?", emailNorm)
      .toArray()[0];
    if (!row || !row.password_hash) {
      throwRpcError(401, "INVALID_CREDENTIALS", "Invalid email or password");
    }
    const ok = await verifyPassword(password, row.password_hash);
    if (!ok) {
      throwRpcError(401, "INVALID_CREDENTIALS", "Invalid email or password");
    }
    const token = await signJwt(row.id, row.role, this.env.JWT_SECRET, row.name);
    const { password_hash: _ph, ...safeActor } = row;
    return { actor: safeActor, token };
  }

  async getActor(id: string): Promise<Omit<ActorRecord, "password_hash"> | null> {
    const row = this.ctx.storage.sql
      .exec<ActorRecord>("SELECT * FROM actors WHERE id = ?", id)
      .toArray()[0];
    if (!row) return null;
    const { password_hash: _ph, ...safe } = row;
    return safe;
  }

  /**
   * Exact eval hook: POST /api/eval/actors
   */
  async seedEvalActors(input: {
    riders: number;
    restaurants: number;
    customers: number;
    near: LatLng;
    rider_capacity: number;
  }): Promise<{
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  }> {
    const now = Date.now();
    const capacity = Math.max(1, input.rider_capacity);
    const riders: Array<{ id: string; token: string; capacity: number }> = [];
    const restaurants: Array<{ id: string; token: string }> = [];
    const customers: Array<{ id: string; token: string }> = [];

    for (let i = 0; i < input.riders; i++) {
      const id = generateId("rider");
      const name = `Eval Rider ${i + 1}`;
      // Small deterministic ring offset (~50-250m) near `near` so riders are immediately findable
      // Explicit location pings immediately override this position.
      const angle = (i / Math.max(1, input.riders)) * Math.PI * 2;
      const offsetDeg = 0.0005 + (i % 5) * 0.0003;
      const finalLat = input.near.lat + Math.sin(angle) * offsetDeg;
      const finalLng = input.near.lng + Math.cos(angle) * offsetDeg;

      this.ctx.storage.sql.exec(
        `INSERT INTO actors (id, role, name, email, password_hash, lat, lng, capacity, created_at)
         VALUES (?, 'rider', ?, NULL, NULL, ?, ?, ?, ?)`,
        id,
        name,
        finalLat,
        finalLng,
        capacity,
        now
      );
      this.ctx.storage.sql.exec(
        `INSERT INTO riders (id, name, capacity, active_orders, online, lat, lng, heading, speed_kmh, last_seen_at, last_persisted_at)
         VALUES (?, ?, ?, 0, 1, ?, ?, 0, 22, ?, ?)`,
        id,
        name,
        capacity,
        finalLat,
        finalLng,
        now,
        now
      );
      this.upsertHotRider({
        id,
        lat: finalLat,
        lng: finalLng,
        heading: 0,
        speed_kmh: 22,
        online: true,
        capacity,
        active_orders: 0,
        last_seen_at: now,
        last_persisted_at: now,
        last_persisted_lat: finalLat,
        last_persisted_lng: finalLng
      });
      const token = await signJwt(id, "rider", this.env.JWT_SECRET, name);
      riders.push({ id, token, capacity });
    }

    for (let i = 0; i < input.restaurants; i++) {
      const id = generateId("rest");
      const name = `Eval Restaurant ${i + 1}`;
      const lat = input.near.lat + (i % 3) * 0.0005;
      const lng = input.near.lng + (i % 3) * 0.0005;
      this.ctx.storage.sql.exec(
        `INSERT INTO actors (id, role, name, email, password_hash, lat, lng, capacity, created_at)
         VALUES (?, 'restaurant', ?, NULL, NULL, ?, ?, 0, ?)`,
        id,
        name,
        lat,
        lng,
        now
      );
      const token = await signJwt(id, "restaurant", this.env.JWT_SECRET, name);
      restaurants.push({ id, token });
    }

    for (let i = 0; i < input.customers; i++) {
      const id = generateId("cust");
      const name = `Eval Customer ${i + 1}`;
      const lat = input.near.lat + 0.01 + (i % 4) * 0.002;
      const lng = input.near.lng + 0.01 + (i % 4) * 0.002;
      this.ctx.storage.sql.exec(
        `INSERT INTO actors (id, role, name, email, password_hash, lat, lng, capacity, created_at)
         VALUES (?, 'customer', ?, NULL, NULL, ?, ?, 0, ?)`,
        id,
        name,
        lat,
        lng,
        now
      );
      const token = await signJwt(id, "customer", this.env.JWT_SECRET, name);
      customers.push({ id, token });
    }

    await this.scheduleAlarmSoon(now + this.offlineMs);
    return { riders, restaurants, customers };
  }

  // ==================== ORDERS & STATE MACHINE ====================

  async createOrder(input: {
    customerId: string;
    restaurantId: string;
    items: OrderItem[];
    total: number;
    pickup?: LatLng;
    dropoff?: LatLng;
    notes?: string;
    idempotencyKey?: string;
  }): Promise<{ order: OrderDTO; replayed: boolean }> {
    const now = Date.now();
    const requestHash = await sha256Hex(
      JSON.stringify({
        customer_id: input.customerId,
        restaurant_id: input.restaurantId,
        items: input.items,
        total: input.total,
        pickup: input.pickup ?? null,
        dropoff: input.dropoff ?? null
      })
    );

    const scopeKey = input.idempotencyKey
      ? `${input.customerId}:${input.idempotencyKey}`
      : null;

    if (scopeKey) {
      const existing = this.ctx.storage.sql
        .exec<{ request_hash: string; order_id: string }>(
          "SELECT request_hash, order_id FROM idempotency_keys WHERE scope_key = ?",
          scopeKey
        )
        .toArray()[0];
      if (existing) {
        if (existing.request_hash !== requestHash) {
          throwRpcError(
            409,
            "IDEMPOTENCY_KEY_REUSED",
            "Idempotency-Key was already used with a different request payload"
          );
        }
        const orderRow = this.ctx.storage.sql
          .exec<OrderRecord>("SELECT * FROM orders WHERE id = ?", existing.order_id)
          .toArray()[0];
        if (orderRow) {
          return { order: this.toOrderDTO(orderRow), replayed: true };
        }
      }
    }

    const restaurant = this.ctx.storage.sql
      .exec<ActorRecord>(
        "SELECT * FROM actors WHERE id = ? AND role = 'restaurant'",
        input.restaurantId
      )
      .toArray()[0];
    if (!restaurant) {
      throwRpcError(404, "RESTAURANT_NOT_FOUND", `Restaurant '${input.restaurantId}' not found`);
    }

    const pickup: LatLng = input.pickup ?? {
      lat: restaurant.lat ?? 12.9716,
      lng: restaurant.lng ?? 77.5946
    };
    const dropoff: LatLng = input.dropoff ?? {
      lat: pickup.lat + 0.015,
      lng: pickup.lng + 0.012
    };

    const { surge_multiplier } = this.getCurrentSurge(now);
    const promisedEta =
      estimateEtaSeconds({
        status: "PLACED",
        pickup,
        dropoff,
        riderLocation: null,
        surgeMultiplier: surge_multiplier
      }) ?? 1800;

    const orderId = generateId("ord");
    const roundedTotal = round2(input.total);

    this.ctx.storage.transactionSync(() => {
      if (scopeKey) {
        const raced = this.ctx.storage.sql
          .exec<{ request_hash: string; order_id: string }>(
            "SELECT request_hash, order_id FROM idempotency_keys WHERE scope_key = ?",
            scopeKey
          )
          .toArray()[0];
        if (raced) {
          throwRpcError(409, "IDEMPOTENCY_RACE", "Concurrent duplicate request");
        }
        this.ctx.storage.sql.exec(
          "INSERT INTO idempotency_keys (scope_key, request_hash, order_id, created_at) VALUES (?, ?, ?, ?)",
          scopeKey,
          requestHash,
          orderId,
          now
        );
      }

      this.ctx.storage.sql.exec(
        `INSERT INTO orders (
          id, customer_id, restaurant_id, items_json, total, status, payment_status,
          dispatch_status, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
          surge_multiplier, eta_seconds, promised_eta_seconds, notes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'PLACED', 'PENDING', 'NOT_READY', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        orderId,
        input.customerId,
        input.restaurantId,
        JSON.stringify(input.items),
        roundedTotal,
        pickup.lat,
        pickup.lng,
        dropoff.lat,
        dropoff.lng,
        surge_multiplier,
        promisedEta,
        promisedEta,
        input.notes ?? null,
        now,
        now
      );

      this.recordEvent(
        orderId,
        "ORDER_PLACED",
        input.customerId,
        "customer",
        { total: roundedTotal, surge_multiplier, item_count: input.items.length },
        now
      );
    });

    const created = this.ctx.storage.sql
      .exec<OrderRecord>("SELECT * FROM orders WHERE id = ?", orderId)
      .one();
    const dto = this.toOrderDTO(created);

    this.ctx.waitUntil(
      this.publishOrderEvent({
        type: "snapshot",
        order_id: orderId,
        timestamp: now,
        data: dto as unknown as Record<string, unknown>
      })
    );

    return { order: dto, replayed: false };
  }

  async getOrder(orderId: string): Promise<OrderDTO | null> {
    const row = this.ctx.storage.sql
      .exec<OrderRecord>("SELECT * FROM orders WHERE id = ?", orderId)
      .toArray()[0];
    if (!row) return null;
    return this.toOrderDTO(row);
  }

  async listOrders(filter: {
    actorId: string;
    role: Role;
    status?: string;
    limit?: number;
  }): Promise<OrderDTO[]> {
    const limit = Math.min(100, Math.max(1, filter.limit ?? 50));
    const conditions: string[] = [];
    const args: (string | number)[] = [];

    if (filter.role === "customer") {
      conditions.push("customer_id = ?");
      args.push(filter.actorId);
    } else if (filter.role === "restaurant") {
      conditions.push("restaurant_id = ?");
      args.push(filter.actorId);
    } else if (filter.role === "rider") {
      conditions.push("assigned_rider_id = ?");
      args.push(filter.actorId);
    }

    if (filter.status) {
      conditions.push("status = ?");
      args.push(filter.status);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    args.push(limit);
    const rows = this.ctx.storage.sql
      .exec<OrderRecord>(
        `SELECT * FROM orders ${where} ORDER BY created_at DESC LIMIT ?`,
        ...args
      )
      .toArray();
    return rows.map((r) => this.toOrderDTO(r));
  }

  async transitionOrderStatus(input: {
    orderId: string;
    nextStatus: OrderStatus;
    actorId: string;
    actorRole: Role;
    reason?: string;
  }): Promise<{ order: OrderDTO; dispatchEnqueued: boolean }> {
    const now = Date.now();
    let dispatchEnqueued = false;
    let releasedRiderId: string | null = null;

    this.ctx.storage.transactionSync(() => {
      const order = this.ctx.storage.sql
        .exec<OrderRecord>("SELECT * FROM orders WHERE id = ?", input.orderId)
        .toArray()[0];
      if (!order) {
        throwRpcError(404, "ORDER_NOT_FOUND", `Order '${input.orderId}' not found`);
      }

      // Ownership checks (non-admin)
      if (input.actorRole === "customer" && order.customer_id !== input.actorId) {
        throwRpcError(403, "FORBIDDEN", "You do not own this order");
      }
      if (input.actorRole === "restaurant" && order.restaurant_id !== input.actorId) {
        throwRpcError(403, "FORBIDDEN", "This order belongs to a different restaurant");
      }
      if (input.actorRole === "rider" && order.assigned_rider_id !== input.actorId) {
        throwRpcError(403, "FORBIDDEN", "You are not the assigned rider for this order");
      }

      const check = checkTransition({
        from: order.status,
        to: input.nextStatus,
        role: input.actorRole,
        paymentStatus: order.payment_status
      });
      if (!check.allowed) {
        const statusCode = check.code === "FORBIDDEN" ? 403 : 409;
        throwRpcError(statusCode, check.code ?? "INVALID_TRANSITION", check.message ?? "Illegal transition");
      }

      if (input.nextStatus === "PICKED_UP" && !order.assigned_rider_id) {
        throwRpcError(409, "NO_RIDER_ASSIGNED", "Cannot mark order PICKED_UP before a rider is assigned");
      }

      let dispatchStatus = order.dispatch_status;
      const timestampCols: string[] = [];
      const extraArgs: (string | number | null)[] = [];

      if (input.nextStatus === "ACCEPTED") {
        timestampCols.push("accepted_at = ?");
        extraArgs.push(now);
      } else if (input.nextStatus === "READY") {
        timestampCols.push("ready_at = ?");
        extraArgs.push(now);
        dispatchStatus = "QUEUED";
        dispatchEnqueued = true;
      } else if (input.nextStatus === "PICKED_UP") {
        timestampCols.push("picked_up_at = ?");
        extraArgs.push(now);
      } else if (input.nextStatus === "DELIVERED") {
        timestampCols.push("delivered_at = ?");
        extraArgs.push(now);
        if (order.assigned_rider_id) {
          releasedRiderId = order.assigned_rider_id;
          this.ctx.storage.sql.exec(
            "UPDATE riders SET active_orders = MAX(0, active_orders - 1) WHERE id = ?",
            order.assigned_rider_id
          );
        }
      } else if (input.nextStatus === "CANCELLED") {
        timestampCols.push("cancelled_at = ?");
        extraArgs.push(now);
        dispatchStatus = "CANCELLED";
        // Supersede pending offers
        this.ctx.storage.sql.exec(
          "UPDATE rider_offers SET status = 'SUPERSEDED', responded_at = ? WHERE order_id = ? AND status = 'PENDING'",
          now,
          order.id
        );
        if (order.assigned_rider_id) {
          releasedRiderId = order.assigned_rider_id;
          this.ctx.storage.sql.exec(
            "UPDATE riders SET active_orders = MAX(0, active_orders - 1) WHERE id = ?",
            order.assigned_rider_id
          );
        }
      }

      const riderLocation = order.assigned_rider_id
        ? this.hotRiders.get(order.assigned_rider_id) ?? null
        : null;
      const eta = estimateEtaSeconds({
        status: input.nextStatus,
        pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
        dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
        riderLocation,
        surgeMultiplier: order.surge_multiplier
      });

      const setClause = [
        "status = ?",
        "dispatch_status = ?",
        "eta_seconds = ?",
        "updated_at = ?",
        ...timestampCols
      ].join(", ");

      this.ctx.storage.sql.exec(
        `UPDATE orders SET ${setClause} WHERE id = ? AND status = ?`,
        input.nextStatus,
        dispatchStatus,
        eta,
        now,
        ...extraArgs,
        order.id,
        order.status
      );

      if (dispatchEnqueued) {
        // NEVER dispatch inside the HTTP request! Enqueue async job.
        this.enqueueDispatchJob(order.id, 1, "ORDER_READY", now + 50);
      }

      this.recordEvent(
        order.id,
        `STATUS_${input.nextStatus}`,
        input.actorId,
        input.actorRole,
        {
          from: order.status,
          to: input.nextStatus,
          reason: input.reason ?? null,
          dispatch_enqueued: dispatchEnqueued
        },
        now
      );
    });

    if (releasedRiderId) {
      const hot = this.hotRiders.get(releasedRiderId);
      if (hot) {
        hot.active_orders = Math.max(0, hot.active_orders - 1);
      }
      // Wake waiting orders immediately since a rider slot opened up!
      this.requeueWaitingOrders(now + 40);
      this.ctx.waitUntil(this.scheduleAlarmSoon(now + 40));
    }

    if (dispatchEnqueued) {
      if (this.env.DISPATCH_QUEUE) {
        this.ctx.waitUntil(
          this.env.DISPATCH_QUEUE.send({
            order_id: input.orderId,
            attempt: 1,
            reason: "ORDER_READY",
            city_id: this.env.DEFAULT_CITY_ID ?? "default"
          })
        );
      }
      // Always ensure DO alarm picks up transactional outbox job promptly
      this.ctx.waitUntil(this.scheduleAlarmSoon(now + 50));
    }

    const updated = this.ctx.storage.sql
      .exec<OrderRecord>("SELECT * FROM orders WHERE id = ?", input.orderId)
      .one();
    const dto = this.toOrderDTO(updated);

    this.ctx.waitUntil(
      this.publishOrderEvent({
        type: "status",
        order_id: dto.id,
        timestamp: now,
        data: {
          status: dto.status,
          payment_status: dto.payment_status,
          dispatch_status: dto.dispatch_status,
          assigned_rider_id: dto.assigned_rider_id,
          rider_id: dto.assigned_rider_id,
          eta_seconds: dto.eta_seconds,
          rider_location: dto.rider_location
        }
      })
    );

    return { order: dto, dispatchEnqueued };
  }

  // ==================== PAYMENTS WEBHOOK ====================

  async processPaymentWebhook(input: {
    eventId: string;
    eventType: string;
    orderId: string;
    amount: number;
    rawPayload: string;
  }): Promise<{
    received: true;
    duplicate: boolean;
    ignored?: boolean;
    order_id: string;
    payment_status?: string;
  }> {
    const now = Date.now();
    let result: {
      received: true;
      duplicate: boolean;
      ignored?: boolean;
      order_id: string;
      payment_status?: string;
    } = { received: true, duplicate: false, order_id: input.orderId };

    let shouldPublish = false;

    this.ctx.storage.transactionSync(() => {
      // Idempotency check by provider event id
      const already = this.ctx.storage.sql
        .exec<{ event_id: string }>(
          "SELECT event_id FROM processed_webhooks WHERE event_id = ?",
          input.eventId
        )
        .toArray()[0];
      if (already) {
        result = { received: true, duplicate: true, order_id: input.orderId };
        return;
      }

      if (input.eventType !== "payment.succeeded" && input.eventType !== "payment.failed") {
        this.ctx.storage.sql.exec(
          "INSERT INTO processed_webhooks (event_id, event_type, order_id, payload_json, processed_at) VALUES (?, ?, ?, ?, ?)",
          input.eventId,
          input.eventType,
          input.orderId,
          input.rawPayload,
          now
        );
        result = { received: true, duplicate: false, ignored: true, order_id: input.orderId };
        return;
      }

      const order = this.ctx.storage.sql
        .exec<OrderRecord>("SELECT * FROM orders WHERE id = ?", input.orderId)
        .toArray()[0];
      if (!order) {
        throwRpcError(404, "ORDER_NOT_FOUND", `Order '${input.orderId}' not found`);
      }

      if (input.eventType === "payment.succeeded") {
        if (Math.abs(input.amount - order.total) > 0.01) {
          throwRpcError(
            422,
            "AMOUNT_MISMATCH",
            `Payment amount ${input.amount} does not match order total ${order.total}`,
            { expected: order.total, received: input.amount }
          );
        }

        this.ctx.storage.sql.exec(
          `UPDATE orders SET payment_status = 'PAID', payment_id = ?, paid_at = ?, updated_at = ?
           WHERE id = ?`,
          input.eventId,
          now,
          now,
          order.id
        );
        this.recordEvent(
          order.id,
          "PAYMENT_SUCCEEDED",
          "payment_provider",
          "admin",
          { payment_id: input.eventId, amount: input.amount },
          now
        );
        result = {
          received: true,
          duplicate: false,
          order_id: order.id,
          payment_status: "PAID"
        };
      } else {
        this.ctx.storage.sql.exec(
          `UPDATE orders SET payment_status = 'FAILED', payment_id = ?, updated_at = ?
           WHERE id = ? AND payment_status != 'PAID'`,
          input.eventId,
          now,
          order.id
        );
        this.recordEvent(
          order.id,
          "PAYMENT_FAILED",
          "payment_provider",
          "admin",
          { payment_id: input.eventId, amount: input.amount },
          now
        );
        result = {
          received: true,
          duplicate: false,
          order_id: order.id,
          payment_status: "FAILED"
        };
      }

      this.ctx.storage.sql.exec(
        "INSERT INTO processed_webhooks (event_id, event_type, order_id, payload_json, processed_at) VALUES (?, ?, ?, ?, ?)",
        input.eventId,
        input.eventType,
        order.id,
        input.rawPayload,
        now
      );
      shouldPublish = true;
    });

    if (shouldPublish) {
      this.ctx.waitUntil(
        this.publishOrderEvent({
          type: "payment",
          order_id: input.orderId,
          timestamp: now,
          data: {
            payment_status: result.payment_status,
            paid: result.payment_status === "PAID",
            payment_id: input.eventId
          }
        })
      );
    }

    return result;
  }

  // ==================== LOCATION INGESTION ====================

  async ingestRiderLocation(input: {
    riderId: string;
    lat: number;
    lng: number;
    heading?: number | null;
    speed_kmh?: number | null;
    online?: boolean;
  }): Promise<{
    rider_id: string;
    lat: number;
    lng: number;
    online: boolean;
    last_seen_at: number;
    persisted: boolean;
    broadcast_orders: number;
  }> {
    const now = Date.now();
    let rider = this.hotRiders.get(input.riderId);

    if (!rider) {
      const dbRow = this.ctx.storage.sql
        .exec<RiderRecord>("SELECT * FROM riders WHERE id = ?", input.riderId)
        .toArray()[0];
      if (!dbRow) {
        const actor = this.ctx.storage.sql
          .exec<ActorRecord>(
            "SELECT * FROM actors WHERE id = ? AND role = 'rider'",
            input.riderId
          )
          .toArray()[0];
        if (!actor) {
          throwRpcError(404, "RIDER_NOT_FOUND", `Rider '${input.riderId}' not found`);
        }
        this.ctx.storage.sql.exec(
          `INSERT INTO riders (id, name, capacity, active_orders, online, lat, lng, speed_kmh, last_seen_at, last_persisted_at)
           VALUES (?, ?, ?, 0, 1, ?, ?, 22, ?, ?)`,
          actor.id,
          actor.name,
          Math.max(1, actor.capacity || 2),
          input.lat,
          input.lng,
          now,
          now
        );
        rider = {
          id: actor.id,
          lat: input.lat,
          lng: input.lng,
          heading: input.heading ?? null,
          speed_kmh: input.speed_kmh ?? 22,
          online: input.online ?? true,
          capacity: Math.max(1, actor.capacity || 2),
          active_orders: 0,
          last_seen_at: now,
          last_persisted_at: now,
          last_persisted_lat: input.lat,
          last_persisted_lng: input.lng,
          cellKey: cellKeyForLatLng(input.lat, input.lng)
        };
      } else {
        rider = {
          id: dbRow.id,
          lat: dbRow.lat,
          lng: dbRow.lng,
          heading: dbRow.heading,
          speed_kmh: dbRow.speed_kmh,
          online: dbRow.online === 1,
          capacity: dbRow.capacity,
          active_orders: dbRow.active_orders,
          last_seen_at: dbRow.last_seen_at,
          last_persisted_at: dbRow.last_persisted_at,
          last_persisted_lat: dbRow.lat,
          last_persisted_lng: dbRow.lng,
          cellKey: cellKeyForLatLng(dbRow.lat, dbRow.lng)
        };
      }
    }

    const wasOffline = !rider.online || now - rider.last_seen_at > this.offlineMs;
    const nextOnline = input.online ?? true;
    const movedKm = haversineKm(
      { lat: rider.last_persisted_lat, lng: rider.last_persisted_lng },
      { lat: input.lat, lng: input.lng }
    );
    const shouldPersist =
      wasOffline !== !nextOnline ||
      wasOffline ||
      rider.last_persisted_at === 0 ||
      movedKm >= WRITE_BEHIND_MOVE_KM ||
      now - rider.last_persisted_at >= WRITE_BEHIND_INTERVAL_MS;

    const speedKmh = input.speed_kmh ?? rider.speed_kmh ?? 22;
    const heading = input.heading ?? rider.heading ?? null;

    this.upsertHotRider({
      id: rider.id,
      lat: input.lat,
      lng: input.lng,
      heading,
      speed_kmh: speedKmh,
      online: nextOnline,
      capacity: rider.capacity,
      active_orders: rider.active_orders,
      last_seen_at: now,
      last_persisted_at: shouldPersist ? now : rider.last_persisted_at,
      last_persisted_lat: shouldPersist ? input.lat : rider.last_persisted_lat,
      last_persisted_lng: shouldPersist ? input.lng : rider.last_persisted_lng
    });

    if (shouldPersist) {
      this.ctx.storage.sql.exec(
        `UPDATE riders
         SET lat = ?, lng = ?, heading = ?, speed_kmh = ?, online = ?, last_seen_at = ?, last_persisted_at = ?
         WHERE id = ?`,
        input.lat,
        input.lng,
        heading,
        speedKmh,
        nextOnline ? 1 : 0,
        now,
        now,
        rider.id
      );
    }

    // If rider just came online, wake any waiting orders
    if (wasOffline && nextOnline) {
      this.requeueWaitingOrders(now + 40);
      this.ctx.waitUntil(this.scheduleAlarmSoon(now + 40));
    }

    // Broadcast live location & recalculated ETA to any active orders assigned to this rider
    let broadcastCount = 0;
    if (rider.active_orders > 0) {
      const activeOrders = this.ctx.storage.sql
        .exec<OrderRecord>(
          "SELECT * FROM orders WHERE assigned_rider_id = ? AND status IN ('READY', 'PICKED_UP')",
          rider.id
        )
        .toArray();
      broadcastCount = activeOrders.length;
      for (const order of activeOrders) {
        const eta = estimateEtaSeconds({
          status: order.status,
          pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
          dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
          riderLocation: { lat: input.lat, lng: input.lng, speed_kmh: speedKmh },
          surgeMultiplier: order.surge_multiplier
        });
        this.ctx.waitUntil(
          this.publishOrderEvent({
            type: "location",
            order_id: order.id,
            timestamp: now,
            data: {
              rider_id: rider.id,
              rider_location: {
                lat: input.lat,
                lng: input.lng,
                heading,
                speed_kmh: speedKmh,
                online: nextOnline,
                last_seen_at: now
              },
              eta_seconds: eta
            }
          })
        );
      }
    }

    if (nextOnline) {
      // Ensure periodic offline sweep alarm is scheduled
      this.ctx.waitUntil(this.scheduleAlarmSoon(now + this.offlineMs + 1000));
    }

    return {
      rider_id: rider.id,
      lat: input.lat,
      lng: input.lng,
      online: nextOnline,
      last_seen_at: now,
      persisted: shouldPersist,
      broadcast_orders: broadcastCount
    };
  }

  async getRider(riderId: string): Promise<RiderLocationSnapshot | null> {
    const now = Date.now();
    const hot = this.hotRiders.get(riderId);
    if (hot) {
      return {
        id: hot.id,
        lat: hot.lat,
        lng: hot.lng,
        heading: hot.heading,
        speed_kmh: hot.speed_kmh,
        online: hot.online && now - hot.last_seen_at <= this.offlineMs,
        last_seen_at: hot.last_seen_at,
        capacity: hot.capacity,
        active_orders: hot.active_orders
      };
    }
    const row = this.ctx.storage.sql
      .exec<RiderRecord>("SELECT * FROM riders WHERE id = ?", riderId)
      .toArray()[0];
    if (!row) return null;
    return {
      id: row.id,
      lat: row.lat,
      lng: row.lng,
      heading: row.heading,
      speed_kmh: row.speed_kmh,
      online: row.online === 1 && now - row.last_seen_at <= this.offlineMs,
      last_seen_at: row.last_seen_at,
      capacity: row.capacity,
      active_orders: row.active_orders
    };
  }

  async findNearbyRiders(
    center: LatLng,
    radiusKm = 5
  ): Promise<Array<RiderLocationSnapshot & { distance_km: number }>> {
    const now = Date.now();
    return this.queryNearbyHotRiders(center, radiusKm, now)
      .map((r) => ({ ...r, distance_km: round3(haversineKm(center, r)) }))
      .sort((a, b) => a.distance_km - b.distance_km);
  }

  // ==================== OFFERS & ATOMIC ACCEPT ====================

  async getRiderOffers(riderId: string): Promise<OfferDTO[]> {
    const now = Date.now();
    // Join with order coords so rider UI/tests get pickup & dropoff too
    const rows = this.ctx.storage.sql
      .exec<
        RiderOfferRecord & {
          pickup_lat: number;
          pickup_lng: number;
          dropoff_lat: number;
          dropoff_lng: number;
        }
      >(
        `SELECT ro.*, o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng
         FROM rider_offers ro
         JOIN orders o ON o.id = ro.order_id
         WHERE ro.rider_id = ? AND ro.status = 'PENDING' AND ro.expires_at > ?
         ORDER BY ro.created_at ASC`,
        riderId,
        now
      )
      .toArray();

    return rows.map((r) => ({
      offer_id: r.id,
      id: r.id,
      order_id: r.order_id,
      rider_id: r.rider_id,
      status: r.status,
      distance_km: r.distance_km,
      is_batched: r.is_batched === 1,
      batch_order_id: r.batch_order_id,
      detour_km: r.detour_km,
      surge_multiplier: r.surge_multiplier,
      attempt: r.attempt,
      created_at: r.created_at,
      expires_at: r.expires_at,
      pickup: { lat: r.pickup_lat, lng: r.pickup_lng },
      dropoff: { lat: r.dropoff_lat, lng: r.dropoff_lng }
    }));
  }

  async acceptOffer(input: {
    riderId: string;
    offerId: string;
    actorId: string;
    actorRole: Role;
  }): Promise<{ order: OrderDTO; offer: { offer_id: string; order_id: string; status: "ACCEPTED" } }> {
    const now = Date.now();
    let expiredOfferOrderId: string | null = null;
    let expiredOfferAttempt = 1;
    let acceptedOrderId = "";

    // Atomic single-threaded SQLite transaction: guarantees zero double-assignment
    // and strict rider capacity enforcement.
    this.ctx.storage.transactionSync(() => {
      const offer = this.ctx.storage.sql
        .exec<RiderOfferRecord>("SELECT * FROM rider_offers WHERE id = ?", input.offerId)
        .toArray()[0];

      if (!offer) {
        throwRpcError(404, "OFFER_NOT_FOUND", `Offer '${input.offerId}' not found`);
      }
      if (offer.rider_id !== input.riderId) {
        throwRpcError(403, "FORBIDDEN", "Offer does not belong to this rider");
      }
      if (input.actorRole !== "admin" && input.actorId !== input.riderId) {
        throwRpcError(403, "FORBIDDEN", "Cannot accept another rider's offer");
      }
      if (offer.status === "EXPIRED") {
        throwRpcError(409, "OFFER_EXPIRED", "Offer has expired and was reassigned");
      }
      if (offer.status === "ACCEPTED") {
        throwRpcError(409, "OFFER_ALREADY_ACCEPTED", "Offer was already accepted");
      }
      if (offer.status !== "PENDING") {
        throwRpcError(409, "OFFER_NOT_PENDING", `Offer is no longer pending (status: ${offer.status})`);
      }

      // Guard late accepts even if alarm hasn't executed yet
      if (offer.expires_at <= now) {
        this.ctx.storage.sql.exec(
          "UPDATE rider_offers SET status = 'EXPIRED', responded_at = ? WHERE id = ? AND status = 'PENDING'",
          now,
          offer.id
        );
        expiredOfferOrderId = offer.order_id;
        expiredOfferAttempt = offer.attempt + 1;
        this.enqueueDispatchJob(offer.order_id, expiredOfferAttempt, "OFFER_EXPIRED_ON_ACCEPT", now + 20);
        this.recordEvent(
          offer.order_id,
          "OFFER_EXPIRED",
          offer.rider_id,
          "rider",
          { offer_id: offer.id, late_accept: true },
          now
        );
        return;
      }

      // Ensure rider is still online (not silent > 60s)
      const hot = this.hotRiders.get(input.riderId);
      const riderRow = this.ctx.storage.sql
        .exec<RiderRecord>("SELECT * FROM riders WHERE id = ?", input.riderId)
        .toArray()[0];
      if (!riderRow) {
        throwRpcError(404, "RIDER_NOT_FOUND", `Rider '${input.riderId}' not found`);
      }
      const latestSeen = Math.max(hot?.last_seen_at ?? 0, riderRow.last_seen_at);
      if (now - latestSeen > this.offlineMs || (hot && !hot.online)) {
        throwRpcError(409, "RIDER_OFFLINE", "Rider is offline; send a location ping first");
      }

      // Conditional update #1: Claim offer
      const claimedOffer = this.ctx.storage.sql
        .exec<{ id: string }>(
          "UPDATE rider_offers SET status = 'ACCEPTED', responded_at = ? WHERE id = ? AND status = 'PENDING' AND expires_at > ? RETURNING id",
          now,
          offer.id,
          now
        )
        .toArray();
      if (claimedOffer.length === 0) {
        throwRpcError(409, "OFFER_EXPIRED", "Offer could not be claimed");
      }

      // Conditional update #2: Reserve rider capacity (never exceed capacity)
      const reservedRider = this.ctx.storage.sql
        .exec<{ active_orders: number; capacity: number }>(
          "UPDATE riders SET active_orders = active_orders + 1 WHERE id = ? AND active_orders < capacity RETURNING active_orders, capacity",
          input.riderId
        )
        .toArray();
      if (reservedRider.length === 0) {
        throwRpcError(
          409,
          "CAPACITY_EXCEEDED",
          `Rider '${input.riderId}' is already at maximum capacity (${riderRow.capacity})`
        );
      }

      // Conditional update #3: Assign order (never assign two riders to one order)
      const orderRow = this.ctx.storage.sql
        .exec<OrderRecord>("SELECT * FROM orders WHERE id = ?", offer.order_id)
        .toArray()[0];
      if (!orderRow) {
        throwRpcError(404, "ORDER_NOT_FOUND", `Order '${offer.order_id}' not found`);
      }
      const riderPos = hot ?? riderRow;
      const eta = estimateEtaSeconds({
        status: "READY",
        pickup: { lat: orderRow.pickup_lat, lng: orderRow.pickup_lng },
        dropoff: { lat: orderRow.dropoff_lat, lng: orderRow.dropoff_lng },
        riderLocation: riderPos,
        surgeMultiplier: orderRow.surge_multiplier
      });

      const assigned = this.ctx.storage.sql
        .exec<{ id: string }>(
          `UPDATE orders
           SET assigned_rider_id = ?, dispatch_status = 'ASSIGNED', batch_order_id = ?,
               assigned_at = ?, eta_seconds = ?, updated_at = ?
           WHERE id = ? AND status = 'READY' AND assigned_rider_id IS NULL
           RETURNING id`,
          input.riderId,
          offer.batch_order_id,
          now,
          eta,
          now,
          offer.order_id
        )
        .toArray();
      if (assigned.length === 0) {
        throwRpcError(
          409,
          "ORDER_ALREADY_ASSIGNED",
          "Order is already assigned to another rider or no longer READY"
        );
      }

      // Supersede any remaining pending offers on the same order
      this.ctx.storage.sql.exec(
        "UPDATE rider_offers SET status = 'SUPERSEDED', responded_at = ? WHERE order_id = ? AND status = 'PENDING' AND id != ?",
        now,
        offer.order_id,
        offer.id
      );

      this.recordEvent(
        offer.order_id,
        "RIDER_ASSIGNED",
        input.riderId,
        "rider",
        {
          offer_id: offer.id,
          distance_km: offer.distance_km,
          is_batched: offer.is_batched === 1,
          batch_order_id: offer.batch_order_id,
          surge_multiplier: offer.surge_multiplier,
          rider_active_orders: reservedRider[0].active_orders,
          rider_capacity: reservedRider[0].capacity
        },
        now
      );

      acceptedOrderId = offer.order_id;
    });

    if (expiredOfferOrderId) {
      await this.scheduleAlarmSoon(now + 20);
      throwRpcError(
        409,
        "OFFER_EXPIRED",
        "Offer exceeded the 30-second acceptance timeout and has been re-queued for the next rider"
      );
    }

    // Keep hot spatial cache in sync with persisted active_orders count
    const riderAfter = this.ctx.storage.sql
      .exec<RiderRecord>("SELECT * FROM riders WHERE id = ?", input.riderId)
      .one();
    const hot = this.hotRiders.get(input.riderId);
    if (hot) {
      hot.active_orders = riderAfter.active_orders;
    }

    const orderAfter = this.ctx.storage.sql
      .exec<OrderRecord>("SELECT * FROM orders WHERE id = ?", acceptedOrderId)
      .one();
    const dto = this.toOrderDTO(orderAfter);

    this.ctx.waitUntil(
      this.publishOrderEvent({
        type: "offer",
        order_id: dto.id,
        timestamp: now,
        data: {
          offer_id: input.offerId,
          status: "ACCEPTED",
          assigned_rider_id: input.riderId,
          rider_id: input.riderId,
          batch_order_id: dto.batch_order_id,
          eta_seconds: dto.eta_seconds,
          rider_location: dto.rider_location
        }
      })
    );

    return {
      order: dto,
      offer: { offer_id: input.offerId, order_id: dto.id, status: "ACCEPTED" }
    };
  }

  // ==================== ASYNC DISPATCH WORKER & ALARM LOOP ====================

  private requeueWaitingOrders(runAt: number): void {
    const waiting = this.ctx.storage.sql
      .exec<{ id: string }>(
        "SELECT id FROM orders WHERE status = 'READY' AND assigned_rider_id IS NULL AND dispatch_status = 'WAITING_RIDER' LIMIT 20"
      )
      .toArray();
    for (const row of waiting) {
      const existingJob = this.ctx.storage.sql
        .exec<{ id: string }>(
          "SELECT id FROM dispatch_jobs WHERE order_id = ? AND status = 'PENDING' LIMIT 1",
          row.id
        )
        .toArray()[0];
      if (!existingJob) {
        this.enqueueDispatchJob(row.id, 1, "RIDER_AVAILABLE", runAt);
      }
    }
  }

  /**
   * Public RPC entrypoint called by Cloudflare Queue consumer (`queue()` in index.ts)
   * or by DO `alarm()` loop.
   */
  async processDispatchJob(orderId: string, attempt: number, reason: string): Promise<void> {
    const now = Date.now();
    this.dispatchSingleOrder(orderId, attempt, reason, now);
    await this.scheduleNextAlarm(now);
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    // 1. Mark silent riders offline (> 60s without ping)
    this.sweepOfflineRiders(now);
    // 2. Expire timed-out offers (> 30s) and re-queue their orders
    this.sweepExpiredOffers(now);
    // 3. Process due async dispatch queue jobs (up to 50 per tick)
    const dueJobs = this.ctx.storage.sql
      .exec<DispatchJobRecord>(
        "SELECT * FROM dispatch_jobs WHERE status = 'PENDING' AND run_at <= ? ORDER BY run_at ASC LIMIT 50",
        now
      )
      .toArray();
    for (const job of dueJobs) {
      this.ctx.storage.sql.exec(
        "UPDATE dispatch_jobs SET status = 'PROCESSING', updated_at = ? WHERE id = ?",
        now,
        job.id
      );
      try {
        this.dispatchSingleOrder(job.order_id, job.attempt, job.reason, now);
        this.ctx.storage.sql.exec(
          "UPDATE dispatch_jobs SET status = 'DONE', updated_at = ? WHERE id = ?",
          now,
          job.id
        );
      } catch (err) {
        this.ctx.storage.sql.exec(
          "UPDATE dispatch_jobs SET status = 'FAILED', last_error = ?, updated_at = ? WHERE id = ?",
          err instanceof Error ? err.message : String(err),
          now,
          job.id
        );
      }
    }
    // 4. Schedule next alarm cleanly
    await this.scheduleNextAlarm(now);
  }

  private sweepOfflineRiders(now: number): void {
    const cutoff = now - this.offlineMs;
    const wentOffline: string[] = [];
    for (const rider of this.hotRiders.values()) {
      if (rider.online && rider.last_seen_at <= cutoff) {
        rider.online = false;
        wentOffline.push(rider.id);
      }
    }
    for (const id of wentOffline) {
      const r = this.hotRiders.get(id);
      if (r) {
        const bucket = this.spatialIndex.get(r.cellKey);
        if (bucket) {
          bucket.delete(id);
          if (bucket.size === 0) this.spatialIndex.delete(r.cellKey);
        }
      }
      this.ctx.storage.sql.exec("UPDATE riders SET online = 0 WHERE id = ?", id);
    }
    // Also clean any DB riders still flagged online past cutoff
    this.ctx.storage.sql.exec(
      "UPDATE riders SET online = 0 WHERE online = 1 AND last_seen_at <= ?",
      cutoff
    );
  }

  private sweepExpiredOffers(now: number): void {
    const expired = this.ctx.storage.sql
      .exec<RiderOfferRecord>(
        "SELECT * FROM rider_offers WHERE status = 'PENDING' AND expires_at <= ?",
        now
      )
      .toArray();

    for (const offer of expired) {
      this.ctx.storage.sql.exec(
        "UPDATE rider_offers SET status = 'EXPIRED', responded_at = ? WHERE id = ? AND status = 'PENDING'",
        now,
        offer.id
      );
      this.recordEvent(
        offer.order_id,
        "OFFER_EXPIRED",
        offer.rider_id,
        "rider",
        { offer_id: offer.id, attempt: offer.attempt },
        now
      );
      this.enqueueDispatchJob(offer.order_id, offer.attempt + 1, "OFFER_EXPIRED", now + 20);
      this.ctx.waitUntil(
        this.publishOrderEvent({
          type: "offer",
          order_id: offer.order_id,
          timestamp: now,
          data: {
            offer_id: offer.id,
            status: "EXPIRED",
            rider_id: offer.rider_id,
            reason: "TIMEOUT_30S"
          }
        })
      );
    }
  }

  private dispatchSingleOrder(
    orderId: string,
    attempt: number,
    _reason: string,
    now: number
  ): void {
    const order = this.ctx.storage.sql
      .exec<OrderRecord>("SELECT * FROM orders WHERE id = ?", orderId)
      .toArray()[0];
    if (!order || order.status !== "READY" || order.assigned_rider_id) {
      return;
    }

    // Already has an unexpired pending offer? Skip duplicate offering.
    const existingPending = this.ctx.storage.sql
      .exec<{ id: string }>(
        "SELECT id FROM rider_offers WHERE order_id = ? AND status = 'PENDING' AND expires_at > ?",
        orderId,
        now
      )
      .toArray()[0];
    if (existingPending) {
      return;
    }

    const pickup: LatLng = { lat: order.pickup_lat, lng: order.pickup_lng };
    const dropoff: LatLng = { lat: order.dropoff_lat, lng: order.dropoff_lng };

    // Build exclusion set of riders who already received/expired an offer for this order
    const priorOffers = this.ctx.storage.sql
      .exec<{ rider_id: string; status: string }>(
        "SELECT rider_id, status FROM rider_offers WHERE order_id = ?",
        orderId
      )
      .toArray();
    const excluded = new Set(priorOffers.map((p) => p.rider_id));

    // Pending offers per rider (for capacity reservation so we don't spam one rider)
    const pendingRows = this.ctx.storage.sql
      .exec<{ rider_id: string; cnt: number }>(
        "SELECT rider_id, COUNT(*) AS cnt FROM rider_offers WHERE status = 'PENDING' AND expires_at > ? GROUP BY rider_id",
        now
      )
      .toArray();
    const pendingByRider = new Map<string, number>();
    for (const r of pendingRows) {
      pendingByRider.set(r.rider_id, r.cnt);
    }

    // Active orders per rider (for route batching)
    const activeRows = this.ctx.storage.sql
      .exec<OrderRecord>(
        "SELECT * FROM orders WHERE assigned_rider_id IS NOT NULL AND status IN ('READY', 'PICKED_UP')"
      )
      .toArray();
    const activeByRider = new Map<string, ActiveOrderSummary[]>();
    for (const ao of activeRows) {
      if (!ao.assigned_rider_id) continue;
      const list = activeByRider.get(ao.assigned_rider_id) ?? [];
      list.push({
        id: ao.id,
        pickup: { lat: ao.pickup_lat, lng: ao.pickup_lng },
        dropoff: { lat: ao.dropoff_lat, lng: ao.dropoff_lng },
        pickedUp: ao.status === "PICKED_UP"
      });
      activeByRider.set(ao.assigned_rider_id, list);
    }

    const { surge_multiplier } = this.getCurrentSurge(now);
    const radii = surge_multiplier >= 1.25 ? [5, 10, 20, 50, 100] : DISPATCH_RADII_KM;

    let chosen = null;
    for (const radiusKm of radii) {
      const nearby = this.queryNearbyHotRiders(pickup, radiusKm, now);
      if (nearby.length === 0) continue;
      const scored = scoreDispatchCandidates({
        pickup,
        dropoff,
        candidates: nearby,
        pendingOffersByRider: pendingByRider,
        activeOrdersByRider: activeByRider,
        excludedRiderIds: excluded,
        surgeMultiplier: surge_multiplier,
        now,
        offlineMs: this.offlineMs
      });
      if (scored.length > 0) {
        chosen = scored[0];
        break;
      }
    }

    if (!chosen) {
      if (attempt >= MAX_DISPATCH_ATTEMPTS) {
        this.ctx.storage.sql.exec(
          "UPDATE orders SET dispatch_status = 'EXHAUSTED', updated_at = ? WHERE id = ?",
          now,
          order.id
        );
        this.recordEvent(
          order.id,
          "DISPATCH_EXHAUSTED",
          "dispatch_worker",
          "admin",
          { attempts: attempt },
          now
        );
        return;
      }

      const backoffMs = Math.min(5000, 1000 * attempt);
      this.ctx.storage.sql.exec(
        "UPDATE orders SET dispatch_status = 'WAITING_RIDER', surge_multiplier = ?, updated_at = ? WHERE id = ?",
        surge_multiplier,
        now,
        order.id
      );
      this.enqueueDispatchJob(order.id, attempt + 1, "RETRY_NO_RIDER", now + backoffMs);
      this.recordEvent(
        order.id,
        "DISPATCH_WAITING_RIDER",
        "dispatch_worker",
        "admin",
        { attempt, retry_in_ms: backoffMs, surge_multiplier },
        now
      );
      return;
    }

    const offerId = generateId("off");
    const expiresAt = now + this.offerTimeoutMs;

    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `INSERT INTO rider_offers (
          id, order_id, rider_id, status, distance_km, score,
          is_batched, batch_order_id, detour_km, surge_multiplier,
          attempt, created_at, expires_at
        ) VALUES (?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        offerId,
        order.id,
        chosen.riderId,
        chosen.distanceKm,
        chosen.score,
        chosen.isBatched ? 1 : 0,
        chosen.batchOrderId,
        chosen.detourKm,
        surge_multiplier,
        attempt,
        now,
        expiresAt
      );
      this.ctx.storage.sql.exec(
        "UPDATE orders SET dispatch_status = 'OFFERED', surge_multiplier = ?, updated_at = ? WHERE id = ? AND assigned_rider_id IS NULL",
        surge_multiplier,
        now,
        order.id
      );
      this.recordEvent(
        order.id,
        "OFFER_CREATED",
        "dispatch_worker",
        "admin",
        {
          offer_id: offerId,
          rider_id: chosen.riderId,
          distance_km: chosen.distanceKm,
          is_batched: chosen.isBatched,
          batch_order_id: chosen.batchOrderId,
          detour_km: chosen.detourKm,
          surge_multiplier,
          expires_at: expiresAt,
          attempt
        },
        now
      );
    });

    this.ctx.waitUntil(
      this.publishOrderEvent({
        type: "offer",
        order_id: order.id,
        timestamp: now,
        data: {
          offer_id: offerId,
          status: "PENDING",
          rider_id: chosen.riderId,
          distance_km: chosen.distanceKm,
          is_batched: chosen.isBatched,
          batch_order_id: chosen.batchOrderId,
          surge_multiplier,
          expires_at: expiresAt
        }
      })
    );
  }

  private async scheduleNextAlarm(now: number): Promise<void> {
    const nextTimes: number[] = [];

    const nextJob = this.ctx.storage.sql
      .exec<{ t: number | null }>(
        "SELECT MIN(run_at) AS t FROM dispatch_jobs WHERE status = 'PENDING'"
      )
      .one();
    if (nextJob.t !== null) nextTimes.push(nextJob.t);

    const nextExpiry = this.ctx.storage.sql
      .exec<{ t: number | null }>(
        "SELECT MIN(expires_at) AS t FROM rider_offers WHERE status = 'PENDING'"
      )
      .one();
    if (nextExpiry.t !== null) nextTimes.push(nextExpiry.t);

    // Next rider offline boundary
    let oldestOnlineSeen = Infinity;
    for (const r of this.hotRiders.values()) {
      if (r.online && r.last_seen_at < oldestOnlineSeen) {
        oldestOnlineSeen = r.last_seen_at;
      }
    }
    if (oldestOnlineSeen < Infinity) {
      nextTimes.push(oldestOnlineSeen + this.offlineMs + 1000);
    }

    if (nextTimes.length > 0) {
      const target = Math.max(now + 25, Math.min(...nextTimes));
      await this.ctx.storage.setAlarm(target);
    }
  }

  // ==================== AI SUPPORT & OPS ANALYTICS ====================

  async getOrderContextForSupport(orderId: string): Promise<{
    order: OrderDTO;
    events: OrderEventRecord[];
    offers: Array<{
      offer_id: string;
      rider_id: string;
      status: string;
      distance_km: number;
      is_batched: boolean;
      attempt: number;
      created_at: number;
      expires_at: number;
    }>;
    delay: DelayClassification;
  } | null> {
    const row = this.ctx.storage.sql
      .exec<OrderRecord>("SELECT * FROM orders WHERE id = ?", orderId)
      .toArray()[0];
    if (!row) return null;

    const events = this.ctx.storage.sql
      .exec<OrderEventRecord>(
        "SELECT * FROM order_events WHERE order_id = ? ORDER BY id ASC",
        orderId
      )
      .toArray();

    const offers = this.ctx.storage.sql
      .exec<RiderOfferRecord>(
        "SELECT * FROM rider_offers WHERE order_id = ? ORDER BY created_at ASC",
        orderId
      )
      .toArray();

    const now = Date.now();
    const riderSnap = row.assigned_rider_id
      ? await this.getRider(row.assigned_rider_id)
      : null;
    const offerStats = {
      total: offers.length,
      expired: offers.filter((o) => o.status === "EXPIRED").length,
      pending: offers.filter((o) => o.status === "PENDING" && o.expires_at > now).length
    };

    const delay = classifyOrderDelay({
      order: row,
      events,
      riderOnline: riderSnap?.online ?? null,
      riderLastSeenAt: riderSnap?.last_seen_at ?? null,
      offerStats,
      now
    });

    return {
      order: this.toOrderDTO(row),
      events,
      offers: offers.map((o) => ({
        offer_id: o.id,
        rider_id: o.rider_id,
        status: o.status,
        distance_km: o.distance_km,
        is_batched: o.is_batched === 1,
        attempt: o.attempt,
        created_at: o.created_at,
        expires_at: o.expires_at
      })),
      delay
    };
  }

  async getOpsMetrics(): Promise<OpsMetrics> {
    const now = Date.now();
    const surge = this.getCurrentSurge(now);
    const statusRows = this.ctx.storage.sql
      .exec<{ status: string; cnt: number }>(
        "SELECT status, COUNT(*) AS cnt FROM orders GROUP BY status"
      )
      .toArray();
    const byStatus: Record<string, number> = {};
    let totalOrders = 0;
    for (const r of statusRows) {
      byStatus[r.status] = r.cnt;
      totalOrders += r.cnt;
    }

    const offerRows = this.ctx.storage.sql
      .exec<{ status: string; cnt: number; batched: number }>(
        "SELECT status, COUNT(*) AS cnt, SUM(is_batched) AS batched FROM rider_offers GROUP BY status"
      )
      .toArray();
    const offersByStatus: Record<string, number> = {};
    let batchedOffers = 0;
    for (const r of offerRows) {
      offersByStatus[r.status] = r.cnt;
      batchedOffers += r.batched ?? 0;
    }

    const pendingJobs = this.ctx.storage.sql
      .exec<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM dispatch_jobs WHERE status = 'PENDING'"
      )
      .one().cnt;

    const webhooks = this.ctx.storage.sql
      .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM processed_webhooks")
      .one().cnt;

    return {
      timestamp: now,
      orders: { total: totalOrders, by_status: byStatus },
      dispatch: {
        pending_jobs: pendingJobs,
        offers_by_status: offersByStatus,
        batched_offers: batchedOffers
      },
      riders: {
        online: surge.online_riders,
        free_slots: surge.free_rider_slots,
        tracked_in_spatial_grid: this.hotRiders.size,
        spatial_cells: this.spatialIndex.size
      },
      surge: {
        multiplier: surge.surge_multiplier,
        unassigned_ready_orders: surge.unassigned_ready_orders,
        free_rider_slots: surge.free_rider_slots
      },
      payments: {
        processed_webhooks: webhooks
      }
    };
  }

  async getOpsDelays(limit = 100): Promise<{
    total_checked: number;
    delayed_count: number;
    by_reason: Record<string, number>;
    delayed_orders: DelayClassification[];
  }> {
    const now = Date.now();
    const rows = this.ctx.storage.sql
      .exec<OrderRecord>(
        "SELECT * FROM orders ORDER BY updated_at DESC LIMIT ?",
        Math.min(200, Math.max(1, limit))
      )
      .toArray();

    const byReason: Record<string, number> = {};
    const delayedOrders: DelayClassification[] = [];

    for (const row of rows) {
      const offers = this.ctx.storage.sql
        .exec<RiderOfferRecord>(
          "SELECT status, expires_at FROM rider_offers WHERE order_id = ?",
          row.id
        )
        .toArray();
      const riderSnap = row.assigned_rider_id
        ? this.hotRiders.get(row.assigned_rider_id)
        : undefined;
      const riderOnline = riderSnap
        ? riderSnap.online && now - riderSnap.last_seen_at <= this.offlineMs
        : null;
      const cls = classifyOrderDelay({
        order: row,
        events: [],
        riderOnline,
        riderLastSeenAt: riderSnap?.last_seen_at ?? null,
        offerStats: {
          total: offers.length,
          expired: offers.filter((o) => o.status === "EXPIRED").length,
          pending: offers.filter((o) => o.status === "PENDING" && o.expires_at > now).length
        },
        now
      });
      byReason[cls.reason_code] = (byReason[cls.reason_code] ?? 0) + 1;
      if (cls.delayed) {
        delayedOrders.push(cls);
      }
    }

    return {
      total_checked: rows.length,
      delayed_count: delayedOrders.length,
      by_reason: byReason,
      delayed_orders: delayedOrders
    };
  }
}
