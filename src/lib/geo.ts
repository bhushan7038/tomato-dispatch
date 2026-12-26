import type { LatLng, OrderStatus } from "../types";

const EARTH_RADIUS_KM = 6371;
const DEG_TO_RAD = Math.PI / 180;

/** Grid cell size in degrees (~1.11 km latitude). Used for O(k) nearby rider lookup. */
export const GRID_CELL_DEG = 0.01;

export function haversineKm(a: LatLng, b: LatLng): number {
  const dLat = (b.lat - a.lat) * DEG_TO_RAD;
  const dLng = (b.lng - a.lng) * DEG_TO_RAD;
  const lat1 = a.lat * DEG_TO_RAD;
  const lat2 = b.lat * DEG_TO_RAD;
  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h =
    sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function gridCellCoords(lat: number, lng: number): { cx: number; cy: number } {
  return {
    cx: Math.floor(lat / GRID_CELL_DEG),
    cy: Math.floor(lng / GRID_CELL_DEG)
  };
}

export function gridCellKey(cx: number, cy: number): string {
  return `${cx}:${cy}`;
}

export function cellKeyForLatLng(lat: number, lng: number): string {
  const { cx, cy } = gridCellCoords(lat, lng);
  return gridCellKey(cx, cy);
}

/**
 * Compute extra detour km if a rider currently carrying order A picks up and drops off order B.
 */
export function computeBatchDetourKm(
  riderPos: LatLng,
  activePickup: LatLng,
  activeDropoff: LatLng,
  newPickup: LatLng,
  newDropoff: LatLng,
  activePickedUp: boolean
): number {
  const soloKm = activePickedUp
    ? haversineKm(riderPos, activeDropoff)
    : haversineKm(riderPos, activePickup) + haversineKm(activePickup, activeDropoff);

  // Best feasible sequence for 2 orders
  const candidateA = activePickedUp
    ? haversineKm(riderPos, newPickup) +
      haversineKm(newPickup, activeDropoff) +
      haversineKm(activeDropoff, newDropoff)
    : haversineKm(riderPos, activePickup) +
      haversineKm(activePickup, newPickup) +
      haversineKm(newPickup, activeDropoff) +
      haversineKm(activeDropoff, newDropoff);

  const candidateB = activePickedUp
    ? haversineKm(riderPos, activeDropoff) +
      haversineKm(activeDropoff, newPickup) +
      haversineKm(newPickup, newDropoff)
    : haversineKm(riderPos, newPickup) +
      haversineKm(newPickup, activePickup) +
      haversineKm(activePickup, newDropoff) +
      haversineKm(newDropoff, activeDropoff);

  const soloNewKm = haversineKm(newPickup, newDropoff);
  const batchedKm = Math.min(candidateA, candidateB);
  // Extra distance compared to serving active order alone
  return Math.max(0, Math.min(batchedKm - soloKm, batchedKm - soloNewKm));
}

export interface EtaInput {
  status: OrderStatus;
  pickup: LatLng;
  dropoff: LatLng;
  riderLocation: { lat: number; lng: number; speed_kmh?: number | null } | null;
  surgeMultiplier?: number;
}

/**
 * Estimate remaining delivery ETA in seconds using haversine distance × urban road factor (1.3×).
 * Clamps rider speed to realistic city range [12, 40] km/h (default 22 km/h).
 */
export function estimateEtaSeconds(input: EtaInput): number | null {
  const { status, pickup, dropoff, riderLocation, surgeMultiplier = 1 } = input;
  if (status === "DELIVERED") return 0;
  if (status === "CANCELLED") return null;

  const roadFactor = 1.3;
  const rawSpeed = riderLocation?.speed_kmh ?? 22;
  const speedKmh = Math.min(40, Math.max(12, rawSpeed > 0 ? rawSpeed : 22));
  const trafficFactor = surgeMultiplier > 1 ? 1 + (surgeMultiplier - 1) * 0.25 : 1;

  const travelSeconds = (km: number): number =>
    Math.round(((km * roadFactor) / speedKmh) * 3600 * trafficFactor);

  const tripKm = haversineKm(pickup, dropoff);

  if (status === "PLACED") {
    return 180 + 600 + travelSeconds(tripKm); // accept + prep + delivery
  }
  if (status === "ACCEPTED") {
    return 480 + travelSeconds(tripKm); // remaining prep + delivery
  }
  if (status === "READY") {
    const toPickup = riderLocation
      ? travelSeconds(haversineKm(riderLocation, pickup))
      : 240; // avg pickup arrival estimate while finding rider
    const pickupDwell = 120; // handoff buffer
    return Math.max(60, toPickup + pickupDwell + travelSeconds(tripKm));
  }
  if (status === "PICKED_UP") {
    const toDropoff = riderLocation
      ? travelSeconds(haversineKm(riderLocation, dropoff))
      : travelSeconds(tripKm);
    return Math.max(30, toDropoff);
  }
  return null;
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
