/** City centres for the six Twiggy cities (used for default addresses / missing coords). */
export const CITY_COORDS: Record<string, { lat: number; lng: number; label: string }> = {
  bengaluru: { lat: 12.9716, lng: 77.5946, label: "Bengaluru" },
  mumbai: { lat: 19.076, lng: 72.8777, label: "Mumbai" },
  delhi: { lat: 28.6139, lng: 77.209, label: "Delhi" },
  hyderabad: { lat: 17.385, lng: 78.4867, label: "Hyderabad" },
  chennai: { lat: 13.0827, lng: 80.2707, label: "Chennai" },
  pune: { lat: 18.5204, lng: 73.8567, label: "Pune" },
};

export function canonicalCity(city: string | undefined | null): string | null {
  if (!city) return null;
  const key = city.trim().toLowerCase();
  return CITY_COORDS[key]?.label ?? null;
}

export function cityCoords(city: string | undefined | null): { lat: number; lng: number } | null {
  if (!city) return null;
  const c = CITY_COORDS[city.trim().toLowerCase()];
  return c ? { lat: c.lat, lng: c.lng } : null;
}

/** Haversine great-circle distance in km. */
export function haversineKm(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
): number {
  const R = 6371;
  const toRad = (x: number) => (x * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Average two-wheeler delivery speed used for travel time estimates. */
export const DELIVERY_SPEED_KMH = 20;

/** Travel minutes from the restaurant to the user's location (rounded up, at least 1). */
export function travelMinutes(
  from: { lat: number; lng: number },
  to: { lat: number; lng: number },
): number {
  const km = haversineKm(from, to);
  return Math.max(1, Math.ceil((km / DELIVERY_SPEED_KMH) * 60));
}

/** ETA for a dish = prep_minutes + travel time from restaurant to user. */
export function dishEtaMinutes(
  prepMinutes: number,
  from: { lat: number; lng: number },
  to: { lat: number; lng: number },
): number {
  return Math.round(prepMinutes) + travelMinutes(from, to);
}
