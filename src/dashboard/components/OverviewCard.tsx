import { Area, AreaChart, Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { Kpis, Overview } from '../lib/api';
import { useDash } from '../lib/context';
import { bucketLabel, fmtDuration, fmtNumber, fmtPct } from '../lib/format';
import { useChartColors } from '../lib/theme';

/** Change against the period before, as an arrow and a percentage. Green when it moved the good way. */
function Change({ cur, prev, invert = false }: { cur: number; prev: number; invert?: boolean }) {
  if (!prev) return <span className="text-xs text-stone-400">No earlier data</span>;
  const pct = (cur - prev) / prev;
  if (!Number.isFinite(pct)) return null;
  const n = Math.round(Math.abs(pct) * 100);
  if (n === 0) return <span className="text-xs text-stone-400">Same as before</span>;
  const up = pct > 0;
  const good = invert ? !up : up;
  return (
    <span className={`num inline-flex items-center gap-1 text-xs font-medium ${good ? 'text-emerald-600' : 'text-red-500'}`} title="Compared with the period before">
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" className={up ? '' : 'rotate-180'}>
        <path d="M5 1.5 9 7.5H1z" fill="currentColor" />
      </svg>
      {n > 999 ? '999+' : n}%<span className="font-normal text-stone-400">vs before</span>
    </span>
  );
}

type Point = Overview['series'][number];

/** The numbers across the top, then visitors over time with revenue in its own strip on the same timeline. */
export function OverviewCard({ data }: { data: Overview | null }) {
  const { money } = useDash();
  const color = useChartColors();
  const c = data?.current;
  const p = data?.previous;
  const g = data?.range.granularity ?? 'day';
  const hasRevenue = !!data?.series.some((s) => s.revenue !== 0);

  const kpis: { key: keyof Kpis; label: string; value: string; invert?: boolean; key2?: 'visitors' | 'revenue'; sub?: string }[] = c
    ? [
        { key: 'visitors', label: 'Visitors', value: fmtNumber(c.visitors), key2: 'visitors', sub: `${fmtNumber(c.pageviews)} pageviews` },
        { key: 'revenue', label: 'Revenue', value: money(c.revenue, true), key2: 'revenue', sub: c.payments ? `${fmtNumber(c.payments)} payment${c.payments === 1 ? '' : 's'}` : undefined },
        { key: 'conversionRate', label: 'Conversion', value: fmtPct(c.conversionRate, c.conversionRate >= 0.1 ? 0 : 2), sub: c.customers ? `${fmtNumber(c.customers)} customer${c.customers === 1 ? '' : 's'}` : undefined },
        { key: 'revenuePerVisitor', label: 'Revenue per visitor', value: money(c.revenuePerVisitor) },
        { key: 'bounceRate', label: 'Bounce rate', value: fmtPct(c.bounceRate), invert: true },
        { key: 'avgDuration', label: 'Visit length', value: fmtDuration(c.avgDuration), sub: `${fmtNumber(c.sessions)} visits` },
      ]
    : [];

  const tip = ({ active, payload }: { active?: boolean; payload?: { payload: Point }[] }) => {
    if (!active || !payload?.length) return null;
    const d = payload[0].payload;
    return (
      <div className="pop min-w-[200px] px-3.5 py-3 text-sm">
        <div className="mb-2 font-medium">{bucketLabel(d.bucket, g, true)}</div>
        <Row swatch="bg-visitors" label="Visitors" value={fmtNumber(d.visitors)} />
        <Row swatch="bg-stone-300" label="Pageviews" value={fmtNumber(d.pageviews)} />
        <Row swatch="bg-revenue" label="Revenue" value={money(d.revenue)} />
        {d.payments > 0 && <Row label="Payments" value={String(d.payments)} />}
      </div>
    );
  };
  const axis = { fill: color.axis, fontSize: 12 };
  const yWidth = 52;

  return (
    <div className="card overflow-hidden">
      {/* Numbers */}
      {/* Six cells in a grid whose 1px gaps show the border colour through: hairlines at any column count. */}
      <div className="grid grid-cols-2 gap-px border-b border-stone-200 bg-stone-200 sm:grid-cols-3 xl:grid-cols-6">
        {kpis.map((k) => (
          <div key={k.key} className="min-w-0 bg-surface px-4 py-4 sm:px-5">
            <div className="flex items-center gap-2 text-[13px] text-stone-500">
              {k.key2 && <span className={`h-[3px] w-3 rounded-full ${k.key2 === 'visitors' ? 'bg-visitors' : 'bg-revenue'}`} aria-hidden="true" />}
              <span className="truncate">{k.label}</span>
            </div>
            <div className="figure mt-1.5 truncate text-[30px] font-semibold leading-none">{k.value}</div>
            <div className="mt-2 flex h-4 items-center">
              <Change cur={c![k.key]} prev={p![k.key]} invert={k.invert} />
            </div>
            {k.sub && <div className="mt-1 truncate text-xs text-stone-400">{k.sub}</div>}
          </div>
        ))}
        {!data && <div className="col-span-full h-[112px] animate-pulse bg-surface" />}
      </div>

      {/* Visitors over time */}
      <div className="px-2 pt-4 sm:px-3">
        <ChartTitle swatch="bg-visitors" title="Visitors" />
        <div className={hasRevenue ? 'h-[184px]' : 'h-[228px]'}>
          {data && (
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={data.series} syncId="overview" margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                <defs>
                  <linearGradient id={`vis-${color.theme}`} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={color.visitors} stopOpacity={0.16} />
                    <stop offset="100%" stopColor={color.visitors} stopOpacity={0.02} />
                  </linearGradient>
                </defs>
                <CartesianGrid vertical={false} stroke={color.grid} />
                <XAxis dataKey="bucket" hide={hasRevenue} tickFormatter={(b) => bucketLabel(b, g)} tick={axis} axisLine={false} tickLine={false} minTickGap={28} />
                <YAxis tick={axis} axisLine={false} tickLine={false} width={yWidth} allowDecimals={false} tickFormatter={(v) => fmtNumber(v)} />
                <Tooltip cursor={{ stroke: color.axis, strokeWidth: 1 }} content={tip as never} />
                <Area
                  type="monotone"
                  dataKey="visitors"
                  stroke={color.visitors}
                  strokeWidth={2}
                  fill={`url(#vis-${color.theme})`}
                  dot={false}
                  activeDot={{ r: 4, fill: color.visitors, stroke: color.surface, strokeWidth: 2 }}
                  isAnimationActive={false}
                />
              </AreaChart>
            </ResponsiveContainer>
          )}
        </div>
      </div>

      {/* Revenue, on the same timeline */}
      <div className="border-t border-stone-100 px-2 pb-2 pt-3 sm:px-3">
        <ChartTitle swatch="bg-revenue" title="Revenue" note={data && !hasRevenue ? 'No revenue in these dates' : undefined} />
        {hasRevenue && data && (
          <div className="h-[92px]">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data.series} syncId="overview" margin={{ top: 4, right: 8, left: 0, bottom: 0 }} barCategoryGap={2}>
                <CartesianGrid vertical={false} stroke={color.grid} />
                <XAxis dataKey="bucket" tickFormatter={(b) => bucketLabel(b, g)} tick={axis} axisLine={false} tickLine={false} minTickGap={28} />
                <YAxis tick={axis} axisLine={false} tickLine={false} width={yWidth} tickCount={3} tickFormatter={(v) => money(v, true)} />
                {/* The visitors chart shows the numbers; here only the cursor follows along. */}
                <Tooltip cursor={{ fill: color.cursor, opacity: 0.7 }} content={() => null} />
                <Bar dataKey="revenue" fill={color.revenue} radius={[4, 4, 0, 0]} maxBarSize={24} isAnimationActive={false} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}
      </div>
    </div>
  );
}

function ChartTitle({ swatch, title, note }: { swatch: string; title: string; note?: string }) {
  return (
    <div className="flex items-center gap-2 px-2 pb-1 text-[13px]">
      <span className={`h-[3px] w-3 rounded-full ${swatch}`} aria-hidden="true" />
      <span className="font-medium text-stone-600">{title}</span>
      {note && <span className="text-stone-400">{note}</span>}
    </div>
  );
}

function Row({ swatch, label, value }: { swatch?: string; label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-6 py-0.5">
      <span className="flex items-center gap-2 text-stone-500">
        <span className={`h-2 w-2 rounded-full ${swatch ?? 'bg-transparent'}`} />
        {label}
      </span>
      <span className="num font-medium">{value}</span>
    </div>
  );
}
