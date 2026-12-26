import type { CityDispatchDO } from "./durable-objects/city-dispatch";
import type { OrderRoomDO } from "./durable-objects/order-room";

export type Role = "customer" | "restaurant" | "rider" | "admin";

export type OrderStatus =
  | "PLACED"
  | "ACCEPTED"
  | "READY"
  | "PICKED_UP"
  | "DELIVERED"
  | "CANCELLED";

export type PaymentStatus = "PENDING" | "PAID" | "FAILED";

export type DispatchStatus =
  | "NOT_READY"
  | "QUEUED"
  | "OFFERED"
  | "WAITING_RIDER"
  | "ASSIGNED"
  | "EXHAUSTED"
  | "CANCELLED";

export type OfferStatus = "PENDING" | "ACCEPTED" | "EXPIRED" | "DECLINED" | "SUPERSEDED";

export type DelayReasonCode =
  | "ON_TIME"
  | "DELIVERED"
  | "CANCELLED"
  | "PAYMENT_PENDING"
  | "RESTAURANT_ACCEPT_DELAY"
  | "RESTAURANT_PREP_DELAY"
  | "NO_RIDER_AVAILABLE"
  | "RIDER_OFFER_TIMEOUT"
  | "RIDER_OFFLINE"
  | "PICKUP_DELAY"
  | "TRANSIT_DELAY";

export interface LatLng {
  lat: number;
  lng: number;
}

export interface OrderItem {
  name: string;
  price: number;
  qty: number;
}

export interface JwtPayload {
  sub: string;
  role: Role;
  name?: string;
  iat: number;
  exp: number;
}

export interface ActorRecord extends Record<string, SqlStorageValue> {
  id: string;
  role: Role;
  name: string;
  email: string | null;
  password_hash: string | null;
  lat: number | null;
  lng: number | null;
  capacity: number;
  created_at: number;
}

export interface RiderRecord extends Record<string, SqlStorageValue> {
  id: string;
  name: string;
  capacity: number;
  active_orders: number;
  online: number;
  lat: number;
  lng: number;
  heading: number | null;
  speed_kmh: number;
  last_seen_at: number;
  last_persisted_at: number;
}

export interface RiderLocationSnapshot {
  id: string;
  lat: number;
  lng: number;
  heading: number | null;
  speed_kmh: number;
  online: boolean;
  last_seen_at: number;
  capacity: number;
  active_orders: number;
}

export interface OrderRecord extends Record<string, SqlStorageValue> {
  id: string;
  customer_id: string;
  restaurant_id: string;
  items_json: string;
  total: number;
  status: OrderStatus;
  payment_status: PaymentStatus;
  payment_id: string | null;
  dispatch_status: DispatchStatus;
  assigned_rider_id: string | null;
  batch_order_id: string | null;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  surge_multiplier: number;
  eta_seconds: number | null;
  promised_eta_seconds: number;
  notes: string | null;
  created_at: number;
  paid_at: number | null;
  accepted_at: number | null;
  ready_at: number | null;
  assigned_at: number | null;
  picked_up_at: number | null;
  delivered_at: number | null;
  cancelled_at: number | null;
  updated_at: number;
}

export interface OrderEventRecord extends Record<string, SqlStorageValue> {
  id: number;
  order_id: string;
  event_type: string;
  actor_id: string | null;
  actor_role: string | null;
  payload_json: string;
  created_at: number;
}

export interface RiderOfferRecord extends Record<string, SqlStorageValue> {
  id: string;
  order_id: string;
  rider_id: string;
  status: OfferStatus;
  distance_km: number;
  score: number;
  is_batched: number;
  batch_order_id: string | null;
  detour_km: number | null;
  surge_multiplier: number;
  attempt: number;
  created_at: number;
  expires_at: number;
  responded_at: number | null;
}

export interface DispatchJobRecord extends Record<string, SqlStorageValue> {
  id: string;
  order_id: string;
  attempt: number;
  reason: string;
  status: "PENDING" | "PROCESSING" | "DONE" | "FAILED";
  run_at: number;
  created_at: number;
  updated_at: number;
  last_error: string | null;
}

export interface OrderDTO {
  id: string;
  customer_id: string;
  restaurant_id: string;
  items: OrderItem[];
  total: number;
  status: OrderStatus;
  payment_status: PaymentStatus;
  paid: boolean;
  payment_id: string | null;
  dispatch_status: DispatchStatus;
  rider_id: string | null;
  assigned_rider_id: string | null;
  batch_order_id: string | null;
  pickup: LatLng;
  dropoff: LatLng;
  rider_location: {
    lat: number;
    lng: number;
    heading: number | null;
    speed_kmh: number;
    online: boolean;
    last_seen_at: number;
  } | null;
  surge_multiplier: number;
  eta_seconds: number | null;
  promised_eta_seconds: number;
  notes: string | null;
  created_at: number;
  paid_at: number | null;
  accepted_at: number | null;
  ready_at: number | null;
  assigned_at: number | null;
  picked_up_at: number | null;
  delivered_at: number | null;
  cancelled_at: number | null;
  updated_at: number;
}

export interface OfferDTO {
  offer_id: string;
  id: string;
  order_id: string;
  rider_id: string;
  status: OfferStatus;
  distance_km: number;
  is_batched: boolean;
  batch_order_id: string | null;
  detour_km: number | null;
  surge_multiplier: number;
  attempt: number;
  created_at: number;
  expires_at: number;
  pickup: LatLng;
  dropoff: LatLng;
}

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export interface JsonObject {
  [key: string]: JsonValue | undefined;
}

export interface OpsMetrics {
  timestamp: number;
  orders: {
    total: number;
    by_status: Record<string, number>;
  };
  dispatch: {
    pending_jobs: number;
    offers_by_status: Record<string, number>;
    batched_offers: number;
  };
  riders: {
    online: number;
    free_slots: number;
    tracked_in_spatial_grid: number;
    spatial_cells: number;
  };
  surge: {
    multiplier: number;
    unassigned_ready_orders: number;
    free_rider_slots: number;
  };
  payments: {
    processed_webhooks: number;
  };
}

export interface DelayClassification {
  order_id: string;
  status: OrderStatus;
  reason_code: DelayReasonCode;
  delayed: boolean;
  delay_minutes: number;
  confidence: number;
  summary: string;
  evidence: Record<string, JsonPrimitive>;
}

export interface TrackingEvent {
  type: "snapshot" | "status" | "location" | "eta" | "offer" | "payment" | "heartbeat";
  order_id: string;
  timestamp: number;
  data: Record<string, unknown>;
}

export interface DispatchQueueMessage {
  order_id: string;
  attempt: number;
  reason: string;
  city_id: string;
}

export interface Env {
  CITY_DISPATCH: DurableObjectNamespace<CityDispatchDO>;
  ORDER_ROOM: DurableObjectNamespace<OrderRoomDO>;
  AI?: Ai;
  DISPATCH_QUEUE?: Queue<DispatchQueueMessage>;
  JWT_SECRET: string;
  PAYMENT_WEBHOOK_SECRET: string;
  ENVIRONMENT?: string;
  ENABLE_EVAL_ACTORS?: string;
  OFFER_TIMEOUT_MS?: string;
  RIDER_OFFLINE_MS?: string;
  WEBHOOK_TOLERANCE_SECONDS?: string;
  DEFAULT_CITY_ID?: string;
  AI_MODEL?: string;
}

export interface AppVariables {
  auth: JwtPayload | null;
  requestId: string;
}
