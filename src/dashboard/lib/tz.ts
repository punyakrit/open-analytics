import { ZONES } from '../../shared/zones';

interface Anchor {
  zone: string;
  lat: number;
  lon: number;
}

let table: Map<string, Anchor[]> | null = null;
function zones(): Map<string, Anchor[]> {
  if (table) return table;
  table = new Map();
  for (const entry of ZONES.split(';')) {
    const [cc, list] = entry.split('=');
    table.set(
      cc,
      list.split('|').map((z) => {
        const [zone, lat, lon] = z.split(',');
        return { zone, lat: +lat, lon: +lon };
      }),
    );
  }
  return table;
}

/** Squared distance on a flat map, with longitude shrunk by latitude: plenty for "which of these is nearest". */
function dist(lat1: number, lon1: number, lat2: number, lon2: number) {
  const k = Math.cos(((lat1 + lat2) / 2) * (Math.PI / 180));
  let dlon = Math.abs(lon1 - lon2);
  if (dlon > 180) dlon = 360 - dlon;
  return (lat1 - lat2) ** 2 + (dlon * k) ** 2;
}

/**
 * The time zone someone is in, from their country and approximate location: the country's own zone when it has
 * one, otherwise the country's zone named after the nearest place. Null when neither is known.
 */
export function zoneFor(country: string | null | undefined, lat: number | null | undefined, lon: number | null | undefined): string | null {
  const all = zones();
  const list = country ? all.get(country.toUpperCase()) : undefined;
  if (list?.length === 1) return list[0].zone;
  const candidates = list ?? (lat != null && lon != null ? [...all.values()].flat() : null);
  if (!candidates?.length) return null;
  if (lat == null || lon == null) return candidates[0].zone;
  let best = candidates[0];
  let bestD = Infinity;
  for (const a of candidates) {
    const d = dist(lat, lon, a.lat, a.lon);
    if (d < bestD) {
      bestD = d;
      best = a;
    }
  }
  return best.zone;
}

const offsetCache = new Map<string, Intl.DateTimeFormat>();

/** Minutes east of UTC for `zone` at `at`. */
export function offsetMinutes(zone: string, at = Date.now()): number {
  let f = offsetCache.get(zone);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
    } catch {
      return 0;
    }
    offsetCache.set(zone, f);
  }
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute);
  return Math.round((asUtc - Math.floor(at / 60_000) * 60_000) / 60_000);
}

/** "UTC+5:30", "UTC−8", "UTC". */
export function fmtOffset(min: number): string {
  if (min === 0) return 'UTC';
  const sign = min > 0 ? '+' : '−';
  const a = Math.abs(min);
  const h = Math.floor(a / 60);
  const m = a % 60;
  return `UTC${sign}${h}${m ? `:${String(m).padStart(2, '0')}` : ''}`;
}

/** The clock in `zone`: "3:42 PM". */
export function clock(zone: string, at = Date.now()): string {
  try {
    return new Intl.DateTimeFormat('en', { timeZone: zone, hour: 'numeric', minute: '2-digit' }).format(at);
  } catch {
    return '';
  }
}

/** Hours since midnight in `zone`, with minutes as a fraction (15.7 = 3:42 PM). */
export function localHour(zone: string, at = Date.now()): number {
  const d = new Date(at + offsetMinutes(zone, at) * 60_000);
  return d.getUTCHours() + d.getUTCMinutes() / 60;
}

/** The day relative to the viewer's own: "today", "tomorrow" or "yesterday" over there. */
export function dayShift(zone: string, at = Date.now()): -1 | 0 | 1 {
  const there = new Date(at + offsetMinutes(zone, at) * 60_000);
  const here = new Date(at - new Date(at).getTimezoneOffset() * 60_000);
  const a = Date.UTC(there.getUTCFullYear(), there.getUTCMonth(), there.getUTCDate());
  const b = Date.UTC(here.getUTCFullYear(), here.getUTCMonth(), here.getUTCDate());
  return a > b ? 1 : a < b ? -1 : 0;
}

/** What part of the day it is at a local hour: drives the sun/moon mark and the "most are in their …" line. */
export function partOfDay(h: number): 'night' | 'morning' | 'afternoon' | 'evening' {
  if (h >= 5 && h < 12) return 'morning';
  if (h >= 12 && h < 17) return 'afternoon';
  if (h >= 17 && h < 21) return 'evening';
  return 'night';
}

/** "Lagos" from "Africa/Lagos", "Indianapolis" from "America/Indiana/Indianapolis". */
export function zoneCity(zone: string): string {
  return zone.split('/').pop()!.replace(/_/g, ' ');
}
