import { CONFIG } from "../config.js";

const EARTH_RADIUS_KM = 6371;

function toRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

export function estimateTravelMinutes(
  restLat: number,
  restLng: number,
  userLat: number,
  userLng: number
): number {
  const km = haversineKm(restLat, restLng, userLat, userLng);
  const travel = Math.ceil(km / CONFIG.avgSpeedKmPerMin) + CONFIG.baseDispatchMinutes;
  // Cap outlier distances cleanly when testing cross-city lookups
  return Math.max(6, Math.min(travel, 60));
}

export function estimateDeliveryEtaMinutes(
  prepMinutes: number,
  restLat: number,
  restLng: number,
  userLat: number,
  userLng: number
): number {
  return Math.round(prepMinutes + estimateTravelMinutes(restLat, restLng, userLat, userLng));
}

/**
 * Normalize addresses for equivalence comparison across preview reuse and placement.
 * Handles casing, repeated whitespace, and comma/period punctuation while preserving
 * meaningful components like locality names and flat/door numbers.
 */
export function normalizeAddressForCompare(addr: string): string {
  return addr
    .trim()
    .toLowerCase()
    .replace(/[,.\s]+/g, " ")
    .trim();
}
