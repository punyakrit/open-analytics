import { describe, expect, it } from 'vitest';
import { visitsOf, type Profile, type ProfileSession } from '../src/dashboard/lib/journey';
import { fmtOffset, offsetMinutes, zoneFor } from '../src/dashboard/lib/tz';

const session = (id: string, started_at: number, source = 'Direct'): ProfileSession => ({
  id,
  started_at,
  last_seen_at: started_at + 60_000,
  duration: 60,
  pageviews: 2,
  source,
  referrer: null,
  referrer_domain: null,
  utm_campaign: null,
  ref: null,
  country: 'IN',
  region: null,
  city: null,
  browser: null,
  os: null,
  device: null,
});

describe('a visitor told visit by visit', () => {
  const p: Profile = {
    visitor: null,
    sessions: [session('b', 5_000, 'ChatGPT'), session('a', 1_000)],
    events: [
      { session_id: 'a', ts: 1_100, type: 'pageview', name: null, path: '/', props: null },
      { session_id: 'a', ts: 1_200, type: 'pageview', name: null, path: '/', props: null },
      { session_id: 'a', ts: 1_300, type: 'pageview', name: null, path: '/pricing', props: null },
      { session_id: 'b', ts: 5_100, type: 'goal', name: 'signup', path: '/join', props: null },
    ],
    payments: [
      { id: 'p1', ts: 5_200, amount: 900, kind: 'payment', session_id: null },
      { id: 'p0', ts: 500, amount: 100, kind: 'payment' },
    ],
  };
  const { visits, loose } = visitsOf(p);

  it('puts visits oldest first and folds a page opened twice in a row', () => {
    expect(visits.map((v) => v.session.id)).toEqual(['a', 'b']);
    expect(visits[0].steps).toMatchObject([
      { kind: 'page', path: '/', times: 2 },
      { kind: 'page', path: '/pricing', times: 1 },
    ]);
  });

  it('gives a payment without a visit to the last visit before it, and keeps earlier ones apart', () => {
    expect(visits[1].paid).toBe(900);
    expect(visits[1].steps.map((s) => s.kind)).toEqual(['goal', 'payment']);
    expect(loose.map((x) => x.id)).toEqual(['p0']);
  });
});

describe('time zones', () => {
  it('picks the only zone of a one-zone country', () => {
    expect(zoneFor('IN', 28.6, 77.2)).toBe('Asia/Kolkata');
  });
  it('picks the nearest zone in a country with several', () => {
    expect(zoneFor('US', 34.05, -118.24)).toBe('America/Los_Angeles');
    expect(zoneFor('US', 40.7, -74)).toBe('America/New_York');
  });
  it('writes offsets the way people read them', () => {
    expect(fmtOffset(offsetMinutes('Asia/Kolkata'))).toBe('UTC+5:30');
    expect(fmtOffset(0)).toBe('UTC');
  });
});
