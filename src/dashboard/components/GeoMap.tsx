import type { FeatureCollection, Point } from 'geojson';
import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { useEffect, useRef, useState } from 'react';
import type { GeoPoint } from '../lib/api';
import { PAYMENT_EVENT, type PaymentCelebration } from '../lib/confetti';
import { attachDayNight } from '../lib/daynight';
import { countryName, flag, fmtNumber, fmtPct } from '../lib/format';
import { hourLabel, lonAtHour } from '../lib/sun';
import { useTheme } from '../lib/theme';
import { clock, zoneFor } from '../lib/tz';
import type { LiveVisitor } from '../lib/useRealtime';

// Free vector tiles from OpenFreeMap (no account or API key); recoloured below to sit on the page.
const STYLE = 'https://tiles.openfreemap.org/styles/positron';
const WORLD: [[number, number], [number, number]] = [
  [-168, -52],
  [180, 76],
];

/**
 * Where the map sits decides its colours. `page`: a card on the dashboard, in the page's own light or dark.
 * `night`: the live rail, which is the night side of the page in both themes.
 */
export type MapTone = 'page' | 'night';
const TONES: Record<MapTone, { land: string; water: string; line: string; text: string; dot: string; ring: string; pick: string; shade: [number, number, number]; dark: number }> = {
  page: { land: 'stone-100', water: 'surface', line: 'stone-300', text: 'stone-500', dot: 'visitors', ring: 'surface', pick: 'ink', shade: [13, 19, 36], dark: 0.24 },
  night: { land: '#34416f', water: 'night', line: 'night', text: 'nightMuted', dot: '#a3b1ff', ring: 'night', pick: 'nightInk', shade: [5, 8, 20], dark: 0.74 },
};

/** A colour token's current value, or the colour itself when it is already one. */
const css = (name: string) => (name.startsWith('#') ? name : `rgb(${getComputedStyle(document.documentElement).getPropertyValue(`--${name}`).trim()})`);

/**
 * Strip the base map down to land, water and country lines in the page's own colours, with English names for
 * countries and big cities only. Runs again whenever the theme changes.
 */
function paint(map: maplibregl.Map, tone: MapTone, labels: boolean) {
  const t = TONES[tone];
  const land = css(t.land);
  const english = ['coalesce', ['get', 'name:en'], ['get', 'name_en'], ['get', 'name:latin'], ['get', 'name']];
  for (const layer of map.getStyle().layers ?? []) {
    const id = layer.id;
    // Our own layers (the night shade, the visitor circles) are not part of the base map.
    if (id.startsWith('oa-') || id.startsWith('visits')) continue;
    const hide = () => map.setLayoutProperty(id, 'visibility', 'none');
    try {
      if (layer.type === 'background') map.setPaintProperty(id, 'background-color', land);
      else if (layer.type === 'fill') {
        if (/water|ocean|sea|lake/i.test(id) && !/way/i.test(id)) map.setPaintProperty(id, 'fill-color', css(t.water));
        else hide();
      } else if (layer.type === 'line') {
        if (/boundary|admin/i.test(id) && !/state|province|disputed|_[4-9]|level.?[4-9]/i.test(id)) {
          map.setPaintProperty(id, 'line-color', css(t.line));
          map.setPaintProperty(id, 'line-opacity', 0.9);
        } else hide();
      } else if (layer.type === 'symbol') {
        const keep = labels && (/country|continent/i.test(id) || /place.*(city|capital)/i.test(id));
        if (!keep || /village|hamlet|suburb|town|state/i.test(id)) {
          hide();
          continue;
        }
        if (JSON.stringify(map.getLayoutProperty(id, 'text-field') ?? '').includes('name')) {
          map.setLayoutProperty(id, 'text-field', english as maplibregl.ExpressionSpecification);
        }
        map.setPaintProperty(id, 'text-color', css(t.text));
        map.setPaintProperty(id, 'text-halo-color', land);
        map.setPaintProperty(id, 'text-halo-width', 1.2);
      } else if (layer.type !== 'circle') hide();
    } catch {
      // A layer without that property: leave it.
    }
  }
}

function toGeoJson(points: GeoPoint[]): FeatureCollection {
  const max = Math.max(1, ...points.map((p) => p.visitors));
  const total = points.reduce((n, p) => n + p.visitors, 0) || 1;
  return {
    type: 'FeatureCollection',
    features: points.map((p) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [p.lon, p.lat] },
      // Area, not radius, follows the count: radius grows with the square root.
      properties: { visitors: p.visitors, city: p.city ?? '', country: p.country ?? '', share: p.visitors / total, r: 2.5 + 13 * Math.sqrt(p.visitors / max) },
    })),
  };
}

/** Text in a popup, built with DOM calls so nothing from the data is ever parsed as markup. */
function popupContent(props: Record<string, any>, clickable: boolean): HTMLElement {
  const el = (tag: string, cls: string, text?: string) => Object.assign(document.createElement(tag), { className: cls, textContent: text ?? '' });
  const box = el('div', 'oa-pop');
  const place = [props.city, countryName(props.country || null)].filter(Boolean).join(', ');
  box.appendChild(el('div', 'oa-pop-title', `${flag(props.country || null)} ${place || 'Unknown place'}`));
  const row = el('div', 'oa-pop-row');
  row.appendChild(el('span', '', `${fmtNumber(props.visitors)} visitor${props.visitors === 1 ? '' : 's'}`));
  row.appendChild(el('span', 'oa-pop-muted', fmtPct(props.share, 1)));
  box.appendChild(row);
  if (clickable) box.appendChild(el('div', 'oa-pop-muted', 'Click to filter by this city'));
  return box;
}

/** What a green dot says when you point at it: the place, how many are there, and the time on their clocks. */
function livePopup(g: { ids: string[]; city: string | null; country: string | null; at: [number, number] }, clickable: boolean): HTMLElement {
  const el = (tag: string, cls: string, text?: string) => Object.assign(document.createElement(tag), { className: cls, textContent: text ?? '' });
  const box = el('div', 'oa-pop');
  box.appendChild(el('div', 'oa-pop-title', `${flag(g.country)} ${g.city || countryName(g.country) || 'Unknown place'}`));
  const zone = zoneFor(g.country, g.at[1], g.at[0]);
  const row = el('div', 'oa-pop-row');
  row.appendChild(el('span', '', `${g.ids.length} online now`));
  if (zone) row.appendChild(el('span', 'oa-pop-muted', `${clock(zone)} there`));
  box.appendChild(row);
  if (clickable) box.appendChild(el('div', 'oa-pop-muted', g.ids.length > 1 ? 'Click to open the latest of them' : 'Click to open their visits'));
  return box;
}

/** The hours written along the bottom of the map: each sits at the longitude where the clock reads it right now. */
interface Tick {
  x: number;
  hour: number;
}
function hourTicks(map: maplibregl.Map): Tick[] {
  const width = map.getContainer().clientWidth;
  const perHour = Math.abs(map.project([15, 0]).x - map.project([0, 0]).x);
  const step = [1, 2, 3, 6, 12].find((n) => perHour * n >= 44) ?? 12;
  const ticks: Tick[] = [];
  for (let hour = 0; hour < 24; hour += step) {
    const x = map.project([lonAtHour(hour), 0]).x;
    if (x > 16 && x < width - 30) ticks.push({ x, hour });
  }
  return ticks.sort((a, b) => a.x - b.x).filter((t, i, all) => i === 0 || t.x - all[i - 1].x >= 40);
}

/**
 * The world map: a circle wherever visitors were in the chosen dates (bigger = more people), a pulsing dot for
 * each place someone is online right now, and a gold ring where a payment just came from. The night side of the
 * Earth is shaded, the sun sits where it is overhead, and the local time runs along the bottom edge.
 */
export default function GeoMap({
  points,
  live,
  selectedCity,
  onPick,
  onLive,
  tone = 'page',
  fixed = false,
}: {
  points: GeoPoint[] | null;
  live: LiveVisitor[] | null;
  selectedCity?: string;
  /** Click a circle: filter the dashboard by that place. */
  onPick?: (p: { city: string | null; country: string | null }) => void;
  /** Click a green dot: the people online there, most recently active first. */
  onLive?: (visitorIds: string[]) => void;
  tone?: MapTone;
  /** A map that stays put while the page scrolls (the rail): scrolling over it zooms straight away, and it has no buttons. */
  fixed?: boolean;
}) {
  const el = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const liveMarkers = useRef(new Map<string, maplibregl.Marker>());
  const liveIds = useRef(new Map<string, { ids: string[]; city: string | null; country: string | null; at: [number, number] }>());
  const [ticks, setTicks] = useState<Tick[]>([]);
  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;
  const onLiveRef = useRef(onLive);
  onLiveRef.current = onLive;
  const theme = useTheme();

  // ---- the map itself, once
  useEffect(() => {
    if (!el.current) return;
    const box = el.current;
    const t = TONES[tone];
    let map: maplibregl.Map;
    try {
      map = new maplibregl.Map({
        container: box,
        style: STYLE,
        bounds: WORLD,
        fitBoundsOptions: { padding: fixed ? 4 : 8 },
        renderWorldCopies: false,
        attributionControl: { compact: true },
        cooperativeGestures: !fixed,
        dragRotate: false,
        pitchWithRotate: false,
        touchPitch: false,
        maxZoom: 9,
      });
    } catch {
      setFailed(true);
      return;
    }
    mapRef.current = map;
    let stopDayNight: (() => void) | undefined;
    let ruleTimer: ReturnType<typeof setInterval> | undefined;
    if (!fixed) map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
    map.on('error', (e) => {
      // Tiles that fail to load (offline, blocked) leave a blank map: say so instead.
      if (!map.loaded() && /style|Failed to fetch/i.test(String(e.error?.message ?? ''))) setFailed(true);
    });
    map.on('load', () => {
      paint(map, tone, !fixed);
      // The credits start folded behind their "i" button, so they never sit on top of the dots.
      const credits = box.querySelector('.maplibregl-ctrl-attrib');
      credits?.classList.remove('maplibregl-compact-show');
      credits?.removeAttribute('open');

      // Night and the sun, under the place names and the dots.
      const firstLabel = map.getStyle().layers?.find((l) => l.type === 'symbol')?.id;
      stopDayNight = attachDayNight(map, { rgb: t.shade, alpha: t.dark, before: firstLabel });
      const rule = () => setTicks(hourTicks(map));
      rule();
      map.on('move', rule);
      map.on('resize', rule);
      ruleTimer = setInterval(rule, 60_000);

      map.addSource('visits', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
      const grow = (extra: number): maplibregl.ExpressionSpecification =>
        ['interpolate', ['linear'], ['zoom'], 0, ['+', extra, ['*', fixed ? 0.42 : 0.85, ['get', 'r']]], 4, ['+', extra, ['*', fixed ? 1.2 : 1.5, ['get', 'r']]], 8, ['+', extra, ['*', 2.2, ['get', 'r']]]];
      map.addLayer({
        id: 'visits',
        type: 'circle',
        source: 'visits',
        paint: {
          'circle-radius': grow(0),
          'circle-color': css(t.dot),
          'circle-opacity': tone === 'night' ? 0.45 : 0.5,
          'circle-stroke-color': css(t.ring),
          'circle-stroke-width': 1,
          'circle-stroke-opacity': 0.9,
        },
        layout: { 'circle-sort-key': ['-', 0, ['get', 'visitors']] },
      });
      map.addLayer({
        id: 'visits-selected',
        type: 'circle',
        source: 'visits',
        filter: ['==', ['get', 'city'], '\u0000'],
        paint: { 'circle-radius': grow(3), 'circle-color': 'rgba(0,0,0,0)', 'circle-stroke-color': css(t.pick), 'circle-stroke-width': 2 },
      });

      const popup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 10, className: 'oa-popup', maxWidth: '240px' });
      map.on('mousemove', 'visits', (e) => {
        const f = e.features?.[0];
        if (!f) return;
        map.getCanvas().style.cursor = onPickRef.current ? 'pointer' : '';
        popup
          .setLngLat((f.geometry as Point).coordinates as [number, number])
          .setDOMContent(popupContent(f.properties ?? {}, !!onPickRef.current && !!f.properties?.city))
          .addTo(map);
      });
      map.on('mouseleave', 'visits', () => {
        map.getCanvas().style.cursor = '';
        popup.remove();
      });
      map.on('click', 'visits', (e) => {
        const p = e.features?.[0]?.properties;
        if (!p || !onPickRef.current) return;
        popup.remove();
        onPickRef.current({ city: p.city || null, country: p.country || null });
      });
      setReady(true);
    });

    // A payment somewhere on the page: a gold ring and the amount where the buyer is, for a few seconds.
    const onPay = (e: Event) => {
      const p = (e as CustomEvent<PaymentCelebration>).detail;
      if (p.lat == null || p.lon == null) return;
      const burst = document.createElement('div');
      burst.className = 'oa-pay-burst';
      const tag = document.createElement('b');
      tag.textContent = `${p.label} ${flag(p.country ?? null)}`;
      for (const part of [document.createElement('i'), document.createElement('i'), tag]) burst.appendChild(part);
      const m = new maplibregl.Marker({ element: burst }).setLngLat([p.lon, p.lat]).addTo(map);
      setTimeout(() => m.remove(), 7_500);
    };
    window.addEventListener(PAYMENT_EVENT, onPay);

    // The box changes size with the window (and the rail with the screen): keep the canvas in step.
    const resize = new ResizeObserver(() => map.resize());
    resize.observe(box);

    const markers = liveMarkers.current;
    return () => {
      resize.disconnect();
      clearInterval(ruleTimer);
      stopDayNight?.();
      window.removeEventListener(PAYMENT_EVENT, onPay);
      markers.forEach((m) => m.remove());
      markers.clear();
      map.remove();
      mapRef.current = null;
    };
    // The tone and whether it is fixed belong to where the map is mounted; they don't change while it lives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- colours follow the theme
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    const t = TONES[tone];
    paint(map, tone, !fixed);
    map.setPaintProperty('visits', 'circle-color', css(t.dot));
    map.setPaintProperty('visits', 'circle-stroke-color', css(t.ring));
    map.setPaintProperty('visits-selected', 'circle-stroke-color', css(t.pick));
  }, [theme, ready, tone, fixed]);

  // ---- the period's visitors
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready || !points) return;
    (map.getSource('visits') as maplibregl.GeoJSONSource).setData(toGeoJson(points));
    // A filtered view that sits in one region (one country, say) zooms there; otherwise the whole world.
    if (points.length) {
      const lons = points.map((p) => p.lon);
      const lats = points.map((p) => p.lat);
      const [w, e, s, n] = [Math.min(...lons), Math.max(...lons), Math.min(...lats), Math.max(...lats)];
      if (e - w < 50 && n - s < 35) map.fitBounds([[w - 2, s - 2], [e + 2, n + 2]], { padding: 40, maxZoom: 6, duration: 900 });
      else map.fitBounds(WORLD, { padding: fixed ? 4 : 8, duration: 900 });
    }
  }, [points, ready, fixed]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    map.setFilter('visits-selected', ['==', ['get', 'city'], selectedCity ?? '\u0000']);
  }, [selectedCity, ready]);

  // ---- people online now: one pulsing dot per place
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    const want = new Map<string, { at: [number, number]; ids: string[]; city: string | null; country: string | null }>();
    const latest = [...(live ?? [])].sort((a, b) => (b.last_active_at ?? b.last_seen_at) - (a.last_active_at ?? a.last_seen_at));
    for (const v of latest) {
      if (v.lat == null || v.lon == null) continue;
      const k = `${v.lat.toFixed(1)},${v.lon.toFixed(1)}`;
      const g = want.get(k) ?? { at: [v.lon, v.lat] as [number, number], ids: [], city: v.city, country: v.country };
      g.ids.push(v.visitor_id);
      want.set(k, g);
    }
    for (const [k, m] of liveMarkers.current) {
      if (!want.has(k)) {
        m.remove();
        liveMarkers.current.delete(k);
        liveIds.current.delete(k);
      }
    }
    for (const [k, g] of want) {
      liveIds.current.set(k, g);
      const label = `${g.ids.length} online in ${g.city || countryName(g.country) || 'this place'}`;
      const existing = liveMarkers.current.get(k);
      if (existing) {
        existing.getElement().setAttribute('aria-label', label);
        continue;
      }
      const dot = document.createElement('button');
      dot.type = 'button';
      dot.className = `oa-live-dot ${tone === 'night' ? 'is-night' : ''} ${onLiveRef.current ? 'is-clickable' : ''}`;
      dot.setAttribute('aria-label', label);
      const tip = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 12, className: 'oa-popup', maxWidth: '240px' });
      const show = () => {
        const now = liveIds.current.get(k);
        if (now) tip.setLngLat(now.at).setDOMContent(livePopup(now, !!onLiveRef.current)).addTo(map);
      };
      dot.addEventListener('mouseenter', show);
      dot.addEventListener('focus', show);
      dot.addEventListener('mouseleave', () => tip.remove());
      dot.addEventListener('blur', () => tip.remove());
      dot.addEventListener('click', (e) => {
        e.stopPropagation();
        tip.remove();
        onLiveRef.current?.(liveIds.current.get(k)?.ids ?? []);
      });
      liveMarkers.current.set(k, new maplibregl.Marker({ element: dot }).setLngLat(g.at).addTo(map));
    }
  }, [live, ready, tone]);

  if (failed) {
    return (
      <div className={`flex h-full items-center justify-center px-6 text-center text-sm ${tone === 'night' ? 'text-nightMuted' : 'text-stone-500'}`}>
        The map couldn't load. The lists have the same places.
      </div>
    );
  }
  return (
    <div className={`relative h-full w-full ${tone === 'night' ? 'oa-map-night' : ''}`}>
      <div ref={el} className={`oa-map h-full w-full transition-opacity duration-300 ${ready ? 'opacity-100' : 'opacity-0'}`} />
      {/* The time on the clocks under each part of the map. Noon is where the sun is. */}
      {ready && (
        <div className="oa-ruler" aria-hidden="true">
          {ticks.map((t) => (
            <span key={t.hour} className={t.hour === 12 ? 'is-noon' : ''} style={{ left: t.x }}>
              {t.hour === 12 ? 'Noon' : hourLabel(t.hour)}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
