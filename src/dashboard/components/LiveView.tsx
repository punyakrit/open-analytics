import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { displayName, persona } from '../../shared/names';
import { navigate } from '../App';
import { api } from '../lib/api';
import { celebrate, markSeen, PAYMENT_EVENT, type PaymentCelebration } from '../lib/confetti';
import { countryName, flag, fmtAgo, fmtDuration, fmtMoney } from '../lib/format';
import { arrivedVia, visitsOf, type Profile } from '../lib/journey';
import { useApi } from '../lib/useApi';
import { attachDayNight } from '../lib/daynight';
import { clock, zoneFor } from '../lib/tz';
import { byClock, ZoneList } from './LiveRail';
import { playVisitor, unlockAudio } from '../lib/sounds';
import { BrowserIcon, DeviceIcon, Favicon, Flag, OSIcon, SourceIcon } from './Icons';

/** Someone on the site right now. Only where they are and what they're doing: no names, no money. */
interface LiveVisitor {
  visitor_id: string;
  session_id?: string;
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
  /** Their last page view or goal: what decides whether they still count as live. */
  last_active_at?: number;
  pageviews: number;
}

interface FeedItem {
  id: string;
  ts: number;
  type: 'pageview' | 'goal' | 'payment' | 'refund';
  label?: string;
  visitor_id: string | null;
  country: string | null;
  lat: number | null;
  lon: number | null;
}

interface Realtime {
  visitors: LiveVisitor[];
  feed: FeedItem[];
  currency?: string;
  decimals?: number;
}

export interface LiveSite {
  id: string;
  name: string;
  domain: string;
}

// Free vector tiles from OpenFreeMap (no account or API key).
const STYLE = 'https://tiles.openfreemap.org/styles/dark';
const POLL_MS = 5000;
const SPIN_IDLE_MS = 8000;
/** Live = opened a page or completed a goal in the last 10 minutes (matches the server's ONLINE_MS). */
const ACTIVE_MS = 10 * 60_000;

function pref(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) || fallback;
  } catch {
    return fallback;
  }
}
function savePref(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {}
}

/** "now", "4m", "1h": how long ago someone arrived, short enough for the edge of a row. */
function since(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return 'now';
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h`;
}

/** "via ChatGPT", or "came direct" when there was no referrer. */
const via = (source: string) => (!source || source === 'Direct/None' ? 'came direct' : `via ${source}`);

/** "Visitor from Ludhiana", never a name. */
const whoFrom = (v: { city?: string | null; country: string | null }) =>
  `Visitor from ${v.city || countryName(v.country) || 'somewhere'}`;

/**
 * A clean map: English place names only (the dark style otherwise prints every label twice, in Latin and
 * local script), and only places and water, no roads, shops or house numbers.
 */
function simplifyStyle(map: maplibregl.Map) {
  const english = ['coalesce', ['get', 'name:en'], ['get', 'name_en'], ['get', 'name:latin'], ['get', 'name']];
  for (const layer of map.getStyle().layers ?? []) {
    // The same night-blue land and sea as the map on the dashboard, so daylight reads as daylight once the
    // night side is shaded. Roads, parks and buildings go: this map is about people, not streets.
    try {
      if (layer.type === 'background') map.setPaintProperty(layer.id, 'background-color', '#2c3861');
      else if (layer.type === 'fill') {
        if (/water|ocean|sea|lake/i.test(layer.id) && !/way/i.test(layer.id)) map.setPaintProperty(layer.id, 'fill-color', '#0b1124');
        else map.setLayoutProperty(layer.id, 'visibility', 'none');
      } else if (layer.type === 'line') {
        if (/boundary|admin/i.test(layer.id)) map.setPaintProperty(layer.id, 'line-color', '#141b36');
        else map.setLayoutProperty(layer.id, 'visibility', 'none');
      }
    } catch {
      // A layer without that property: leave it.
    }
    if (layer.type !== 'symbol') continue;
    const keep = /place|country|continent|state|city|town|water|ocean|sea|marine/i.test(layer.id) && !/village|hamlet|suburb|neighbo|island_point/i.test(layer.id);
    if (!keep) {
      map.setLayoutProperty(layer.id, 'visibility', 'none');
      continue;
    }
    if (JSON.stringify(map.getLayoutProperty(layer.id, 'text-field') ?? '').includes('name')) {
      map.setLayoutProperty(layer.id, 'text-field', english as maplibregl.ExpressionSpecification);
    }
    try {
      map.setPaintProperty(layer.id, 'text-color', '#aab3cc');
      map.setPaintProperty(layer.id, 'text-halo-color', 'rgba(8,12,28,0.7)');
    } catch {}
  }
  // A soft blue atmosphere around the globe, against the starfield behind the map.
  try {
    map.setSky({
      'sky-color': '#0b1b4a',
      'horizon-color': '#2c5bd8',
      'fog-color': '#0b1b4a',
      'sky-horizon-blend': 0.6,
      'horizon-fog-blend': 0.8,
      'atmosphere-blend': ['interpolate', ['linear'], ['zoom'], 0, 1, 5, 1, 7, 0],
    } as maplibregl.SkySpecification);
  } catch {}
}

/** A pin: the visitor's avatar in a bubble with a tail, their local time above it, and a pulse ring while they're active. */
function pinElement(v: LiveVisitor, onClick: () => void): HTMLElement {
  const p = persona(v.visitor_id);
  // Built with DOM calls rather than an HTML string: nothing from the visitor's data is parsed as markup,
  // and colours set through .style are allowed by the page's Content-Security-Policy (style attributes aren't).
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string) => Object.assign(document.createElement(tag), { className: cls });
  const wrap = el('div', 'ml-pin');
  const pulse = el('span', 'ml-pin-pulse');
  pulse.style.background = p.color;
  const head = el('button', 'ml-pin-head');
  head.style.background = p.color;
  head.title = whoFrom(v);
  const img = el('img', '');
  img.src = p.avatar;
  img.alt = '';
  head.appendChild(img);
  // The time on this person's clock, above their pin.
  const zone = zoneFor(v.country, v.lat, v.lon);
  const time = el('span', 'ml-pin-time');
  if (zone) {
    time.dataset.zone = zone;
    time.textContent = clock(zone);
  }
  for (const part of [pulse, time, head, el('span', 'ml-pin-tail')]) wrap.appendChild(part);
  head.addEventListener('click', (e) => {
    e.stopPropagation();
    onClick();
  });
  return wrap;
}

/**
 * The real-time map page: everyone on the site in the last few minutes, pinned where they are, with a
 * feed of the pages they open. Nothing about money and no visitor names: just where and what.
 */
export default function LiveView({ site, base, onClose, readOnly = true }: { site: LiveSite; base: string; onClose: () => void; readOnly?: boolean }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const mapEl = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const markers = useRef(new Map<string, maplibregl.Marker>());
  const known = useRef<Set<string> | null>(null);
  const interacting = useRef(0);

  const [data, setData] = useState<Realtime | null>(null);
  const seenPayments = useRef(false);
  const [error, setError] = useState('');
  const [projection, setProjection] = useState(() => pref('ml_live_projection', 'globe') as 'globe' | 'mercator');
  const [sound, setSound] = useState(() => pref('ml_live_sound', 'off') === 'on');
  const soundRef = useRef(sound);
  soundRef.current = sound;
  // The two side panels can be closed for a bare map; the choice sticks.
  const [showClocks, setShowClocks] = useState(() => pref('ml_live_clocks', 'on') === 'on');
  const [showFeed, setShowFeed] = useState(() => pref('ml_live_feed', 'on') === 'on');
  // Who was already here when the page opened: only people arriving after that get the "just arrived" flash.
  const firstIds = useRef<Set<string> | null>(null);
  const [selected, setSelected] = useState<LiveVisitor | null>(null);
  const [, tick] = useState(0);

  // ---- data
  const load = useCallback(async () => {
    try {
      const d = await api<Realtime>(`${base}/${site.id}/realtime`);
      const ids = new Set(d.visitors.map((v) => v.visitor_id));
      if (known.current && soundRef.current && [...ids].some((id) => !known.current!.has(id))) playVisitor();
      known.current = ids;
      if (!firstIds.current) firstIds.current = ids;
      // Pages and goals only: payments and refunds don't belong on this map.
      // Payments only reach the owner. One that turns up while the globe is open throws confetti and lands on the
      // globe where the buyer is; ones already there when it opened are history.
      const pays = (d.feed as (FeedItem & { amount?: number })[]).filter((f) => f.type === 'payment');
      if (!seenPayments.current) markSeen(pays.map((f) => f.id));
      else
        for (const f of pays)
          celebrate({
            id: f.id,
            amount: f.amount ?? 0,
            label: fmtMoney(f.amount ?? 0, d.currency ?? 'USD', d.decimals ?? 2),
            lat: f.lat,
            lon: f.lon,
            country: f.country,
          });
      seenPayments.current = true;
      // Pages and goals only in the feed below.
      setData({ visitors: d.visitors, feed: d.feed.filter((f) => f.type === 'pageview' || f.type === 'goal') });
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  }, [site.id, base]);

  useEffect(() => {
    load();
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') load();
      tick((n) => n + 1);
    }, POLL_MS);
    // Polling pauses in a background tab; coming back must show now, not what was live when you left.
    const onVisible = () => document.visibilityState === 'visible' && load();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load]);

  const projectionRef = useRef(projection);
  projectionRef.current = projection;

  // ---- map
  useEffect(() => {
    if (!mapEl.current) return;
    const map = new maplibregl.Map({
      container: mapEl.current,
      style: STYLE,
      center: [60, 22],
      zoom: 1.6,
      attributionControl: { compact: true },
    });
    mapRef.current = map;
    let stopDayNight: (() => void) | undefined;
    map.on('style.load', () => {
      try {
        map.setProjection({ type: projectionRef.current });
      } catch {}
      simplifyStyle(map);
      // The night side of the Earth and the sun, under the place names.
      if (!stopDayNight) {
        try {
          stopDayNight = attachDayNight(map, { rgb: [0, 2, 10], alpha: 0.62, before: map.getStyle().layers?.find((l) => l.type === 'symbol')?.id });
        } catch {}
      }
    });
    // The credits start folded behind their "i" button, so on a phone they don't sit on the arrivals list.
    map.once('load', () => {
      const credits = mapEl.current?.querySelector('.maplibregl-ctrl-attrib');
      credits?.classList.remove('maplibregl-compact-show');
      credits?.removeAttribute('open');
    });
    const touched = () => (interacting.current = Date.now());
    map.on('mousedown', touched);
    map.on('touchstart', touched);
    map.on('wheel', touched);
    map.on('click', () => setSelected(null));

    // A payment: fly to where the buyer is and drop a gold ring with the amount there.
    const onPay = (e: Event) => {
      const p = (e as CustomEvent<PaymentCelebration>).detail;
      if (p.lat == null || p.lon == null) return;
      interacting.current = Date.now();
      map.flyTo({ center: [p.lon, p.lat], zoom: Math.max(map.getZoom(), 2.6), duration: 1800 });
      const burst = document.createElement('div');
      burst.className = 'oa-pay-burst';
      const tag = document.createElement('b');
      tag.textContent = `${p.label} ${flag(p.country ?? null)}`;
      for (const part of [document.createElement('i'), document.createElement('i'), tag]) burst.appendChild(part);
      const m = new maplibregl.Marker({ element: burst }).setLngLat([p.lon, p.lat]).addTo(map);
      setTimeout(() => m.remove(), 7_500);
    };
    window.addEventListener(PAYMENT_EVENT, onPay);

    // A slow spin while nobody's touching it.
    let raf = 0;
    const spin = () => {
      if (projectionRef.current === 'globe' && Date.now() - interacting.current > SPIN_IDLE_MS && !map.isMoving()) {
        const c = map.getCenter();
        map.setCenter([c.lng + 0.035, c.lat]);
      }
      raf = requestAnimationFrame(spin);
    };
    raf = requestAnimationFrame(spin);
    return () => {
      window.removeEventListener(PAYMENT_EVENT, onPay);
      stopDayNight?.();
      cancelAnimationFrame(raf);
      markers.current.forEach((m) => m.remove());
      markers.current.clear();
      map.remove();
      mapRef.current = null;
    };
  }, []);

  useEffect(() => {
    savePref('ml_live_projection', projection);
    try {
      if (mapRef.current?.isStyleLoaded()) mapRef.current.setProjection({ type: projection });
    } catch {}
  }, [projection]);
  useEffect(() => savePref('ml_live_sound', sound ? 'on' : 'off'), [sound]);
  useEffect(() => savePref('ml_live_clocks', showClocks ? 'on' : 'off'), [showClocks]);
  useEffect(() => savePref('ml_live_feed', showFeed ? 'on' : 'off'), [showFeed]);

  const select = useCallback((v: LiveVisitor) => {
    interacting.current = Date.now();
    setSelected(v);
    if (v.lat !== null && v.lon !== null) {
      mapRef.current?.flyTo({ center: [v.lon, v.lat], zoom: Math.max(mapRef.current.getZoom(), 3.2), duration: 1400 });
    }
  }, []);

  // ---- one pin per visitor
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !data) return;
    const live = new Set<string>();
    for (const v of data.visitors) {
      if (v.lat === null || v.lon === null) continue;
      live.add(v.visitor_id);
      const existing = markers.current.get(v.visitor_id);
      if (existing) existing.setLngLat([v.lon, v.lat]);
      else {
        const m = new maplibregl.Marker({ element: pinElement(v, () => select(v)), anchor: 'bottom' }).setLngLat([v.lon, v.lat]).addTo(map);
        markers.current.set(v.visitor_id, m);
      }
    }
    for (const [id, m] of markers.current) {
      if (!live.has(id)) {
        m.remove();
        markers.current.delete(id);
      }
    }
  }, [data, select]);

  useEffect(() => {
    for (const [id, m] of markers.current) {
      m.getElement().classList.toggle('is-active', id === selected?.visitor_id);
      const time = m.getElement().querySelector<HTMLElement>('.ml-pin-time');
      if (time?.dataset.zone) time.textContent = clock(time.dataset.zone);
    }
  }, [selected, data]);

  // ---- keyboard: Esc closes the card, then the page
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || document.fullscreenElement) return;
      if (selected) setSelected(null);
      else onClose();
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, [onClose, selected]);

  // Re-checked against this browser's clock on every tick, so nobody idle for 10+ minutes lingers on the
  // map even if a refresh is late.
  const cutoff = Date.now() - ACTIVE_MS;
  const visitors = (data?.visitors ?? []).filter((v) => (v.last_active_at ?? v.last_seen_at) > cutoff);
  const recentFeed = (data?.feed ?? []).filter((f) => f.ts > cutoff);
  // Arrivals only: who turned up and from where, newest first. What they do next lives on their card.
  const arrivals = useMemo(() => [...visitors].sort((a, b) => b.started_at - a.started_at).slice(0, 30), [visitors]);

  const card = selected ? (visitors.find((v) => v.visitor_id === selected.visitor_id) ?? selected) : null;
  const cardOnline = !!card && visitors.some((v) => v.visitor_id === card.visitor_id);
  const cardActivity = card ? recentFeed.filter((f) => f.visitor_id === card.visitor_id).slice(0, 8) : [];

  const panel = 'rounded-2xl border border-white/10 bg-night/85 text-nightInk shadow-2xl backdrop-blur-md';
  const now = Date.now();
  const clocks = byClock(visitors, now);
  const iconBtn = 'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-nightMuted transition hover:bg-white/10 hover:text-nightInk';
  const closeIcon = (size: number) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
      <path d="M18 6 6 18M6 6l12 12" />
    </svg>
  );
  const pill = `flex h-9 items-center gap-2 px-3 text-xs font-medium text-nightMuted transition-colors hover:text-nightInk ${panel}`;

  return (
    <div ref={rootRef} className="ml-stars fixed inset-0 z-50 overflow-hidden">
      <div className="absolute inset-0">
        <div ref={mapEl} className="h-full w-full" />
      </div>

      {/* How many people are on the site, and the map controls: one small bar */}
      <div className={`absolute left-3 right-[68px] top-3 flex h-12 items-center pl-4 pr-1.5 sm:left-4 sm:right-auto sm:top-4 ${panel}`}>
        <span className="relative flex h-2 w-2 shrink-0" title="Opened a page in the last 10 minutes">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-nightLive opacity-60 motion-reduce:hidden" />
          <span className="relative inline-flex h-2 w-2 rounded-full bg-nightLive" />
        </span>
        <span className="ml-2.5 min-w-0 flex-1 truncate text-sm text-nightMuted">
          <b className="figure mr-1 text-[17px] font-semibold text-nightInk">{data ? visitors.length : '–'}</b>
          {visitors.length === 1 ? 'person' : 'people'} on <span className="font-medium text-nightInk">{site.domain}</span>
        </span>
        <span className="mx-2 h-5 w-px shrink-0 bg-white/10" />
        <button
          className={iconBtn}
          title={sound ? 'Sound on: a chime for each new visitor' : 'Sound off'}
          aria-pressed={sound}
          onClick={() => {
            unlockAudio();
            setSound((s) => !s);
          }}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M11 5 6 9H2v6h4l5 4V5Z" />
            {sound ? <path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14" /> : <path d="m22 9-6 6M16 9l6 6" />}
          </svg>
        </button>
        <button className={`${iconBtn} w-9 text-[11px] font-bold`} title={projection === 'globe' ? 'Flat map' : '3D globe'} onClick={() => setProjection((p) => (p === 'globe' ? 'mercator' : 'globe'))}>
          {projection === 'globe' ? '2D' : '3D'}
        </button>
        <button className={iconBtn} title="Full screen" onClick={() => (document.fullscreenElement ? document.exitFullscreen() : rootRef.current?.requestFullscreen())}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3" />
          </svg>
        </button>
      </div>
      {error && <p className="absolute left-4 top-[68px] rounded-lg bg-black/50 px-2 py-1 text-xs text-red-300 sm:top-[72px]">{error}</p>}

      <button className={`absolute right-3 top-3 flex h-12 w-12 items-center justify-center text-nightMuted hover:text-nightInk sm:right-4 sm:top-4 ${panel}`} title="Close (Esc)" onClick={onClose}>
        {closeIcon(18)}
      </button>

      {/* The person you clicked: a sheet at the bottom on phones, a card on the right on bigger screens */}
      {card && (
        <div
          className={`absolute inset-x-3 bottom-3 z-20 flex max-h-[70%] flex-col overflow-hidden sm:inset-x-auto sm:bottom-auto sm:right-4 sm:top-20 sm:max-h-[calc(100%-6.5rem)] sm:w-[340px] ${panel}`}
        >
          <PersonPanel
            key={card.visitor_id}
            card={card}
            online={cardOnline}
            recent={cardActivity}
            site={site}
            readOnly={readOnly}
            onClose={() => setSelected(null)}
            iconBtn={iconBtn}
          />
        </div>
      )}

      {/* The clocks of everyone online. Closable; it folds into a small button. */}
      {!card &&
        (showClocks ? (
          <div className={`absolute right-4 top-20 z-10 hidden max-h-[calc(100%-6.5rem)] w-[320px] flex-col overflow-hidden sm:flex ${panel}`}>
            <div className="flex h-11 shrink-0 items-center gap-2 pl-4 pr-1.5">
              <h3 className="flex-1 text-[13px] font-medium">Their local time</h3>
              {clocks.zones.length > 0 && (
                <span className="text-[11px] text-nightMuted">
                  {clocks.daylight} day, {clocks.dark} night
                </span>
              )}
              <button className={iconBtn} title="Hide local time" onClick={() => setShowClocks(false)}>
                {closeIcon(14)}
              </button>
            </div>
            <div className="rail-scroll min-h-0 flex-1 overflow-y-auto px-4 pb-2">
              {!clocks.zones.length && <p className="pb-2 text-sm text-nightMuted">Their clocks show up here as people arrive.</p>}
              <ZoneList
                zones={clocks.zones}
                now={now}
                onOpen={(id) => {
                  const v = visitors.find((x) => x.visitor_id === id);
                  if (v) select(v);
                }}
              />
            </div>
          </div>
        ) : (
          <button className={`absolute right-4 top-20 z-10 hidden sm:flex ${pill}`} onClick={() => setShowClocks(true)} title="Show local time">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <circle cx="12" cy="12" r="9" />
              <path d="M12 7v5l3 2" />
            </svg>
            Local time
          </button>
        ))}

      {/* Who just arrived, newest first. Closable too. */}
      {showFeed ? (
        <div
          className={`absolute bottom-3 left-3 right-14 flex max-h-[32%] flex-col sm:bottom-4 sm:left-4 sm:right-auto sm:max-h-[42%] sm:w-[300px] ${card ? 'hidden sm:flex' : ''} ${panel}`}
        >
          <div className="flex h-10 shrink-0 items-center gap-2 pl-3.5 pr-1">
            <h3 className="flex-1 text-[13px] font-medium">Just arrived</h3>
            <button className={iconBtn} title="Hide" onClick={() => setShowFeed(false)}>
              {closeIcon(14)}
            </button>
          </div>
          <ol className="rail-scroll min-h-0 flex-1 overflow-y-auto px-1.5 pb-1.5">
            {!data && <li className="px-2 pb-3 text-sm text-nightMuted">Connecting…</li>}
            {data && !arrivals.length && <li className="px-2 pb-3 text-sm text-nightMuted">New visitors show up here the moment they arrive.</li>}
            {arrivals.map((v) => {
              const p = persona(v.visitor_id);
              const fresh = !!firstIds.current && !firstIds.current.has(v.visitor_id);
              return (
                <li key={v.visitor_id}>
                  <button
                    onClick={() => select(v)}
                    className={`flex w-full items-center gap-2.5 rounded-xl px-2 py-1.5 text-left transition-colors hover:bg-white/10 ${fresh ? 'oa-arrive' : ''} ${
                      v.visitor_id === selected?.visitor_id ? 'bg-white/10' : ''
                    }`}
                  >
                    <img src={p.avatar} alt="" className="h-7 w-7 shrink-0 rounded-full" style={{ background: p.color }} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] text-nightInk">
                        {flag(v.country)} {v.city || countryName(v.country) || 'Somewhere'}
                      </span>
                      <span className="flex min-w-0 items-center gap-1.5 text-[11px] text-nightMuted">
                        <SourceIcon source={v.source} domain={v.referrer_domain} size={11} />
                        <span className="truncate">{via(v.source)}</span>
                      </span>
                    </span>
                    <span className="shrink-0 text-[11px] tabular-nums text-nightMuted">{since(now - v.started_at)}</span>
                  </button>
                </li>
              );
            })}
          </ol>
        </div>
      ) : (
        <button className={`absolute bottom-3 left-3 sm:bottom-4 sm:left-4 ${card ? 'hidden sm:flex' : ''} ${pill}`} onClick={() => setShowFeed(true)} title="Show who just arrived">
          <span className="h-2 w-2 rounded-full bg-nightLive" />
          Just arrived
        </button>
      )}
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-2">
      <dt className="w-20 shrink-0 text-nightMuted">{label}</dt>
      <dd className="flex min-w-0 flex-1 flex-wrap items-start gap-x-3 gap-y-1">{children}</dd>
    </div>
  );
}

function Item({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <span className="flex min-w-0 items-start gap-1.5">
      <span className="mt-0.5 shrink-0">{icon}</span>
      <span className="min-w-0">{children}</span>
    </span>
  );
}

/**
 * The person you clicked on the globe. Everyone sees where they are and what they're doing now; the owner also
 * sees their whole story: how they first found the site, this visit step by step, and the visits before it.
 */
function PersonPanel({
  card,
  online,
  recent,
  site,
  readOnly,
  onClose,
  iconBtn,
}: {
  card: LiveVisitor;
  online: boolean;
  recent: FeedItem[];
  site: LiveSite;
  readOnly: boolean;
  onClose: () => void;
  iconBtn: string;
}) {
  const { data: p } = useApi<Profile & { currency: string; decimals: number }>(readOnly ? null : `/api/sites/${site.id}/visitors/${card.visitor_id}`);
  const journey = p ? visitsOf(p) : null;
  const visits = journey?.visits ?? [];
  const first = visits[0]?.session;
  // This visit: the one they're in now, else their latest.
  const current = visits.find((v) => v.session.id === card.session_id) ?? visits.at(-1);
  const earlier = visits.filter((v) => v !== current).reverse();
  const money = (minor: number) => fmtMoney(minor, p?.currency ?? 'USD', p?.decimals ?? 2);
  const spent = p?.payments.reduce((n, x) => n + x.amount, 0) ?? 0;
  const name = p?.visitor?.name || p?.visitor?.email ? displayName(card.visitor_id, p?.visitor?.name, p?.visitor?.email) : whoFrom(card);
  const active = card.last_active_at ?? card.last_seen_at;
  const time = (ts: number) => new Intl.DateTimeFormat('en', { hour: 'numeric', minute: '2-digit' }).format(ts);
  const date = (ts: number) => new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short' }).format(ts);

  return (
    <div className="rail-scroll min-h-0 flex-1 overflow-y-auto p-4">
      <div className="flex items-start gap-3">
        <img src={persona(card.visitor_id).avatar} alt="" className="h-12 w-12 shrink-0 rounded-full" style={{ background: persona(card.visitor_id).color }} />
        <div className="min-w-0 flex-1">
          <div className="wordmark truncate text-[17px] font-bold">{name}</div>
          <div className="flex flex-wrap items-center gap-x-2 text-xs text-nightMuted">
            {online ? (
              <span className="flex items-center gap-1.5">
                <span className="h-1.5 w-1.5 rounded-full bg-nightLive" /> Active {Date.now() - active < 60_000 ? 'just now' : `${fmtAgo(Date.now() - active)} ago`}
              </span>
            ) : (
              'Left the site'
            )}
            {spent > 0 && <span className="rounded-full bg-[#f5b840] px-1.5 py-px font-semibold text-[#1b1203]">Customer, {money(spent)}</span>}
          </div>
        </div>
        <button className={iconBtn} title="Close (Esc)" onClick={onClose}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M18 6 6 18M6 6l12 12" />
          </svg>
        </button>
      </div>

      <dl className="mt-4 space-y-1.5 text-[13px]">
        <Row label="Location">
          <Item icon={<Flag cc={card.country} size={14} />}>{[card.city, card.region, countryName(card.country)].filter(Boolean).join(', ') || 'Unknown'}</Item>
        </Row>
        <Row label="Device">
          {card.device && <Item icon={<DeviceIcon name={card.device} size={14} />}>{card.device}</Item>}
          {card.os && <Item icon={<OSIcon name={card.os} size={14} />}>{card.os}</Item>}
          {card.browser && <Item icon={<BrowserIcon name={card.browser} size={14} />}>{card.browser}</Item>}
        </Row>
        <Row label="Now on">
          <span className="break-all font-medium text-nightInk">{card.page ?? '/'}</span>
        </Row>
      </dl>

      {/* How they first found the site */}
      <div className="mt-4 rounded-xl bg-white/[0.06] p-3">
        <p className="text-xs text-nightMuted">{first && first.id !== card.session_id ? `First found ${site.domain}` : 'Came to the site'}</p>
        <p className="mt-1 flex items-center gap-2 text-sm font-semibold">
          <SourceIcon source={(first ?? card).source} domain={(first ?? card).referrer_domain} size={15} />
          {arrivedVia({ ...(first ?? { source: card.source, utm_campaign: null, ref: null }) } as never).direct ? 'Directly (typed or bookmarked)' : `Through ${(first ?? card).source}`}
        </p>
        {first && (
          <p className="mt-0.5 text-xs text-nightMuted">
            {date(first.started_at)}, landed on <span className="text-nightInk">{first.entry_page ?? '/'}</span>
            {visits.length > 1 && `, came back ${visits.length - 1 === 1 ? 'once' : `${visits.length - 1} times`}`}
          </p>
        )}
      </div>

      {/* This visit, step by step */}
      <h3 className="mt-5 text-[13px] font-medium">This visit</h3>
      <p className="text-xs text-nightMuted">
        {card.pageviews} page{card.pageviews === 1 ? '' : 's'} in {fmtDuration(Math.max(0, card.last_seen_at - card.started_at)) || 'a moment'}, from {card.source}
      </p>
      <ol className="mt-2 space-y-0.5">
        {(current?.steps ?? []).slice(-14).map((st, i) => (
          <li key={i} className="flex items-start gap-2.5 rounded-lg px-1 py-1 text-[13px]">
            <span className="mt-px w-4 shrink-0 text-center" aria-hidden="true">
              {st.kind === 'page' ? '·' : st.kind === 'goal' ? '🎯' : st.kind === 'outbound' ? '↗' : '💰'}
            </span>
            <span className="min-w-0 flex-1 break-all">
              {st.kind === 'page' ? (
                <>
                  {st.path}
                  {st.times > 1 && <span className="text-nightMuted"> ×{st.times}</span>}
                </>
              ) : st.kind === 'goal' ? (
                <span className="font-medium text-[#c4b5fd]">{st.name}</span>
              ) : st.kind === 'outbound' ? (
                <span className="text-nightMuted">left for {st.to.replace(/^https?:\/\/(www\.)?/, '')}</span>
              ) : (
                <span className="font-semibold text-[#f5b840]">Paid {money(st.payment.amount)}</span>
              )}
            </span>
            <span className="shrink-0 text-[11px] text-nightMuted">{time(st.ts)}</span>
          </li>
        ))}
        {/* Public viewers (and the moment before the profile loads) see the last 10 minutes from the live feed. */}
        {!current &&
          recent.map((f) => (
            <li key={f.id} className="flex items-start gap-2.5 px-1 py-1 text-[13px]">
              <span className="mt-px w-4 shrink-0 text-center" aria-hidden="true">
                {f.type === 'goal' ? '🎯' : '·'}
              </span>
              <span className="min-w-0 flex-1 break-all">{f.type === 'goal' ? <span className="text-[#c4b5fd]">{f.label}</span> : f.label}</span>
              <span className="shrink-0 text-[11px] text-nightMuted">{fmtAgo(Date.now() - f.ts)} ago</span>
            </li>
          ))}
        {!current && !recent.length && <li className="px-1 py-1 text-xs text-nightMuted">{readOnly ? 'No page views in the last 10 minutes.' : 'Loading their visit…'}</li>}
      </ol>

      {/* Earlier visits */}
      {earlier.length > 0 && (
        <>
          <h3 className="mt-5 text-[13px] font-medium">Before this</h3>
          <ul className="mt-2 space-y-1">
            {earlier.slice(0, 6).map((v) => (
              <li key={v.session.id} className="flex items-center gap-2.5 rounded-lg bg-white/[0.04] px-2.5 py-2 text-[13px]">
                <SourceIcon source={v.session.source} domain={v.session.referrer_domain} size={14} />
                <span className="min-w-0 flex-1 truncate">
                  {arrivedVia(v.session).direct ? 'Direct' : v.session.source}
                  <span className="text-nightMuted">
                    , {v.session.pageviews} page{v.session.pageviews === 1 ? '' : 's'}
                  </span>
                  {v.paid > 0 && <span className="font-semibold text-[#f5b840]">, paid {money(v.paid)}</span>}
                </span>
                <span className="shrink-0 text-[11px] text-nightMuted">{date(v.session.started_at)}</span>
              </li>
            ))}
          </ul>
          {earlier.length > 6 && <p className="mt-1 px-1 text-xs text-nightMuted">and {earlier.length - 6} more</p>}
        </>
      )}

      {!readOnly && (
        <button
          className="mt-5 w-full rounded-xl bg-white/[0.08] px-3 py-2.5 text-sm font-medium transition-colors hover:bg-white/[0.14]"
          onClick={() => navigate(`/site/${site.id}?visitor=${encodeURIComponent(card.visitor_id)}`)}
        >
          Open their full profile
        </button>
      )}
    </div>
  );
}
