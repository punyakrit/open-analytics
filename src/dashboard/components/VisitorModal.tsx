import { useMemo, useState, type ReactNode } from 'react';
import { displayName } from '../../shared/names';
import { useDash } from '../lib/context';
import { countryName, dayInTz, fmtAgo, fmtCharged, fmtDuration, fmtNumber } from '../lib/format';
import { arrivedVia, DAY, daysBetween, visitsOf, type Profile, type ProfilePayment, type Step, type Visit } from '../lib/journey';
import { useApi } from '../lib/useApi';
import { CopyButton } from './CodeBlock';
import { Avatar, BrowserIcon, CloseIcon, DeviceIcon, Flag, OSIcon, SourceIcon } from './Icons';
import { Modal } from './Modal';

const WEEKS = 20;
const ONLINE_MS = 10 * 60_000;

/**
 * A person's profile, rising from the bottom: who they are and how they first found the site on the left, and
 * their whole journey, visit by visit, on the right: where each visit came from, every page, click and payment.
 */
export function VisitorModal({ visitorId, onClose }: { visitorId: string | null; onClose: () => void }) {
  const { site } = useDash();
  // The parent remounts this per visitor (key), so `data` always belongs to `visitorId`.
  const { data: p, error } = useApi<Profile>(visitorId ? `/api/sites/${site.id}/visitors/${visitorId}` : null);
  return (
    <Modal open={!!visitorId} onClose={onClose} sheet bare>
      <div className="relative flex shrink-0 items-center justify-center pb-1 pt-2.5">
        <span className="h-1 w-10 rounded-full bg-stone-300" aria-hidden="true" />
        <button className="icon-btn absolute right-2 top-1.5" onClick={onClose} aria-label="Close profile">
          <CloseIcon />
        </button>
      </div>
      {error ? (
        <p className="p-10 text-center text-sm text-red-600">{error}</p>
      ) : p && visitorId ? (
        <PersonBody id={visitorId} p={p} />
      ) : (
        <div className="grid flex-1 gap-4 p-6 lg:grid-cols-[300px_1fr]">
          {[0, 1].map((i) => (
            <div key={i} className="h-72 animate-pulse rounded-2xl bg-stone-100" />
          ))}
        </div>
      )}
    </Modal>
  );
}

function PersonBody({ id, p }: { id: string; p: Profile }) {
  const { site, money } = useDash();
  const [newestFirst, setNewestFirst] = useState(true);
  const tz = site.timezone;
  const { visits, loose } = useMemo(() => visitsOf(p), [p]);
  const first = visits[0]?.session;
  const last = visits.at(-1)?.session;
  const name = displayName(id, p.visitor?.name, p.visitor?.email);
  const firstSeen = p.visitor?.first_seen ?? first?.started_at ?? p.payments.at(-1)?.ts ?? Date.now();
  const payments = p.payments.filter((x) => x.kind === 'payment');
  const spent = p.payments.reduce((n, x) => n + x.amount, 0);
  const firstPayment = [...payments].sort((a, b) => a.ts - b.ts)[0];
  const pageviews = p.events.filter((e) => e.type === 'pageview').length;
  const online = !!last && Date.now() - last.last_seen_at < ONLINE_MS;
  const billing = p.payments.find((x) => x.country)?.country ?? null;

  const date = (ts: number, withYear = false) =>
    new Intl.DateTimeFormat('en', { timeZone: tz, day: 'numeric', month: 'short', ...(withYear ? { year: 'numeric' } : {}) }).format(ts);
  const time = (ts: number) => new Intl.DateTimeFormat('en', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(ts);
  const ordered = newestFirst ? [...visits].reverse() : visits;
  const asText = [
    name,
    ...visits.map((v) =>
      [
        `Visit ${v.n}, ${date(v.session.started_at, true)} ${time(v.session.started_at)}, ${arrivedVia(v.session).text}`,
        ...v.steps.map((s) => `  ${time(s.ts)}  ${stepText(s, money)}`),
      ].join('\n'),
    ),
  ].join('\n\n');

  return (
    <div className="grid min-h-0 flex-1 grid-rows-[auto_minmax(0,1fr)] overflow-y-auto lg:grid-cols-[320px_minmax(0,1fr)] lg:grid-rows-1 lg:overflow-hidden">
      {/* Who, and how they found you */}
      <aside className="thin-scroll border-b border-stone-200 px-6 pb-6 pt-1 lg:overflow-y-auto lg:border-b-0 lg:border-r">
        <div className="flex items-center gap-4">
          <Avatar id={id} size={64} />
          <div className="min-w-0">
            <h2 className="wordmark truncate text-[22px] font-bold leading-tight">{name}</h2>
            {p.visitor?.email && p.visitor.name && <p className="truncate text-sm text-stone-500">{p.visitor.email}</p>}
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {online && (
                <span className="chip border-emerald-200 bg-emerald-50 text-emerald-800">
                  <span className="h-1.5 w-1.5 rounded-full bg-live" /> On the site now
                </span>
              )}
              {spent > 0 && <span className="chip border-revenue/30 bg-revenueSoft text-ink">Customer, {money(spent)}</span>}
              {!online && last && <span className="chip">Last seen {fmtAgo(Date.now() - last.last_seen_at)} ago</span>}
            </div>
          </div>
        </div>

        {first ? (
          <div className="mt-6 rounded-xl border border-stone-200 bg-stone-50 p-4">
            <p className="text-[13px] text-stone-500">First found {site.domain}</p>
            <div className="mt-1.5 flex items-center gap-2 text-[15px] font-semibold">
              {arrivedVia(first).direct ? <span aria-hidden="true">🔗</span> : <SourceIcon source={first.source} domain={first.referrer_domain} size={18} />}
              <span className="truncate">{arrivedVia(first).direct ? 'Typed the address or used a bookmark' : `Through ${first.source}`}</span>
            </div>
            <p className="mt-1 text-[13px] text-stone-600">
              {date(first.started_at, true)}, landed on <span className="break-all font-medium text-ink">{first.entry_page ?? '/'}</span>
              {arrivedVia(first).extra && <span className="text-stone-500"> ({arrivedVia(first).extra})</span>}
            </p>
            {first.referrer && !arrivedVia(first).direct && <p className="mt-1 truncate text-xs text-stone-400">{first.referrer}</p>}
          </div>
        ) : (
          <div className="mt-6 rounded-xl border border-amber-200 bg-amber-50 p-4 text-[13px] leading-relaxed text-amber-900">
            <p className="font-medium">No visit recorded for this person</p>
            <p className="mt-1">
              Their payment named a browser that never sent a page view: usually an ad blocker that hid the tracking script, or paying on another device. "Try
              matching again" in Journey looks for the visit by email and checkout timing.
            </p>
          </div>
        )}

        <dl className="mt-5 grid grid-cols-2 gap-2">
          <Stat label="Visits" value={fmtNumber(visits.length)} />
          <Stat label="Pages viewed" value={fmtNumber(pageviews)} />
          <Stat label="Time on site" value={fmtDuration(p.sessions.reduce((n, s) => n + s.duration, 0))} />
          {firstPayment ? <Stat label="First visit to paying" value={daysBetween(firstSeen, firstPayment.ts)} /> : <Stat label="Spent" value={money(spent)} />}
        </dl>

        <ul className="mt-5 space-y-2.5 text-sm">
          {last && (
            <>
              <Fact icon={<Flag cc={last.country} size={16} />}>{[last.city, last.region, countryName(last.country)].filter(Boolean).join(', ')}</Fact>
              {last.device && <Fact icon={<DeviceIcon name={last.device} size={16} />}>{last.device}</Fact>}
              {last.os && <Fact icon={<OSIcon name={last.os} size={16} />}>{last.os}</Fact>}
              {last.browser && <Fact icon={<BrowserIcon name={last.browser} size={16} />}>{last.browser}</Fact>}
            </>
          )}
          {!last && billing && <Fact icon={<Flag cc={billing} size={16} />}>{countryName(billing)} (billing address)</Fact>}
          <Fact icon={<Glyph d="M8 2v4M16 2v4M3 10h18M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z" />}>First seen {date(firstSeen, true)}</Fact>
          {p.visitor?.user_id && (
            <Fact icon={<Glyph d="M20 21a8 8 0 0 0-16 0M12 13a5 5 0 1 0 0-10 5 5 0 0 0 0 10Z" />}>
              <span className="font-mono text-[12px]">{p.visitor.user_id}</span>
            </Fact>
          )}
        </ul>

        <h3 className="mt-7 text-sm font-semibold">Last {WEEKS} weeks</h3>
        <Heatmap p={p} tz={tz} />
      </aside>

      {/* The journey, visit by visit */}
      <section className="flex min-h-0 flex-col lg:overflow-hidden">
        <div className="flex items-center justify-between gap-2 px-5 py-3 sm:px-7">
          <h3 className="text-[15px] font-semibold">
            Journey <span className="font-normal text-stone-500">{visits.length === 1 ? '1 visit' : `${visits.length} visits`}</span>
          </h3>
          <div className="flex items-center gap-1">
            {visits.length > 1 && (
              <button className="btn-ghost text-xs" onClick={() => setNewestFirst((v) => !v)}>
                {newestFirst ? 'Newest first' : 'Oldest first'}
              </button>
            )}
            <CopyButton text={asText} label="Copy" />
          </div>
        </div>
        <div className="thin-scroll min-h-0 flex-1 space-y-3 px-5 pb-10 sm:px-7 lg:overflow-y-auto">
          {loose.length > 0 && <LoosePayments payments={loose} date={date} time={time} />}
          {ordered.map((v) => (
            <VisitCard key={v.session.id} v={v} date={date} time={time} domain={site.domain} last={v.n === visits.length} money={money} />
          ))}
          {!visits.length && !loose.length && <p className="py-10 text-center text-sm text-stone-500">Nothing recorded yet.</p>}
        </div>
      </section>
    </div>
  );
}

/** One visit: where it came from, then every step in order. Long visits show their first steps until opened. */
export function VisitCard({
  v,
  date,
  time,
  domain,
  last,
  money,
  compact = false,
}: {
  v: Visit;
  date: (ts: number) => string;
  time: (ts: number) => string;
  domain: string;
  last: boolean;
  money: (minor: number) => string;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const s = v.session;
  const via = arrivedVia(s);
  const limit = compact ? 6 : 10;
  const steps = open ? v.steps : v.steps.slice(0, limit);
  return (
    <article className={`overflow-hidden rounded-2xl border ${v.paid > 0 ? 'border-revenue/40' : 'border-stone-200'} bg-surface`}>
      <header className="flex items-start gap-3 border-b border-stone-100 px-4 py-3">
        <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-stone-100">
          {via.direct ? <span aria-hidden="true">🔗</span> : <SourceIcon source={s.source} domain={s.referrer_domain} size={16} />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3">
            <p className="text-[15px] font-semibold">
              {v.n === 1 ? 'First visit' : `Visit ${v.n}`}
              <span className="font-normal text-stone-500"> {via.direct ? `straight to ${domain}` : `from ${s.source}`}</span>
            </p>
            <span className="num text-[13px] text-stone-500">
              {date(s.started_at)}, {time(s.started_at)}
            </span>
          </div>
          <p className="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5 text-[13px] text-stone-500">
            {via.extra && <span>{via.extra}</span>}
            {s.city || s.country ? (
              <span className="flex items-center gap-1">
                <Flag cc={s.country} size={13} /> {s.city || countryName(s.country)}
              </span>
            ) : null}
            {s.device && <span>{s.device}</span>}
            <span>
              {s.pageviews} page{s.pageviews === 1 ? '' : 's'}
            </span>
            <span>{fmtDuration(s.duration)}</span>
            {v.paid > 0 && <span className="font-medium text-ink">paid {money(v.paid)}</span>}
          </p>
        </div>
      </header>
      <ol className="relative px-4 py-2">
        {/* The thread that joins the steps */}
        {steps.length > 1 && <span className="absolute bottom-5 left-[31px] top-5 w-px bg-stone-200" aria-hidden="true" />}
        {steps.map((st, i) => {
          const d = stepView(st, money);
          return (
            <li key={i} className="relative flex items-center gap-3 py-1.5 text-sm">
              <span className={`relative flex h-6 w-6 shrink-0 items-center justify-center rounded-full ring-4 ring-surface ${d.tone}`}>{d.icon}</span>
              <span className="min-w-0 flex-1 truncate">{d.node}</span>
              <span className="num shrink-0 text-[12px] text-stone-400">{time(st.ts)}</span>
            </li>
          );
        })}
        {!v.steps.length && <li className="py-1.5 text-sm text-stone-400">No pages recorded in this visit.</li>}
      </ol>
      {v.steps.length > limit && (
        <button className="w-full border-t border-stone-100 py-2 text-xs font-medium text-stone-500 hover:bg-stone-50 hover:text-ink" onClick={() => setOpen((o) => !o)}>
          {open ? 'Show less' : `Show ${v.steps.length - limit} more step${v.steps.length - limit === 1 ? '' : 's'}`}
        </button>
      )}
      {last && s.exit_page && v.steps.length > 0 && (
        <p className="border-t border-stone-100 px-4 py-2 text-xs text-stone-400">
          Last page: <span className="text-stone-600">{s.exit_page}</span>
        </p>
      )}
    </article>
  );
}

function LoosePayments({ payments, date, time }: { payments: ProfilePayment[]; date: (ts: number) => string; time: (ts: number) => string }) {
  const { money } = useDash();
  return (
    <article className="rounded-2xl border border-revenue/40 bg-surface">
      <header className="border-b border-stone-100 px-4 py-3">
        <p className="text-[15px] font-semibold">Paid without a recorded visit</p>
        <p className="mt-0.5 text-[13px] text-stone-500">The tracker never saw the browser this payment came from, so there are no pages to show.</p>
      </header>
      <ol className="px-4 py-2">
        {payments.map((x) => {
          const d = stepView({ ts: x.ts, kind: 'payment', payment: x }, money);
          return (
            <li key={x.id} className="flex items-center gap-3 py-1.5 text-sm">
              <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${d.tone}`}>{d.icon}</span>
              <span className="min-w-0 flex-1 truncate">
                {d.node}
                {x.country && (
                  <span className="ml-2 text-stone-400">
                    <Flag cc={x.country} size={13} /> {countryName(x.country)}
                  </span>
                )}
              </span>
              <span className="num shrink-0 text-[12px] text-stone-400">
                {date(x.ts)}, {time(x.ts)}
              </span>
            </li>
          );
        })}
      </ol>
    </article>
  );
}

function stepText(s: Step, money: (minor: number) => string): string {
  switch (s.kind) {
    case 'page':
      return `Viewed ${s.path}${s.times > 1 ? ` (${s.times} times)` : ''}`;
    case 'goal':
      return `Did ${s.name} on ${s.path}`;
    case 'outbound':
      return `Left for ${s.to.replace(/^https?:\/\/(www\.)?/, '')}`;
    case 'payment': {
      const charged = fmtCharged(s.payment.original_amount, s.payment.original_currency);
      return `${s.payment.kind === 'refund' ? 'Refunded' : s.payment.renewal ? 'Renewed for' : 'Paid'} ${money(Math.abs(s.payment.amount))}${charged ? ` (${charged})` : ''}`;
    }
  }
}

export function stepView(s: Step, money: (minor: number) => string): { node: ReactNode; icon: ReactNode; tone: string } {
  const muted = 'bg-stone-100 text-stone-500';
  switch (s.kind) {
    case 'page':
      return {
        node: (
          <>
            <span className="text-stone-500">Viewed </span>
            <span className="font-medium">{s.path}</span>
            {s.times > 1 && <span className="ml-1.5 text-stone-400">{s.times} times</span>}
          </>
        ),
        icon: <Glyph d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Zm10 3a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z" size={12} />,
        tone: muted,
      };
    case 'goal':
      return {
        node: (
          <>
            <span className="text-stone-500">Did </span>
            <span className="font-medium text-violet-700">{s.name}</span> <span className="text-stone-400">on {s.path}</span>
          </>
        ),
        icon: <Glyph d="M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-5a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm0-3a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z" size={12} />,
        tone: 'bg-violet-50 text-violet-700',
      };
    case 'outbound':
      return {
        node: (
          <>
            <span className="text-stone-500">Left for </span>
            <span className="font-medium">{s.to.replace(/^https?:\/\/(www\.)?/, '')}</span>
          </>
        ),
        icon: <Glyph d="M7 17 17 7M8 7h9v9" size={12} />,
        tone: muted,
      };
    case 'payment': {
      const x = s.payment;
      const refund = x.kind === 'refund';
      const charged = fmtCharged(x.original_amount, x.original_currency);
      return {
        node: (
          <span className="font-semibold">
            {refund ? 'Refunded' : x.renewal ? 'Renewed for' : 'Paid'} {money(Math.abs(x.amount))}
            {charged && <span className="ml-1 font-normal text-stone-400">({charged})</span>}
          </span>
        ),
        icon: <span className="text-[12px] font-bold">$</span>,
        tone: refund ? 'bg-red-50 text-red-600' : 'bg-revenue text-white',
      };
    }
  }
}

/** Every day of the last WEEKS weeks as a square, darker the more the visitor did that day. */
function Heatmap({ p, tz }: { p: Profile; tz: string }) {
  const counts = new Map<string, number>();
  for (const e of p.events) counts.set(dayInTz(e.ts, tz), (counts.get(dayInTz(e.ts, tz)) ?? 0) + 1);
  for (const x of p.payments) counts.set(dayInTz(x.ts, tz), (counts.get(dayInTz(x.ts, tz)) ?? 0) + 3);

  const today = new Date(dayInTz(Date.now(), tz) + 'T00:00:00Z');
  const start = new Date(today.getTime() - (today.getUTCDay() + (WEEKS - 1) * 7) * DAY);
  const weeks: { key: string; n: number; future: boolean }[][] = [];
  for (let w = 0; w < WEEKS; w++) {
    const col: { key: string; n: number; future: boolean }[] = [];
    for (let d = 0; d < 7; d++) {
      const date = new Date(start.getTime() + (w * 7 + d) * DAY);
      const key = date.toISOString().slice(0, 10);
      col.push({ key, n: counts.get(key) ?? 0, future: date > today });
    }
    weeks.push(col);
  }
  const level = (n: number) => (n === 0 ? 'bg-stone-100' : n < 3 ? 'bg-visitors/30' : n < 8 ? 'bg-visitors/60' : 'bg-visitors');
  return (
    <div className="mt-3">
      <div className="grid gap-[3px]" style={{ gridTemplateColumns: `repeat(${WEEKS}, minmax(0, 1fr))` }}>
        {weeks.map((col, w) => (
          <div key={w} className="grid gap-[3px]">
            {col.map((c) => (
              <span
                key={c.key}
                className={`aspect-square w-full rounded-[2px] ${c.future ? 'bg-transparent' : level(c.n)}`}
                title={c.future ? undefined : `${c.key}: ${c.n ? `${c.n} action${c.n === 1 ? '' : 's'}` : 'nothing'}`}
              />
            ))}
          </div>
        ))}
      </div>
      <div className="mt-1.5 flex items-center justify-end gap-1 text-[11px] text-stone-400">
        Less
        {[0, 1, 4, 9].map((n) => (
          <span key={n} className={`h-2.5 w-2.5 rounded-[2px] ${level(n)}`} />
        ))}
        More
      </div>
    </div>
  );
}

function Glyph({ d, size = 14 }: { d: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

function Fact({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <li className="flex items-center gap-2.5 text-stone-700">
      <span className="flex w-5 justify-center text-stone-400">{icon}</span>
      <span className="min-w-0 truncate">{children}</span>
    </li>
  );
}

function Stat({ value, label }: { value: string; label: string }) {
  return (
    <div className="rounded-xl border border-stone-200 bg-surface px-3 py-2.5">
      <dd className="figure truncate text-xl font-semibold leading-tight">{value}</dd>
      <dt className="mt-0.5 truncate text-[12px] text-stone-500">{label}</dt>
    </div>
  );
}
