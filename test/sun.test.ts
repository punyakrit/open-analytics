import { describe, expect, it } from 'vitest';
import { hourLabel, lonAtHour, sunHeight, sunPoint } from '../src/dashboard/lib/sun';

describe('where the sun is', () => {
  it('is over the equator at the March equinox, near Greenwich at noon UTC', () => {
    const sun = sunPoint(Date.UTC(2026, 2, 20, 12, 0));
    expect(Math.abs(sun.lat)).toBeLessThan(0.3);
    // The sun runs about 7 minutes behind the clock in late March, so it is still a little east of Greenwich.
    expect(sun.lon).toBeGreaterThan(0.5);
    expect(sun.lon).toBeLessThan(3.5);
  });
  it('is over the tropics at the solstices', () => {
    expect(sunPoint(Date.UTC(2026, 5, 21, 12, 0)).lat).toBeCloseTo(23.44, 0);
    expect(sunPoint(Date.UTC(2026, 11, 21, 12, 0)).lat).toBeCloseTo(-23.44, 0);
  });
  it('moves west 15 degrees an hour', () => {
    const a = sunPoint(Date.UTC(2026, 11, 4, 12, 0)).lon;
    const b = sunPoint(Date.UTC(2026, 11, 4, 13, 0)).lon;
    expect(a - b).toBeCloseTo(15, 0);
  });
  it('knows day from night', () => {
    const noonUtc = Date.UTC(2026, 11, 4, 12, 0);
    expect(sunHeight(51.5, 0, noonUtc)).toBeGreaterThan(0); // London, midday
    expect(sunHeight(35.7, 139.7, noonUtc)).toBeLessThan(0); // Tokyo, 9 PM
    expect(sunHeight(-33.9, 151.2, noonUtc)).toBeLessThan(0); // Sydney, 11 PM
  });
});

describe('time along the map', () => {
  it('puts noon under the clock: Greenwich at 12:00 UTC, 90°W six hours later', () => {
    expect(lonAtHour(12, Date.UTC(2026, 11, 4, 12, 0))).toBeCloseTo(0, 5);
    expect(lonAtHour(12, Date.UTC(2026, 11, 4, 18, 0))).toBeCloseTo(-90, 5);
    expect(lonAtHour(0, Date.UTC(2026, 11, 4, 12, 0))).toBeCloseTo(-180, 5);
  });
  it('labels hours the way a clock does', () => {
    expect([0, 9, 12, 15].map(hourLabel)).toEqual(['12 AM', '9 AM', '12 PM', '3 PM']);
  });
});
