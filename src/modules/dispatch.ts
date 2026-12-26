import { computeBatchDetourKm, haversineKm, round2, round3 } from "../lib/geo";
import type {
  DelayClassification,
  DelayReasonCode,
  LatLng,
  OrderEventRecord,
  OrderRecord,
  RiderLocationSnapshot
} from "../types";

export const DISPATCH_RADII_KM = [3, 6, 12, 25, 100] as const;

export interface ActiveOrderSummary {
  id: string;
  pickup: LatLng;
  dropoff: LatLng;
  pickedUp: boolean;
}

export interface ScoredCandidate {
  riderId: string;
  distanceKm: number;
  score: number;
  isBatched: boolean;
  batchOrderId: string | null;
  detourKm: number | null;
}

/**
 * Compute zone surge multiplier from demand (unassigned ready orders) vs supply (free rider slots).
 */
export function computeSurgeMultiplier(
  unassignedReadyOrders: number,
  freeRiderSlots: number
): number {
  if (unassignedReadyOrders <= 0) return 1.0;
  if (freeRiderSlots <= 0) return 2.0;
  const ratio = unassignedReadyOrders / freeRiderSlots;
  if (ratio >= 2.0) return 2.0;
  if (ratio >= 1.25) return 1.5;
  if (ratio >= 0.75) return 1.25;
  return 1.0;
}

/**
 * Score eligible riders for an order.
 * Lower score is better. Combines pickup distance, batching efficiency, and surge fairness.
 */
export function scoreDispatchCandidates(params: {
  pickup: LatLng;
  dropoff: LatLng;
  candidates: RiderLocationSnapshot[];
  pendingOffersByRider: Map<string, number>;
  activeOrdersByRider: Map<string, ActiveOrderSummary[]>;
  excludedRiderIds: Set<string>;
  surgeMultiplier: number;
  maxBatchDetourKm?: number;
  now: number;
  offlineMs: number;
}): ScoredCandidate[] {
  const {
    pickup,
    dropoff,
    candidates,
    pendingOffersByRider,
    activeOrdersByRider,
    excludedRiderIds,
    surgeMultiplier,
    maxBatchDetourKm = 2.5,
    now,
    offlineMs
  } = params;

  const scored: ScoredCandidate[] = [];

  for (const rider of candidates) {
    if (!rider.online) continue;
    if (now - rider.last_seen_at > offlineMs) continue;
    if (excludedRiderIds.has(rider.id)) continue;

    const pendingOffers = pendingOffersByRider.get(rider.id) ?? 0;
    const effectiveLoad = rider.active_orders + pendingOffers;
    if (effectiveLoad >= rider.capacity) continue;

    const distanceKm = haversineKm(rider, pickup);
    const activeOrders = activeOrdersByRider.get(rider.id) ?? [];

    let isBatched = false;
    let batchOrderId: string | null = null;
    let detourKm: number | null = null;
    let effectiveScore = distanceKm;

    // Bonus: Route batching up to 2 orders when rider already carries 1 active order
    if (activeOrders.length === 1 && rider.capacity >= 2) {
      const existing = activeOrders[0];
      const computedDetour = computeBatchDetourKm(
        rider,
        existing.pickup,
        existing.dropoff,
        pickup,
        dropoff,
        existing.pickedUp
      );
      if (computedDetour <= maxBatchDetourKm || distanceKm <= 1.2) {
        isBatched = true;
        batchOrderId = existing.id;
        detourKm = round3(computedDetour);
        // Under surge, prefer batching riders on compatible routes slightly more strongly
        const batchDiscount = surgeMultiplier >= 1.25 ? 0.55 : 0.25;
        effectiveScore = distanceKm + computedDetour * 0.45 - batchDiscount;
      } else {
        // Penalize incompatible detour when batching candidate doesn't share route
        effectiveScore = distanceKm + computedDetour * 1.2;
      }
    }

    // Small load-balancing tie-breaker so idle riders are preferred at equal distance
    effectiveScore += effectiveLoad * 0.15;

    scored.push({
      riderId: rider.id,
      distanceKm: round3(distanceKm),
      score: round3(effectiveScore),
      isBatched,
      batchOrderId,
      detourKm
    });
  }

  scored.sort((a, b) => a.score - b.score || a.distanceKm - b.distanceKm);
  return scored;
}

/**
 * Rule-grounded delay reason classifier for Ops & AI Support (M7).
 * Uses only real order timestamps, dispatch offers, and rider telemetry.
 */
export function classifyOrderDelay(params: {
  order: OrderRecord;
  events: OrderEventRecord[];
  riderOnline: boolean | null;
  riderLastSeenAt: number | null;
  offerStats: { total: number; expired: number; pending: number };
  now: number;
}): DelayClassification {
  const { order, riderOnline, riderLastSeenAt, offerStats, now } = params;

  const endTime = order.delivered_at ?? order.cancelled_at ?? now;
  const elapsedSec = Math.max(0, Math.floor((endTime - order.created_at) / 1000));
  const delaySec = Math.max(0, elapsedSec - order.promised_eta_seconds);
  const delayMinutes = round2(delaySec / 60);

  let reasonCode: DelayReasonCode = "ON_TIME";
  let delayed = delaySec > 180; // > 3 min past promised ETA
  let confidence = 0.92;
  let summary = "Order is on track within its promised ETA.";

  const evidence: Record<string, string | number | boolean | null> = {
    elapsed_minutes: round2(elapsedSec / 60),
    promised_minutes: round2(order.promised_eta_seconds / 60),
    delay_minutes: delayMinutes,
    status: order.status,
    payment_status: order.payment_status,
    dispatch_status: order.dispatch_status,
    offers_total: offerStats.total,
    offers_expired: offerStats.expired,
    offers_pending: offerStats.pending,
    rider_online: riderOnline,
    rider_last_seen_seconds_ago:
      riderLastSeenAt !== null ? Math.floor((now - riderLastSeenAt) / 1000) : null
  };

  if (order.status === "CANCELLED") {
    reasonCode = "CANCELLED";
    delayed = false;
    summary = "Order was cancelled before delivery.";
  } else if (order.status === "DELIVERED") {
    if (delaySec > 300) {
      delayed = true;
      const prepMin =
        order.ready_at && order.accepted_at
          ? (order.ready_at - order.accepted_at) / 60_000
          : 0;
      const dispatchMin =
        order.assigned_at && order.ready_at
          ? (order.assigned_at - order.ready_at) / 60_000
          : 0;
      if (dispatchMin >= 5 && offerStats.expired > 0) {
        reasonCode = "RIDER_OFFER_TIMEOUT";
        summary = `Delivered ${delayMinutes} min late due to ${offerStats.expired} expired rider offer(s) during dispatch.`;
      } else if (prepMin >= 18) {
        reasonCode = "RESTAURANT_PREP_DELAY";
        summary = `Delivered ${delayMinutes} min late due to extended restaurant preparation (${round2(prepMin)} min).`;
      } else {
        reasonCode = "TRANSIT_DELAY";
        summary = `Delivered ${delayMinutes} min late due to longer transit time.`;
      }
      evidence.prep_minutes = round2(prepMin);
      evidence.dispatch_wait_minutes = round2(dispatchMin);
    } else {
      reasonCode = "DELIVERED";
      delayed = false;
      summary = "Order was delivered on time.";
    }
  } else if (order.status === "PLACED" && order.payment_status !== "PAID") {
    const waitingMin = round2((now - order.created_at) / 60_000);
    if (waitingMin >= 2) {
      reasonCode = "PAYMENT_PENDING";
      delayed = true;
      summary = `Order has been awaiting payment confirmation for ${waitingMin} min.`;
    }
  } else if (order.status === "PLACED" && order.payment_status === "PAID") {
    const waitingMin = round2((now - (order.paid_at ?? order.created_at)) / 60_000);
    if (waitingMin >= 3) {
      reasonCode = "RESTAURANT_ACCEPT_DELAY";
      delayed = true;
      summary = `Paid order has been waiting ${waitingMin} min for restaurant acceptance.`;
    }
  } else if (order.status === "ACCEPTED") {
    const prepMin = round2((now - (order.accepted_at ?? order.created_at)) / 60_000);
    if (prepMin >= 15) {
      reasonCode = "RESTAURANT_PREP_DELAY";
      delayed = true;
      summary = `Restaurant has been preparing this order for ${prepMin} min.`;
    }
    evidence.prep_minutes = prepMin;
  } else if (order.status === "READY") {
    const readyWaitMin = round2((now - (order.ready_at ?? order.created_at)) / 60_000);
    evidence.ready_wait_minutes = readyWaitMin;

    if (!order.assigned_rider_id) {
      if (offerStats.expired > 0) {
        reasonCode = "RIDER_OFFER_TIMEOUT";
        delayed = true;
        confidence = 0.95;
        summary = `${offerStats.expired} rider offer(s) timed out while waiting for acceptance (${readyWaitMin} min since ready).`;
      } else if (
        order.dispatch_status === "WAITING_RIDER" ||
        order.dispatch_status === "EXHAUSTED"
      ) {
        reasonCode = "NO_RIDER_AVAILABLE";
        delayed = true;
        confidence = 0.96;
        summary = `No free rider is currently available in range (${readyWaitMin} min since ready).`;
      } else if (readyWaitMin >= 2) {
        reasonCode = "NO_RIDER_AVAILABLE";
        delayed = true;
        confidence = 0.8;
        summary = `Order has been ready for ${readyWaitMin} min while dispatch searches for a rider.`;
      }
    } else if (riderOnline === false) {
      reasonCode = "RIDER_OFFLINE";
      delayed = true;
      confidence = 0.94;
      summary = "Assigned rider went offline (no location ping for >60s).";
    } else if (readyWaitMin >= 5) {
      reasonCode = "PICKUP_DELAY";
      delayed = true;
      confidence = 0.88;
      summary = `Assigned rider has not picked up the ready order after ${readyWaitMin} min.`;
    }
  } else if (order.status === "PICKED_UP") {
    const transitMin = round2((now - (order.picked_up_at ?? order.created_at)) / 60_000);
    evidence.transit_minutes = transitMin;
    if (riderOnline === false) {
      reasonCode = "RIDER_OFFLINE";
      delayed = true;
      confidence = 0.95;
      summary = "Rider went offline mid-delivery (silent for >60s).";
    } else if (delaySec > 180 || transitMin >= 25) {
      reasonCode = "TRANSIT_DELAY";
      delayed = true;
      confidence = 0.86;
      summary = `Order has been in transit for ${transitMin} min${delayMinutes > 0 ? ` (${delayMinutes} min past promised ETA)` : ""}.`;
    }
  }

  return {
    order_id: order.id,
    status: order.status,
    reason_code: reasonCode,
    delayed,
    delay_minutes: delayMinutes,
    confidence,
    summary,
    evidence
  };
}
