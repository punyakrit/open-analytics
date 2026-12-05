import { lazy, Suspense, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { navigate } from '../App';
import { CrawlersPanel } from '../components/CrawlersPanel';
import { GoalsPanel } from '../components/GoalsPanel';
import { OverviewCard } from '../components/OverviewCard';
import { Panel, renderLabel } from '../components/Panel';
import { SearchInsights } from '../components/SearchInsights';
import { Toolbar } from '../components/Toolbar';
import { CloseIcon } from '../components/Icons';
import { LivePill, LiveRail } from '../components/LiveRail';
import { VisitorModal } from '../components/VisitorModal';
import { qs, type GeoPoint, type Overview, type Site } from '../lib/api';
import { DashContext, type Dash } from '../lib/context';
import { fmtMoney } from '../lib/format';
import { useMedia, WIDE } from '../lib/useMedia';
import { useRealtime } from '../lib/useRealtime';
import { useApi } from '../lib/useApi';
import { useQueryState } from '../lib/useQueryState';

const FILTER_LABELS: Record<string, { label: string; dim: string }> = {
  channel: { label: 'Channel', dim: 'channel' },
  source: { label: 'Referrer', dim: 'source' },
  utm_campaign: { label: 'Campaign', dim: 'campaign' },
  utm_term: { label: 'Keyword', dim: 'keyword' },
  utm_source: { label: 'UTM source', dim: 'utm_source' },
  utm_medium: { label: 'UTM medium', dim: 'utm_medium' },
  ref: { label: 'Ref', dim: 'ref' },
  country: { label: 'Country', dim: 'country' },
  region: { label: 'Region', dim: 'region' },
  city: { label: 'City', dim: 'city' },
  browser: { label: 'Browser', dim: 'browser' },
  os: { label: 'OS', dim: 'os' },
  device: { label: 'Device', dim: 'device' },
  page: { label: 'Visited page', dim: 'page' },
  entry_page: { label: 'Entry page', dim: 'entry_page' },
  hostname: { label: 'Hostname', dim: 'hostname' },
  goal: { label: 'Completed goal', dim: 'goal' },
};

/** Overview and, for the owner, Search & AI. The period and Back stay as they are when switching. */
function ViewTabs({ siteId, view }: { siteId: string; view: 'overview' | 'search' }) {
  const go = (to: 'overview' | 'search') =>
    to !== view && navigate(`/site/${siteId}${to === 'search' ? '/search' : ''}${window.location.search}`, { replace: true });
  const views = [
    ['overview', 'Overview'],
    ['search', 'Search & AI'],
  ] as const;
  return (
    <div className="tabs" role="tablist" aria-label="Dashboard view">
      {views.map(([v, label]) => (
        <button key={v} role="tab" aria-selected={view === v} className={`tab ${view === v ? 'tab-active' : ''}`} onClick={() => go(v)}>
          {label}
        </button>
      ))}
    </div>
  );
}

/** One step of the page's story, with a plain heading that says what the panels below answer. */
function Section({ title, note, children }: { title: string; note?: ReactNode; children: ReactNode }) {
  return (
    <section className="mt-9">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-1">
        <h2 className="text-[17px] font-semibold tracking-tight">{title}</h2>
        {note && <p className="text-[13px] text-stone-500">{note}</p>}
      </div>
      {children}
    </section>
  );
}

const GeoMap = lazy(() => import('../components/GeoMap'));

export function Dashboard({ siteId, readOnly = false, view = 'overview' }: { siteId: string; readOnly?: boolean; view?: 'overview' | 'search' }) {
  const base = readOnly ? '/api/public/sites' : '/api/sites';
  const [q, update] = useQueryState(siteId);
  const [reloadKey, setReloadKey] = useState(0);
  // A link from the globe (?visitor=…) opens that person's profile straight away.
  const [visitor, setVisitor] = useState<string | null>(() => (readOnly ? null : new URLSearchParams(window.location.search).get('visitor')));
  useEffect(() => {
    // Then the URL drops it, so a refresh or a shared link doesn't reopen them.
    const p = new URLSearchParams(window.location.search);
    if (!p.has('visitor')) return;
    p.delete('visitor');
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${p.size ? `?${p}` : ''}`);
  }, []);
  const [railOpen, setRailOpen] = useState(false);
  // Wide screens keep the map in the rail on the right; narrower ones show it in the page.
  const wide = useMedia(WIDE);
  const openLive = useCallback(() => navigate(`/site/${siteId}/live`), [siteId]);
  const closeRail = useCallback(() => setRailOpen(false), []);
  // Who is online now: the rail on the right, and the green dots on the map. The owner also gets confetti when
  // someone pays while the page is open.
  const live = useRealtime(base, [siteId], { party: !readOnly });

  // Keep the numbers current while the dashboard sits open: every minute, and straight away when you
  // come back to the tab. (It used to load once, so a tab opened before the day's first visit stayed at 0.)
  useEffect(() => {
    const refresh = () => document.visibilityState === 'visible' && setReloadKey((k) => k + 1);
    const t = setInterval(refresh, 60_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);

  // "M" opens the real-time map.
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.key.toLowerCase() === 'm' && !e.metaKey && !e.ctrlKey && !/INPUT|TEXTAREA|SELECT/.test(t.tagName)) openLive();
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, [openLive]);
  const { data: sites } = useApi<Site[]>(base);
  const site = sites?.find((s) => s.id === siteId);
  const { data: overview, loading } = useApi<Overview>(site ? `${base}/${siteId}/overview?${qs(q)}` : null, reloadKey);
  const showsOverview = readOnly || view === 'overview';
  const { data: places } = useApi<GeoPoint[]>(site && showsOverview ? `${base}/${siteId}/geo?${qs(q)}` : null, reloadKey);

  const addFilter = useCallback((key: string, value: string) => update({ filters: { ...q.filters, [key]: value } }), [q.filters, update]);
  const removeFilter = (key: string) => {
    const { [key]: _, ...rest } = q.filters;
    update({ filters: rest });
  };

  const dash: Dash | null = useMemo(() => {
    if (!site) return null;
    const decimals = overview?.decimals ?? 2;
    return {
      site,
      base,
      readOnly,
      q,
      reloadKey,
      decimals,
      money: (minor, compact) => fmtMoney(minor, site.currency, decimals, compact),
      addFilter,
      // Visitor timelines are owner-only.
      openVisitor: readOnly ? () => {} : setVisitor,
    };
  }, [site, base, readOnly, q, reloadKey, overview?.decimals, addFilter]);

  if (sites && !site) {
    return (
      <div className="p-10 text-center">
        Site not found.{' '}
        <button className="underline" onClick={() => navigate('/')}>
          Back to websites
        </button>
      </div>
    );
  }
  if (!dash || !site) return null;

  const filtered = Object.keys(q.filters).length > 0;
  // The map: circles for the chosen dates, green dots for who is online. A circle filters by its city; a green
  // dot opens the person there (owner only: public dashboards never show individuals).
  const worldMap = (tone: 'page' | 'night') => (
    <Suspense fallback={<div className={`h-full w-full animate-pulse ${tone === 'night' ? 'bg-nightSoft/50' : 'bg-stone-100'}`} />}>
      <GeoMap
        tone={tone}
        fixed={tone === 'night'}
        points={places}
        live={live.visitors}
        selectedCity={q.filters.city}
        onPick={(p) => (p.city ? addFilter('city', p.city) : p.country ? addFilter('country', p.country) : undefined)}
        onLive={readOnly ? undefined : (ids) => ids[0] && setVisitor(ids[0])}
      />
    </Suspense>
  );

  return (
    <DashContext.Provider value={dash}>
      <div className="min-h-screen xl:pr-[360px] 2xl:pr-[400px]">
        {/* Which site, which view, which dates: always in reach */}
        <header className="sticky top-0 z-20 border-b border-stone-200/70 bg-paper/85 backdrop-blur-md">
          <div className="mx-auto max-w-[1180px] px-4 py-3 sm:px-6">
            <Toolbar
              site={site}
              sites={sites!}
              q={q}
              update={update}
              overview={overview}
              onRefresh={() => setReloadKey((k) => k + 1)}
              loading={loading}
              readOnly={readOnly}
              tabs={!readOnly ? <ViewTabs siteId={siteId} view={view} /> : undefined}
            />
          </div>
        </header>

        <main className="mx-auto max-w-[1180px] px-4 pb-28 pt-5 sm:px-6">
          {!readOnly && view === 'search' ? (
            <SearchInsights />
          ) : (
            <>
              {filtered && (
                <div className="mb-4 flex flex-wrap items-center gap-2">
                  <span className="text-[13px] text-stone-500">Showing only</span>
                  {Object.entries(q.filters).map(([k, v]) => (
                    <span key={k} className="flex items-center gap-1.5 rounded-full border border-visitors/30 bg-visitorsSoft/60 py-0.5 pl-3 pr-0.5 text-sm">
                      <span className="text-stone-500">{FILTER_LABELS[k]?.label ?? k}</span>
                      <span className="flex items-center gap-1.5 font-medium">{renderLabel(FILTER_LABELS[k]?.dim ?? k, { label: v || null })}</span>
                      <button className="flex h-6 w-6 items-center justify-center rounded-full text-stone-500 hover:bg-surface hover:text-ink" onClick={() => removeFilter(k)} aria-label="Remove filter">
                        <CloseIcon size={13} />
                      </button>
                    </span>
                  ))}
                  <button className="btn-ghost text-xs" onClick={() => update({ filters: {} })}>
                    Clear all
                  </button>
                </div>
              )}

              <OverviewCard data={overview} />

              {/* On narrower screens there is no rail, so the map sits here. */}
              {!wide && <div className="card relative mt-3 h-[300px] overflow-hidden sm:h-[380px]">{worldMap('page')}</div>}

              {/* Four lists: where they came from, what they read, where they are, what they use. A row filters by it. */}
              <div className="mt-3 grid gap-3 md:grid-cols-2">
                <Panel
                  tabs={[
                    { label: 'Channel', dim: 'channel', filter: 'channel' },
                    { label: 'Referrer', dim: 'source', filter: 'source' },
                    { label: 'Campaign', dim: 'campaign', filter: 'utm_campaign' },
                    { label: 'Keyword', dim: 'keyword', filter: 'utm_term' },
                  ]}
                />
                <Panel
                  tabs={[
                    { label: 'Page', dim: 'page', filter: 'page' },
                    { label: 'Entry page', dim: 'entry_page', filter: 'entry_page' },
                    { label: 'Exit link', dim: 'exit_link' },
                    { label: 'Hostname', dim: 'hostname', filter: 'hostname' },
                  ]}
                />
                <Panel
                  tabs={[
                    { label: 'Country', dim: 'country', filter: 'country' },
                    { label: 'Region', dim: 'region', filter: 'region' },
                    { label: 'City', dim: 'city', filter: 'city' },
                  ]}
                />
                <Panel
                  tabs={[
                    { label: 'Browser', dim: 'browser', filter: 'browser' },
                    { label: 'OS', dim: 'os', filter: 'os' },
                    { label: 'Device', dim: 'device', filter: 'device' },
                  ]}
                />
              </div>

              <Section title={readOnly ? 'Goals' : 'Goals and customers'} note={readOnly ? undefined : 'Open a person to see every visit that led to their payment.'}>
                <GoalsPanel totalVisitors={overview?.current.visitors ?? 0} />
              </Section>

              <Section title="AI and search crawlers" note="Assistants and search engines fetching your pages.">
                <CrawlersPanel />
              </Section>

              <p className="mt-10 text-center text-xs leading-relaxed text-stone-400">
                {overview?.imported && (
                  <>
                    Includes {overview.imported.origin === 'datafast' ? 'DataFast' : overview.imported.origin} history from {overview.imported.from} to {overview.imported.to} as
                    daily totals{filtered ? ', left out while filtering' : ''} (not on the map).{' '}
                  </>
                )}
                Days follow {site.timezone}. Revenue is in {site.currency}.
              </p>
            </>
          )}
        </main>
      </div>

      <LiveRail
        sites={[site]}
        visitors={live.visitors}
        feed={live.feed}
        payments={readOnly ? [] : live.payments}
        error={live.error}
        open={railOpen}
        onClose={closeRail}
        onOpenVisitor={readOnly ? undefined : (_site, vid) => {
          setRailOpen(false);
          setVisitor(vid);
        }}
        onOpenMap={openLive}
        map={wide ? worldMap('night') : undefined}
      />
      <LivePill count={live.visitors?.length ?? null} onOpen={() => setRailOpen(true)} />
      {!readOnly && <VisitorModal key={visitor ?? 'none'} visitorId={visitor} onClose={() => setVisitor(null)} />}
    </DashContext.Provider>
  );
}
