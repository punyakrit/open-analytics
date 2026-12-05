/** A visitor's profile (GET /api/sites/:id/visitors/:vid), and the same data told as a story: visit by visit. */

export interface ProfileSession {
  id: string;
  started_at: number;
  last_seen_at: number;
  duration: number;
  pageviews: number;
  source: string;
  channel?: string | null;
  referrer: string | null;
  referrer_domain: string | null;
  utm_source?: string | null;
  utm_medium?: string | null;
  utm_campaign: string | null;
  utm_term?: string | null;
  ref: string | null;
  entry_page?: string | null;
  exit_page?: string | null;
  country: string | null;
  region: string | null;
  city: string | null;
  browser: string | null;
  os: string | null;
  device: string | null;
}
export interface ProfilePayment {
  id: string;
  ts: number;
  amount: number;
  kind: 'payment' | 'refund';
  renewal?: number | null;
  session_id?: string | null;
  country?: string | null;
  original_amount?: number | null;
  original_currency?: string | null;
}
export interface ProfileEvent {
  session_id: string;
  ts: number;
  type: string;
  name: string | null;
  path: string;
  props: string | null;
}
export interface Profile {
  visitor: { id: string; first_seen: number; name: string | null; email: string | null; user_id: string | null } | null;
  sessions: ProfileSession[];
  events: ProfileEvent[];
  payments: ProfilePayment[];
}

export type Step =
  | { ts: number; kind: 'page'; path: string; times: number }
  | { ts: number; kind: 'goal'; name: string; path: string }
  | { ts: number; kind: 'outbound'; to: string }
  | { ts: number; kind: 'payment'; payment: ProfilePayment };

export interface Visit {
  /** 1 = their first visit. */
  n: number;
  session: ProfileSession;
  steps: Step[];
  paid: number;
}

/**
 * Every visit, oldest first, with what happened in it: pages (repeats of the same page in a row folded into one
 * line), goals, links out, and payments. A payment goes with the visit it was credited to, else the last visit that
 * started before it. Payments from before any recorded visit come back in `loose`.
 */
export function visitsOf(p: Profile): { visits: Visit[]; loose: ProfilePayment[] } {
  const sessions = [...p.sessions].sort((a, b) => a.started_at - b.started_at);
  const byId = new Map(sessions.map((s, i) => [s.id, i]));
  const steps: Step[][] = sessions.map(() => []);
  const raw: { i: number; step: Step }[] = [];

  for (const e of p.events) {
    const i = byId.get(e.session_id);
    if (i === undefined) continue;
    if (e.type === 'pageview') raw.push({ i, step: { ts: e.ts, kind: 'page', path: e.path, times: 1 } });
    else if (e.type === 'goal') raw.push({ i, step: { ts: e.ts, kind: 'goal', name: e.name ?? 'goal', path: e.path } });
    else if (e.type === 'outbound') raw.push({ i, step: { ts: e.ts, kind: 'outbound', to: e.name ?? '' } });
  }
  const loose: ProfilePayment[] = [];
  for (const x of p.payments) {
    let i = x.session_id ? byId.get(x.session_id) : undefined;
    if (i === undefined) {
      // The last visit that started before the payment.
      for (let k = sessions.length - 1; k >= 0; k--) {
        if (sessions[k].started_at <= x.ts) {
          i = k;
          break;
        }
      }
    }
    if (i === undefined) loose.push(x);
    else raw.push({ i, step: { ts: x.ts, kind: 'payment', payment: x } });
  }
  raw.sort((a, b) => a.step.ts - b.step.ts);
  for (const { i, step } of raw) {
    const list = steps[i];
    const prev = list.at(-1);
    if (step.kind === 'page' && prev?.kind === 'page' && prev.path === step.path) prev.times += 1;
    else list.push(step.kind === 'page' ? { ...step } : step);
  }
  const visits = sessions.map((session, i) => ({
    n: i + 1,
    session,
    steps: steps[i],
    paid: steps[i].reduce((n, s) => n + (s.kind === 'payment' ? s.payment.amount : 0), 0),
  }));
  return { visits, loose };
}

/** "ChatGPT", "a link from news.ycombinator.com", "typed the address or a bookmark". */
export function arrivedVia(s: ProfileSession): { direct: boolean; text: string; extra: string | null } {
  const direct = /^direct/i.test(s.source);
  const extra = s.utm_campaign ? `campaign ${s.utm_campaign}` : s.ref ? `ref ${s.ref}` : s.utm_term ? `keyword ${s.utm_term}` : null;
  return { direct, text: direct ? 'Came directly' : s.source, extra };
}

export const DAY = 86_400_000;

export function daysBetween(from: number, to: number) {
  const d = Math.floor((to - from) / DAY);
  return d <= 0 ? 'same day' : `${d} day${d === 1 ? '' : 's'}`;
}
