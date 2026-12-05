import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import { celebrate, markSeen } from './confetti';
import { fmtMoney } from './format';

/** Someone on a site right now: where they are and what they're doing. No names or money. */
export interface LiveVisitor {
  site_id: string;
  visitor_id: string;
  lat: number | null;
  lon: number | null;
  country: string | null;
  region: string | null;
  city: string | null;
  device: string | null;
  browser: string | null;
  os: string | null;
  source: string;
  referrer_domain: string | null;
  page: string | null;
  started_at: number;
  last_seen_at: number;
  last_active_at?: number;
  pageviews: number;
}

export interface LiveEvent {
  id: string;
  site_id: string;
  ts: number;
  type: 'pageview' | 'goal';
  label?: string;
  visitor_id: string | null;
  country: string | null;
}

/** A payment in the last few minutes (owner only: public dashboards never get these). */
export interface LivePayment {
  id: string;
  site_id: string;
  ts: number;
  type: 'payment' | 'refund';
  amount: number;
  label: string;
  visitor_id: string | null;
  name: string | null;
  country: string | null;
  lat: number | null;
  lon: number | null;
}

/** Live = opened a page or completed a goal in the last 10 minutes (the server's ONLINE_MS). */
export const ACTIVE_MS = 10 * 60_000;

/**
 * Who is on these sites right now, asked every `every` ms while the tab is visible and straight away when you
 * come back to it. Several sites are merged into one list, each row tagged with its site.
 */
export function useRealtime(base: string, siteIds: string[], { every = 15_000, party = false }: { every?: number; party?: boolean } = {}) {
  const [visitors, setVisitors] = useState<LiveVisitor[] | null>(null);
  const [feed, setFeed] = useState<LiveEvent[]>([]);
  const [payments, setPayments] = useState<LivePayment[]>([]);
  const first = useRef(true);
  const partyRef = useRef(party);
  partyRef.current = party;
  const [error, setError] = useState('');
  const [, tick] = useState(0);
  const key = siteIds.join(',');
  const busy = useRef(false);

  const load = useCallback(async () => {
    if (busy.current || !key) return;
    busy.current = true;
    try {
      const ids = key.split(',');
      const all = await Promise.all(
        ids.map((id) =>
          api<{ currency: string; decimals: number; visitors: Omit<LiveVisitor, 'site_id'>[]; feed: Record<string, any>[] }>(`${base}/${id}/realtime`).then((r) => ({
            visitors: r.visitors.map((v) => ({ ...v, site_id: id })),
            feed: r.feed.filter((f) => f.type === 'pageview' || f.type === 'goal').map((f) => ({ ...f, site_id: id }) as LiveEvent),
            payments: r.feed
              .filter((f) => f.type === 'payment' || f.type === 'refund')
              .map((f) => ({ ...f, site_id: id, label: fmtMoney(Math.abs(f.amount), r.currency, r.decimals) }) as LivePayment),
          })),
        ),
      );
      const pays = all.flatMap((r) => r.payments).sort((a, b) => b.ts - a.ts);
      // Payments already there when the page opened are history; one that turns up later gets the confetti.
      if (first.current) markSeen(pays.map((p) => p.id));
      else if (partyRef.current)
        for (const p of pays.filter((x) => x.type === 'payment'))
          celebrate({ id: p.id, site_id: p.site_id, amount: p.amount, label: p.label, lat: p.lat, lon: p.lon, country: p.country });
      first.current = false;
      setVisitors(all.flatMap((r) => r.visitors));
      setFeed(all.flatMap((r) => r.feed).sort((a, b) => b.ts - a.ts));
      setPayments(pays);
      setError('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      busy.current = false;
    }
  }, [base, key]);

  useEffect(() => {
    setVisitors(null);
    setFeed([]);
    setPayments([]);
    first.current = true;
    load();
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') load();
      // Re-render so "2 minutes ago" and the clocks move on between fetches.
      tick((n) => n + 1);
    }, every);
    const onVisible = () => document.visibilityState === 'visible' && load();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load, every]);

  // Checked against this browser's clock on every render, so nobody idle for 10+ minutes lingers if a fetch is late.
  const cutoff = Date.now() - ACTIVE_MS;
  const active = visitors?.filter((v) => (v.last_active_at ?? v.last_seen_at) > cutoff) ?? null;
  return { visitors: active, feed: feed.filter((f) => f.ts > cutoff), payments, error, reload: load };
}
