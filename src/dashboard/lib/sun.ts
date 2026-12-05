/**
 * Day and night, worked out from the clock alone: where the sun is overhead, which side of the Earth is dark, and
 * what time it is along it. No map library in here, so the page can use it without loading one.
 */

const RAD = Math.PI / 180;
const wrap = (lon: number) => ((((lon + 180) % 360) + 360) % 360) - 180;

/** The point on Earth where the sun is straight overhead. Good to a fraction of a degree: plenty for a map. */
export function sunPoint(at = Date.now()): { lat: number; lon: number } {
  const d = at / 86_400_000 - 10957.5; // days since noon UTC on 1 Jan 2000
  const mean = 280.46 + 0.9856474 * d;
  const anomaly = (357.528 + 0.9856003 * d) * RAD;
  const ecliptic = (mean + 1.915 * Math.sin(anomaly) + 0.02 * Math.sin(2 * anomaly)) * RAD;
  const tilt = (23.439 - 0.0000004 * d) * RAD;
  const declination = Math.asin(Math.sin(tilt) * Math.sin(ecliptic));
  const ascension = Math.atan2(Math.cos(tilt) * Math.sin(ecliptic), Math.cos(ecliptic)) / RAD;
  const sidereal = 280.46061837 + 360.98564736629 * d; // how far Greenwich has turned
  return { lat: declination / RAD, lon: wrap(ascension - sidereal) };
}

/** How high the sun is over a place, in degrees. Below zero it has set. */
export function sunHeight(lat: number, lon: number, at = Date.now()): number {
  const sun = sunPoint(at);
  const s = Math.sin(lat * RAD) * Math.sin(sun.lat * RAD) + Math.cos(lat * RAD) * Math.cos(sun.lat * RAD) * Math.cos((lon - sun.lon) * RAD);
  return Math.asin(Math.max(-1, Math.min(1, s))) / RAD;
}

/** The longitude where the clock (by the sun) reads `hour` right now. */
export function lonAtHour(hour: number, at = Date.now()): number {
  const d = new Date(at);
  const utc = d.getUTCHours() + d.getUTCMinutes() / 60 + d.getUTCSeconds() / 3600;
  return wrap((hour - utc) * 15);
}

export const hourLabel = (h: number) => `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}`;

/**
 * Paint the night onto a square canvas laid out like the map (Web Mercator, the whole world): clear where it is
 * day, `rgb` at `alpha` where it is night, and a soft edge through twilight in between.
 */
export function drawNight(canvas: HTMLCanvasElement, at: number, rgb: [number, number, number], alpha: number) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const { width: w, height: h } = canvas;
  const img = ctx.createImageData(w, h);
  const sun = sunPoint(at);
  const sinSun = Math.sin(sun.lat * RAD);
  const cosSun = Math.cos(sun.lat * RAD);
  const cosHour = new Float64Array(w);
  for (let x = 0; x < w; x++) cosHour[x] = Math.cos((-180 + (360 * (x + 0.5)) / w - sun.lon) * RAD);
  // Fully day once the sun is 1° up, fully night once it is 11° down.
  const day = Math.sin(1 * RAD);
  const span = day - Math.sin(-11 * RAD);
  for (let y = 0; y < h; y++) {
    const lat = Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 0.5)) / h)));
    const sinLat = Math.sin(lat);
    const cosLat = Math.cos(lat);
    for (let x = 0; x < w; x++) {
      const t = Math.max(0, Math.min(1, (day - (sinLat * sinSun + cosLat * cosSun * cosHour[x])) / span));
      const i = (y * w + x) * 4;
      img.data[i] = rgb[0];
      img.data[i + 1] = rgb[1];
      img.data[i + 2] = rgb[2];
      img.data[i + 3] = Math.round(t * t * (3 - 2 * t) * alpha * 255);
    }
  }
  ctx.putImageData(img, 0, 0);
}
