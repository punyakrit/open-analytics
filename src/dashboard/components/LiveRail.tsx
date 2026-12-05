import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { persona } from '../../shared/names';
import { countryName, flag, fmtAgo, fmtNumber } from '../lib/format';
import { sunHeight } from '../lib/sun';
import { clock, dayShift, fmtOffset, localHour, offsetMinutes, zoneCity, zoneFor } from '../lib/tz';
import { useMedia, WIDE } from '../lib/useMedia';
import type { LiveEvent, LivePayment, LiveVisitor } from '../lib/useRealtime';
import { CloseIcon, Favicon, GlobeIcon } from './Icons';

export interface RailSite {
  id: string;
  name: string;
  domain: string;
}

export interface Zone {
  offset: number;
  zone: string;
  people: number;
  /** How many of them have the sun up right now. */
  daylight: number;
  places: [string, number][];
  countries: string[];
  /** Their visitor ids, most recently active first. */
  ids: string[];
}

type Placed = Pick<LiveVisitor, 'visitor_id' | 'country' | 'lat' | 'lon' | 'city' | 'last_seen_at'> & { last_active_at?: number };

/**
 * Everyone online, grouped by the time on their clocks (same UTC offset = same time) and listed west to east, the
 * way the map reads. Daylight is the real thing: whether the sun is above the horizon where each person is.
 */
export function byClock(visitors: Placed[], now: number): { zones: Zone[]; daylight: number; dark: number; unknown: number } {
  const groups = new Map<number, { zone: string; people: Placed[]; daylight: number; places: Map<string, number>; countries: Map<string, number> }>();
  let unknown = 0;
  let daylight = 0;
  for (const v of visitors) {
    const zone = zoneFor(v.country, v.lat, v.lon);
    if (!zone) {
      unknown++;
      continue;
    }
    const off = offsetMinutes(zone, now);
    let g = groups.get(off);
    if (!g) groups.set(off, (g = { zone, people: [], daylight: 0, places: new Map(), countries: new Map() }));
    g.people.push(v);
    // The sun counts as up from the moment its top edge clears the horizon. No coordinates: go by the clock.
    const hour = localHour(zone, now);
    if (v.lat != null && v.lon != null ? sunHeight(v.lat, v.lon, now) > -0.83 : hour >= 6 && hour < 18) {
      g.daylight++;
      daylight++;
    }
    const place = v.city || zoneCity(zone);
    g.places.set(place, (g.places.get(place) ?? 0) + 1);
    if (v.country) g.countries.set(v.country, (g.countries.get(v.country) ?? 0) + 1);
  }
  const zones = [...groups.entries()]
    .map(([offset, g]) => ({
      offset,
      zone: g.zone,
      people: g.people.length,
      daylight: g.daylight,
      places: [...g.places.entries()].sort((x, y) => y[1] - x[1]),
      countries: [...g.countries.entries()].sort((x, y) => y[1] - x[1]).map(([c]) => c),
      ids: [...g.people].sort((x, y) => (y.last_active_at ?? y.last_seen_at) - (x.last_active_at ?? x.last_seen_at)).map((v) => v.visitor_id),
    }))
    .sort((x, y) => x.offset - y.offset);
  return { zones, daylight, dark: visitors.length - unknown - daylight, unknown };
}

function siteName(sites: RailSite[], id: string) {
  return sites.find((s) => s.id === id)?.name ?? '';
}

function SunMoon({ day, size = 15 }: { day: boolean; size?: number }) {
  return day ? (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-label="Daylight" role="img" className="text-[#ffd76a]">
      <circle cx="12" cy="12" r="4" fill="currentColor" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </svg>
  ) : (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-label="After dark" role="img" className="text-nightMuted">
      <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z" />
    </svg>
  );
}

/**
 * The live rail: how many people are on the site right now, where they are on the map, which pages they're on and
 * what they just did. Fixed on the right on wide screens, so the map never scrolls away; a drawer everywhere else.
 */
export function LiveRail({
  sites,
  visitors,
  feed,
  payments = [],
  error,
  open,
  onClose,
  onOpenVisitor,
  onOpenMap,
  map,
}: {
  sites: RailSite[];
  visitors: LiveVisitor[] | null;
  feed: LiveEvent[];
  payments?: LivePayment[];
  error?: string;
  /** The drawer on narrow screens. */
  open: boolean;
  onClose: () => void;
  onOpenVisitor?: (siteId: string, visitorId: string) => void;
  onOpenMap?: () => void;
  /** The world map, shown under the count. Left out on narrow screens, where the page shows it instead. */
  map?: ReactNode;
}) {
  const wide = useMedia(WIDE);
  const [now, setNow] = useState(Date.now());
  // "2 minutes ago" moves on every 20 seconds, between fetches too.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 20_000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    if (!open) return;
    const on = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, [open, onClose]);

  const count = visitors?.length ?? 0;
  const one = sites.length === 1 ? sites[0] : null;
  // The pages people are on right now, busiest first.
  const pages = useMemo(() => {
    const m = new Map<string, { n: number; ids: string[] }>();
    for (const v of visitors ?? []) {
      const key = one ? (v.page ?? '/') : `${siteName(sites, v.site_id)} ${v.page ?? '/'}`;
      const row = m.get(key) ?? { n: 0, ids: [] };
      row.n++;
      row.ids.push(v.visitor_id);
      m.set(key, row);
    }
    return [...m.entries()].sort((a, b) => b[1].n - a[1].n);
  }, [visitors, one, sites]);
  const [allPages, setAllPages] = useState(false);
  const byVisitor = useMemo(() => new Map((visitors ?? []).map((v) => [v.visitor_id, v])), [visitors]);
  const siteOf = (id: string) => sites.find((s) => s.id === id);
  const openPerson = onOpenVisitor ? (id: string) => onOpenVisitor(byVisitor.get(id)?.site_id ?? sites[0].id, id) : undefined;

  // Pages, goals and (for the owner) payments, newest first.
  const items: ({ kind: 'event'; e: LiveEvent } | { kind: 'payment'; p: LivePayment })[] = [
    ...feed.slice(0, 40).map((e) => ({ kind: 'event' as const, e })),
    ...payments.map((p) => ({ kind: 'payment' as const, p })),
  ]
    .sort((a, b) => (b.kind === 'event' ? b.e.ts : b.p.ts) - (a.kind === 'event' ? a.e.ts : a.p.ts))
    .slice(0, 12);

  const body = (
    <div className="flex h-full flex-col bg-night text-nightInk">
      {/* How many, right now: one line */}
      <div className="flex h-[52px] shrink-0 items-center gap-2.5 px-4">
        <span className="relative flex h-2 w-2" title="Opened a page or finished a goal in the last 10 minutes">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-nightLive opacity-60 motion-reduce:hidden" />
          <span className="relative inline-flex h-2 w-2 rounded-full bg-nightLive" />
        </span>
        {visitors ? <span className="figure text-[22px] font-semibold leading-none">{fmtNumber(count)}</span> : <span className="h-5 w-7 animate-pulse rounded bg-nightSoft" />}
        <span className="min-w-0 flex-1 truncate text-[13px] text-nightMuted">
          online now{one ? '' : ` on ${sites.length} websites`}
        </span>
        {onOpenMap && map && (
          <button
            className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-nightMuted ring-1 ring-nightLine transition-colors hover:bg-nightSoft hover:text-nightInk"
            onClick={onOpenMap}
            title="Open the live globe (M)"
          >
            <GlobeIcon size={14} /> Globe
          </button>
        )}
        <button className="-mr-1.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-nightMuted hover:bg-white/10 hover:text-nightInk xl:hidden" onClick={onClose} aria-label="Close">
          <CloseIcon size={16} />
        </button>
      </div>
      {error && <p className="shrink-0 px-4 pb-2 text-xs text-red-500">{error}</p>}

      {/* Where they are, where the sun is, and the time under it. Always in view: this part doesn't scroll. */}
      {map && (
        <>
          <div className="relative h-[286px] shrink-0 border-t border-nightLine bg-night 2xl:h-[320px]">{map}</div>
          <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-nightLine px-4 pb-2.5 pt-1.5 text-[11px] text-nightMuted">
            <span className="flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-nightLive" /> online now
            </span>
            <span className="flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-[#a3b1ff]/80" /> visitors in these dates
            </span>
            <span className="flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-[#ffd76a]" /> the sun
            </span>
          </div>
        </>
      )}

      <div className="rail-scroll min-h-0 flex-1 overflow-y-auto">
        {/* Which pages they're on right now */}
        <section className={`px-4 pb-3 pt-4 ${map ? '' : 'border-t border-nightLine'}`}>
          <h3 className="text-[13px] font-medium">On these pages now</h3>
          {visitors && !pages.length && <p className="py-3 text-sm text-nightMuted">Nobody is on the site right now.</p>}
          <ul className="mt-2 divide-y divide-nightLine/70">
            {(allPages ? pages : pages.slice(0, 5)).map(([page, { n, ids }]) => (
              <li key={page} className="flex h-10 items-center gap-3">
                <span className="min-w-0 flex-1 truncate text-[13px] text-nightInk/90" title={page}>
                  {page}
                </span>
                <Faces ids={ids} onOpen={openPerson} more={false} />
                <span className="figure w-6 shrink-0 text-right text-[13px] font-semibold">{n}</span>
              </li>
            ))}
          </ul>
          {pages.length > 5 && (
            <button className="mt-1 w-full rounded-lg py-1.5 text-xs font-medium text-nightMuted hover:bg-white/5 hover:text-nightInk" onClick={() => setAllPages((v) => !v)}>
              {allPages ? 'Show fewer' : `Show all ${pages.length} pages`}
            </button>
          )}
        </section>

        {/* What's happening */}
        <section className="border-t border-nightLine px-3 py-4">
          <h3 className="px-2 text-[13px] font-medium">Just now</h3>
          {visitors && !items.length && <p className="px-2 py-4 text-sm text-nightMuted">Page views show up here as they happen.</p>}
          <ol className="mt-2">
            {items.map((it) => {
              if (it.kind === 'payment') {
                const p = it.p;
                return (
                  <FeedRow
                    key={p.id}
                    avatar={<span className="flex h-7 w-7 items-center justify-center rounded-full bg-[#f5b840] text-[13px] font-bold text-[#1b1203]">$</span>}
                    ts={p.ts}
                    now={now}
                    site={one ? null : siteOf(p.site_id)}
                    onClick={p.visitor_id && onOpenVisitor ? () => onOpenVisitor(p.site_id, p.visitor_id!) : undefined}
                  >
                    <span className="font-medium text-nightInk">{p.name || (p.country ? `Someone in ${countryName(p.country)}` : 'Someone')}</span>{' '}
                    {p.type === 'refund' ? 'was refunded' : 'paid'} <span className="font-semibold text-[#f5b840]">{p.label}</span>
                  </FeedRow>
                );
              }
              const e = it.e;
              const v = e.visitor_id ? byVisitor.get(e.visitor_id) : undefined;
              const from = v?.city || countryName(e.country ?? v?.country ?? null);
              return (
                <FeedRow
                  key={e.id}
                  avatar={
                    e.visitor_id ? (
                      <img src={persona(e.visitor_id).avatar} alt="" className="h-7 w-7 rounded-full" style={{ background: persona(e.visitor_id).color }} />
                    ) : (
                      <span className="h-7 w-7 rounded-full bg-nightSoft" />
                    )
                  }
                  ts={e.ts}
                  now={now}
                  site={one ? null : siteOf(e.site_id)}
                  onClick={e.visitor_id && onOpenVisitor ? () => onOpenVisitor(e.site_id, e.visitor_id!) : undefined}
                >
                  <span className="text-nightInk">
                    {flag(e.country ?? v?.country ?? null)} {from}
                  </span>{' '}
                  {e.type === 'goal' ? (
                    <>
                      did <span className="font-medium text-[#c4b5fd]">{e.label}</span>
                    </>
                  ) : (
                    <>
                      opened <span className="break-all font-medium text-nightInk">{e.label}</span>
                    </>
                  )}
                </FeedRow>
              );
            })}
          </ol>
        </section>
      </div>

      {onOpenMap && !map && (
        <div className="shrink-0 border-t border-nightLine p-3">
          <button
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-white/[0.07] px-3 py-2.5 text-sm font-medium text-nightInk transition-colors hover:bg-white/[0.12]"
            onClick={onOpenMap}
            title="Real-time globe (M)"
          >
            <GlobeIcon size={17} /> Watch them on the globe
          </button>
        </div>
      )}
    </div>
  );

  // One or the other is mounted, never both: the map inside is too heavy to keep a hidden copy of.
  if (wide) {
    return (
      <aside className="fixed inset-y-0 right-0 z-30 w-[360px] shadow-rail 2xl:w-[400px]" aria-label="People online now">
        {body}
      </aside>
    );
  }
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50" onMouseDown={onClose}>
      <div className="absolute inset-0 bg-stone-950/40" />
      <aside className="oa-slide-in absolute inset-y-0 right-0 w-[min(360px,92vw)] shadow-rail" onMouseDown={(e) => e.stopPropagation()} aria-label="People online now">
        {body}
      </aside>
    </div>
  );
}

/** One row per clock: the time there, whether the sun is up, the places, and the people. */
export function ZoneList({ zones, now, onOpen }: { zones: Zone[]; now: number; onOpen?: (visitorId: string) => void }) {
  return (
    <ul className="mt-2 divide-y divide-nightLine/70">
      {zones.map((z) => {
        const shift = dayShift(z.zone, now);
        const names = z.places.map(([p]) => p);
        return (
          <li key={z.offset} className="flex h-11 items-center gap-2.5" title={`${fmtOffset(z.offset)}: ${z.places.map(([p, k]) => (k > 1 ? `${p} (${k})` : p)).join(', ')}`}>
            <SunMoon day={z.daylight * 2 >= z.people} />
            <span className="clock w-[70px] shrink-0 text-[15px] font-semibold leading-none">{clock(z.zone, now)}</span>
            <span className="min-w-0 flex-1 truncate text-[13px] text-nightMuted">
              <span className="mr-1.5">{z.countries.slice(0, 2).map((c) => flag(c)).join(' ')}</span>
              <span className="text-nightInk/90">{names.slice(0, 2).join(', ')}</span>
              {names.length > 2 && ` +${names.length - 2}`}
              {shift !== 0 && <span className="ml-1.5 text-[11px]">{shift > 0 ? 'tomorrow' : 'yesterday'}</span>}
            </span>
            <Faces ids={z.ids} onOpen={onOpen} />
          </li>
        );
      })}
    </ul>
  );
}

/** The people in a row, as their avatars: up to three, then how many more (unless the row prints its own count). */
function Faces({ ids, onOpen, more = true }: { ids: string[]; onOpen?: (visitorId: string) => void; more?: boolean }) {
  const face = (id: string) => <img src={persona(id).avatar} alt="" className="h-[22px] w-[22px] rounded-full" style={{ background: persona(id).color }} />;
  return (
    <span className="flex shrink-0 items-center pl-1.5">
      {ids.slice(0, 3).map((id) =>
        onOpen ? (
          <button key={id} className="-ml-1.5 rounded-full ring-2 ring-night transition-transform hover:z-10 hover:scale-125" onClick={() => onOpen(id)} title="Open their visits">
            {face(id)}
          </button>
        ) : (
          <span key={id} className="-ml-1.5 rounded-full ring-2 ring-night">
            {face(id)}
          </span>
        ),
      )}
      {more && ids.length > 3 && <span className="ml-1 text-[11px] font-medium text-nightMuted">+{ids.length - 3}</span>}
    </span>
  );
}

function FeedRow({
  avatar,
  ts,
  now,
  site,
  onClick,
  children,
}: {
  avatar: ReactNode;
  ts: number;
  now: number;
  site?: RailSite | null;
  onClick?: () => void;
  children: ReactNode;
}) {
  const Tag = onClick ? 'button' : 'div';
  return (
    <li>
      <Tag className={`flex w-full items-start gap-2.5 rounded-xl px-2 py-2 text-left text-[13px] leading-snug text-nightMuted ${onClick ? 'hover:bg-white/[0.06]' : ''}`} onClick={onClick}>
        <span className="mt-0.5 shrink-0">{avatar}</span>
        <span className="min-w-0 flex-1">
          {children}
          <span className="mt-0.5 flex items-center gap-1.5 text-[11px]">
            {site && (
              <>
                <Favicon domain={site.domain} size={12} /> {site.name},
              </>
            )}{' '}
            {fmtAgo(now - ts)} ago
          </span>
        </span>
      </Tag>
    </li>
  );
}

/** The button that opens the rail where it isn't pinned: a pill floating at the bottom right. */
export function LivePill({ count, onOpen }: { count: number | null; onOpen: () => void }) {
  return (
    <button
      onClick={onOpen}
      className="fixed bottom-5 right-5 z-40 flex h-11 items-center gap-2.5 rounded-full bg-night pl-4 pr-5 text-sm font-medium text-nightInk shadow-pop transition-transform hover:-translate-y-0.5 xl:hidden"
      aria-label={`${count ?? 0} online now: show who and where`}
    >
      <span className="relative flex h-2 w-2">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-nightLive opacity-60" />
        <span className="relative inline-flex h-2 w-2 rounded-full bg-nightLive" />
      </span>
      <span className="num">{count ?? '–'}</span> online
    </button>
  );
}
