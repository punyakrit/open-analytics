import type { Context } from 'hono';
import { getSite, type AppEnv, type Site } from './env';
import { verifyStandardWebhook, verifyStripeWebhook } from './lib/crypto';
import { currencyDecimals } from '../shared/currency';
import { inSiteCurrency, refundInSiteCurrency } from './fx';

export { currencyDecimals };

export interface PaymentInput {
  id: string;
  provider: string;
  ts: number;
  amount: number; // minor units; negative for refunds
  kind: 'payment' | 'refund';
  currency: string;
  visitorId?: string | null;
  sessionId?: string | null;
  customerId?: string | null;
  email?: string | null;
  name?: string | null;
  subscriptionId?: string | null;
  checkoutId?: string | null;
  productId?: string | null;
  renewal?: boolean;
  /** What the customer was charged, when `amount`/`currency` is already the provider's own conversion. */
  originalAmount?: number | null;
  originalCurrency?: string | null;
  /** Billing country (ISO alpha-2), from the payment provider. */
  country?: string | null;
}

/** A two-letter country code, or null. */
export function countryCode(v: unknown): string | null {
  return typeof v === 'string' && /^[a-z]{2}$/i.test(v.trim()) ? v.trim().toUpperCase() : null;
}

export type MatchedBy = 'metadata' | 'return_page' | 'customer' | 'email' | 'timing';

/** The visit that gets the credit: the visitor's last visit that came from somewhere (last non-direct touch). */
export function creditedSessionSql() {
  return `SELECT id FROM sessions WHERE site_id = ? AND visitor_id = ? AND started_at <= ?
          ORDER BY (channel != 'Direct') DESC, started_at DESC LIMIT 1`;
}

/**
 * Work out which visitor paid and which visit gets the credit, trying the most reliable signal first:
 *  1. metadata   ml_visitor_id passed to the checkout
 *  2. return_page  the visitor landed on your return URL with ?payment_id= (Dodo) or ?session_id= (Stripe)
 *  3. customer   the same customer paid before (renewals)
 *  4. email      the email matches a visitor you identify()'d
 *  5. timing     exactly one visitor clicked a Dodo/Stripe checkout link (or a checkout goal) shortly before the payment
 * Credit goes to the last non-direct visit, so "saw a tweet, came back directly 17 days later and paid"
 * is credited to the tweet.
 */
async function attribute(db: D1Database, site: Site, p: PaymentInput) {
  let visitorId = p.visitorId ?? null;
  let matchedBy: MatchedBy | null = visitorId ? 'metadata' : null;
  let renewal = !!p.renewal;

  // Checkout metadata can name a visitor the tracker never heard from: their browser blocked the script, or the
  // id was made somewhere else. Crediting that id gives a buyer with no visit at all ("Unknown" everywhere), so
  // look for the real visit first and keep the metadata id only as the last resort.
  let unseen: string | null = null;
  if (visitorId && !(await visited(db, site, visitorId))) {
    unseen = visitorId;
    visitorId = null;
    matchedBy = null;
  }

  if (!visitorId) {
    const claim = await db
      .prepare('SELECT visitor_id FROM payment_claims WHERE site_id = ? AND payment_id IN (?, ?, ?) ORDER BY ts LIMIT 1')
      .bind(site.id, p.id, p.subscriptionId ?? p.id, p.checkoutId ?? p.id)
      .first<{ visitor_id: string }>();
    if (claim) [visitorId, matchedBy] = [claim.visitor_id, 'return_page'];
  }

  if (p.customerId || p.email) {
    const prev = await db
      .prepare(
        `SELECT visitor_id FROM payments WHERE site_id = ? AND kind = 'payment' AND visitor_id IS NOT NULL AND id != ?
           AND ((customer_id IS NOT NULL AND customer_id = ?) OR (email IS NOT NULL AND email = ?))
         ORDER BY ts ASC LIMIT 1`,
      )
      .bind(site.id, p.id, p.customerId ?? null, p.email ?? null)
      .first<{ visitor_id: string }>();
    if (prev) {
      if (!visitorId) [visitorId, matchedBy] = [prev.visitor_id, 'customer'];
      // Same customer paid before: a subscription renewal or repeat purchase.
      if (p.kind === 'payment') renewal = true;
    }
  }
  if (!renewal && p.kind === 'payment' && p.subscriptionId) {
    // An earlier payment of the same subscription, even one nobody could be linked to.
    const earlier = await db
      .prepare(`SELECT 1 FROM payments WHERE site_id = ? AND subscription_id = ? AND id != ? AND kind = 'payment' AND ts < ? LIMIT 1`)
      .bind(site.id, p.subscriptionId, p.id, p.ts)
      .first();
    if (earlier) renewal = true;
  }
  if (!visitorId && p.email) {
    const v = await db
      .prepare('SELECT id FROM visitors WHERE site_id = ? AND email = ? ORDER BY first_seen DESC LIMIT 1')
      .bind(site.id, p.email)
      .first<{ id: string }>();
    if (v) [visitorId, matchedBy] = [v.id, 'email'];
  }
  let reason: string | null = null;
  if (!visitorId && p.kind === 'payment' && !renewal) {
    const t = await matchByTiming(db, site, p);
    if (t.visitorId) [visitorId, matchedBy] = [t.visitorId, 'timing'];
    reason = t.reason;
  }
  if (!visitorId && unseen) {
    // Nothing better: keep the id from the checkout, so later payments and an identify() can still join up.
    [visitorId, matchedBy] = [unseen, 'metadata'];
    reason = 'The checkout named a visitor this site never recorded a visit from (an ad blocker, or another device)';
  }

  let sessionId: string | null = null;
  if (visitorId) {
    const s = await db.prepare(creditedSessionSql()).bind(site.id, visitorId, p.ts + 60_000).first<{ id: string }>();
    // Only a visit that was actually recorded: an id from the metadata that never arrived would point at nothing.
    sessionId = s?.id ?? (p.sessionId && (await sessionExists(db, site, p.sessionId)) ? p.sessionId : null);
  }
  return { visitorId, sessionId, renewal, matchedBy, reason, tracked: visitorId !== null && visitorId !== unseen };
}

/** Has this visitor opened at least one page on the site? */
async function visited(db: D1Database, site: Site, visitorId: string): Promise<boolean> {
  return !!(await db.prepare('SELECT 1 FROM sessions WHERE site_id = ? AND visitor_id = ? LIMIT 1').bind(site.id, visitorId).first());
}
async function sessionExists(db: D1Database, site: Site, sessionId: string): Promise<boolean> {
  return !!(await db.prepare('SELECT 1 FROM sessions WHERE site_id = ? AND id = ? LIMIT 1').bind(site.id, sessionId).first());
}

const TIMING_WINDOW_MS = 3 * 3_600_000;
const MIN = 60_000;

/**
 * Last resort when nothing identifies the buyer: look at who clicked a Dodo/Stripe checkout link (or a checkout goal)
 * in the 3 hours before the payment. The strongest sign is coming back to the site right after paying
 * (Dodo and Stripe redirect buyers to your return page); people who clicked Buy and gave up don't.
 * Only ever picks a visitor when the evidence points to exactly one person.
 */
async function matchByTiming(db: D1Database, site: Site, p: PaymentInput): Promise<{ visitorId: string | null; reason: string }> {
  const clicks = await db
    .prepare(
      `SELECT e.visitor_id, MAX(e.ts) AS last_click FROM events e
       WHERE e.site_id = ? AND e.ts BETWEEN ? AND ?
         AND ((e.type = 'outbound' AND (e.name LIKE '%dodopayments.com%' OR e.name LIKE '%buy.stripe.com%' OR e.name LIKE '%checkout.stripe.com%'))
              OR (e.type = 'goal' AND (e.name LIKE '%checkout%' OR e.name LIKE '%buy%' OR e.name LIKE '%purchase%')))
         AND NOT EXISTS (SELECT 1 FROM payments o WHERE o.site_id = e.site_id AND o.visitor_id = e.visitor_id
                         AND o.kind = 'payment' AND o.id != ? AND o.ts BETWEEN ? AND ?)
       GROUP BY e.visitor_id ORDER BY last_click DESC LIMIT 50`,
    )
    .bind(site.id, p.ts - TIMING_WINDOW_MS, p.ts + 2 * MIN, p.id, p.ts - TIMING_WINDOW_MS, p.ts + TIMING_WINDOW_MS)
    .all<{ visitor_id: string; last_click: number }>();
  const cands = clicks.results;
  if (!cands.length) return { visitorId: null, reason: 'No one clicked a checkout link in the 3 hours before this payment (was the script installed yet?)' };
  if (cands.length === 1) return { visitorId: cands[0].visitor_id, reason: 'Only checkout click before the payment' };

  // Who came back to the site shortly after the payment, after having clicked checkout?
  const placeholders = cands.map(() => '?').join(',');
  const views = await db
    .prepare(
      `SELECT visitor_id, ts FROM events
       WHERE site_id = ? AND type = 'pageview' AND ts BETWEEN ? AND ? AND visitor_id IN (${placeholders})
       LIMIT 1000`,
    )
    .bind(site.id, p.ts - MIN, p.ts + 30 * MIN, ...cands.map((c) => c.visitor_id))
    .all<{ visitor_id: string; ts: number }>();
  const lastClick = new Map(cands.map((c) => [c.visitor_id, c.last_click]));
  // A pageview after their last checkout click = they came back from the checkout.
  const returned = [...new Set(views.results.filter((v) => v.ts > (lastClick.get(v.visitor_id) ?? Infinity)).map((v) => v.visitor_id))];
  if (returned.length === 1) return { visitorId: returned[0], reason: 'Came back to the site right after paying' };

  // Nobody (or several people) came back: fall back to a single clicker in the 30 minutes before paying.
  const recent = cands.filter((c) => c.last_click >= p.ts - 30 * MIN && c.last_click <= p.ts + MIN);
  if (recent.length === 1) return { visitorId: recent[0].visitor_id, reason: 'Only checkout click in the 30 minutes before the payment' };

  return {
    visitorId: null,
    reason: `${cands.length} people clicked checkout before this payment${returned.length > 1 ? ` and ${returned.length} came back right after` : ''}; too close to call`,
  };
}

export async function recordPayment(db: D1Database, site: Site, p: PaymentInput) {
  const { visitorId, sessionId, renewal, matchedBy } = await attribute(db, site, p);
  const money = await inSiteCurrency(db, site.currency, p.amount, p.currency, p.ts);
  if (p.originalCurrency && p.originalAmount != null && money.original_currency === null && p.originalCurrency.toUpperCase() !== money.currency) {
    [money.original_amount, money.original_currency] = [p.originalAmount, p.originalCurrency.toUpperCase()];
  }
  // Seen before (a retry, or Stripe's invoice.paid arriving before checkout.session.completed): fill in what
  // was missing, and let checkout metadata win over a weaker match.
  // A payment credited to no recorded visit yet also takes a better match.
  const better = `(payments.visitor_id IS NULL OR payments.session_id IS NULL OR excluded.matched_by = 'metadata')`;
  const stmts = [
    db
      .prepare(
        `INSERT INTO payments (id, site_id, provider, ts, amount, kind, currency, visitor_id, session_id, customer_id, email, name, renewal, matched_by, subscription_id, checkout_id, product_id, original_amount, original_currency, country)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           country = COALESCE(payments.country, excluded.country),
           visitor_id = CASE WHEN ${better} THEN COALESCE(excluded.visitor_id, payments.visitor_id) ELSE payments.visitor_id END,
           session_id = CASE WHEN ${better} THEN COALESCE(excluded.session_id, payments.session_id) ELSE payments.session_id END,
           matched_by = CASE WHEN ${better} THEN COALESCE(excluded.matched_by, payments.matched_by) ELSE payments.matched_by END,
           checkout_id = COALESCE(payments.checkout_id, excluded.checkout_id),
           renewal = MAX(payments.renewal, excluded.renewal)
         WHERE payments.site_id = excluded.site_id`,
      )
      .bind(
        p.id,
        site.id,
        p.provider,
        p.ts,
        money.amount,
        p.kind,
        money.currency,
        visitorId,
        sessionId,
        p.customerId ?? null,
        p.email ?? null,
        p.name ?? null,
        renewal ? 1 : 0,
        matchedBy,
        p.subscriptionId ?? null,
        p.checkoutId ?? null,
        p.productId ?? null,
        money.original_amount,
        money.original_currency,
        countryCode(p.country),
      ),
  ];
  // A payment tells us who an anonymous visitor really is.
  if (visitorId && p.kind === 'payment' && (p.email || p.name)) {
    stmts.push(
      db.prepare('INSERT OR IGNORE INTO visitors (site_id, id, first_seen) VALUES (?, ?, ?)').bind(site.id, visitorId, p.ts),
      db
        .prepare('UPDATE visitors SET email = COALESCE(email, ?), name = COALESCE(name, ?) WHERE site_id = ? AND id = ?')
        .bind(p.email ?? null, p.name ?? null, site.id, visitorId),
    );
  }
  await db.batch(stmts);
  return { visitorId, sessionId };
}

/**
 * Try again to link payments to the visit they came from: ones with no visitor yet (e.g. recorded before a fallback
 * existed), and ones credited to a visitor this site never recorded a visit from.
 */
export async function rematchPayments(db: D1Database, site: Site) {
  const rows = await db
    .prepare(
      `SELECT * FROM payments p WHERE p.site_id = ? AND p.kind = 'payment'
         AND (p.visitor_id IS NULL OR NOT EXISTS (SELECT 1 FROM sessions s WHERE s.site_id = p.site_id AND s.visitor_id = p.visitor_id))
       ORDER BY ts LIMIT 500`,
    )
    .bind(site.id)
    .all<{
      id: string;
      ts: number;
      amount: number;
      currency: string;
      visitor_id: string | null;
      customer_id: string | null;
      email: string | null;
      name: string | null;
      provider: string;
      subscription_id: string | null;
      renewal: number;
    }>();
  let matched = 0;
  const details: { id: string; name: string | null; matched: boolean; reason: string | null }[] = [];
  for (const r of rows.results) {
    const a = await attribute(db, site, {
      id: r.id,
      provider: r.provider,
      ts: r.ts,
      amount: r.amount,
      kind: 'payment',
      currency: r.currency,
      visitorId: r.visitor_id,
      customerId: r.customer_id,
      email: r.email,
      name: r.name,
      subscriptionId: r.subscription_id,
      // A known renewal stays one, and is never matched by checkout timing.
      renewal: r.renewal === 1,
    });
    details.push({ id: r.id, name: r.name, matched: a.tracked, reason: a.tracked ? null : a.reason });
    if (!a.tracked || !a.visitorId) continue;
    matched++;
    await db.batch([
      db
        .prepare('UPDATE payments SET visitor_id = ?, session_id = ?, matched_by = ?, renewal = ? WHERE site_id = ? AND id = ?')
        .bind(a.visitorId, a.sessionId, a.matchedBy, a.renewal ? 1 : 0, site.id, r.id),
      db.prepare('INSERT OR IGNORE INTO visitors (site_id, id, first_seen) VALUES (?, ?, ?)').bind(site.id, a.visitorId, r.ts),
      db
        .prepare('UPDATE visitors SET email = COALESCE(email, ?), name = COALESCE(name, ?) WHERE site_id = ? AND id = ?')
        .bind(r.email, r.name, site.id, a.visitorId),
    ]);
  }
  return { checked: rows.results.length, matched, details };
}

const str = (v: unknown) => (typeof v === 'string' && v ? v : null);

function pickMeta(meta: Record<string, unknown> | undefined, keys: string[]): string | null {
  if (!meta) return null;
  for (const k of keys) if (str(meta[k])) return meta[k] as string;
  return null;
}

const DODO_PRODUCT = /dodopayments\.com\/buy\/(pdt_[\w-]+)/;

/** The Dodo product of a checkout link (https://checkout.dodopayments.com/buy/pdt_...), if it is one. */
export function dodoProductOfLink(url: string): string | null {
  return DODO_PRODUCT.exec(url)?.[1] ?? null;
}

/**
 * Does this Dodo payment belong to this site? true = yes, false = another site's, null = can't tell yet.
 * Dodo sends every payment in the account to every webhook, so this is decided per product. `learn` is
 * set when the payment itself proves the product is this site's.
 */
async function ownsDodoPayment(db: D1Database, site: Site, products: string[], visitorId: string | null) {
  const manual = (site.dodo_product_ids ?? '').split(',').filter(Boolean);
  if (manual.length) return { owned: products.some((id) => manual.includes(id)), learn: false };

  // The buyer's visitor id is first-party to one site's domain.
  if (visitorId) {
    const r = await db.prepare('SELECT site_id FROM visitors WHERE id = ? LIMIT 10').bind(visitorId).all<{ site_id: string }>();
    const sites = r.results.map((x) => x.site_id);
    if (sites.includes(site.id)) return { owned: true, learn: true };
    if (sites.length) return { owned: false, learn: false };
  }
  if (products.length) {
    // Product ids belong to one Dodo account, so only the same owner's sites can claim them.
    const r = await db
      .prepare(
        `SELECT dp.site_id FROM dodo_products dp JOIN sites s ON s.id = dp.site_id
         WHERE dp.product_id IN (${products.map(() => '?').join(',')}) AND s.owner_id IS ?`,
      )
      .bind(...products, site.owner_id ?? null)
      .all<{ site_id: string }>();
    const sites = r.results.map((x) => x.site_id);
    if (sites.includes(site.id)) return { owned: true, learn: false };
    if (sites.length) return { owned: false, learn: false };
  }
  // A new product: it's this site's if no other site of the same owner takes Dodo payments.
  const other = await db
    .prepare('SELECT 1 FROM sites WHERE id != ? AND dodo_webhook_secret IS NOT NULL AND owner_id IS ? LIMIT 1')
    .bind(site.id, site.owner_id ?? null)
    .first();
  return { owned: other ? null : true, learn: !other };
}

/**
 * Remember that these products (or this one payment) belong to the site: count its waiting payments,
 * and drop the copies other sites were holding.
 */
export async function learnDodoProducts(db: D1Database, site: Site, products: string[], paymentId: string | null = null) {
  if (paymentId) {
    const row = await db
      .prepare('SELECT product_id FROM pending_payments WHERE site_id = ? AND payment_id = ?')
      .bind(site.id, paymentId)
      .first<{ product_id: string | null }>();
    if (!row && !products.length) return;
    if (row?.product_id) products = [...products, row.product_id];
  }
  if (!products.length && !paymentId) return;
  const ph = products.map(() => '?').join(',') || "''";
  const pending = await db
    .prepare(`SELECT payload FROM pending_payments WHERE site_id = ? AND (product_id IN (${ph}) OR payment_id = ?)`)
    .bind(site.id, ...products, paymentId ?? '')
    .all<{ payload: string }>();
  await db.batch([
    ...products.map((id) => db.prepare('INSERT OR IGNORE INTO dodo_products (product_id, site_id) VALUES (?, ?)').bind(id, site.id)),
    // Only payments this site holds too: a site that never got the payment can't drop another site's only copy.
    db
      .prepare(
        `DELETE FROM pending_payments WHERE payment_id IN
           (SELECT payment_id FROM pending_payments WHERE site_id = ? AND (product_id IN (${ph}) OR payment_id = ?))`,
      )
      .bind(site.id, ...products, paymentId ?? ''),
  ]);
  for (const row of pending.results) await recordPayment(db, site, JSON.parse(row.payload) as PaymentInput);
}

/** Dodo Payments webhook: POST /api/webhooks/dodo/:siteId */
export async function handleDodoWebhook(c: Context<AppEnv>) {
  const site = await getSite(c.env.DB, c.req.param('siteId')!);
  if (!site) return c.json({ error: 'unknown site' }, 404);
  if (!site.dodo_webhook_secret) return c.json({ error: 'webhook secret not configured for this site' }, 400);

  const body = await c.req.text();
  const ok = await verifyStandardWebhook(
    site.dodo_webhook_secret,
    {
      id: c.req.header('webhook-id') ?? null,
      timestamp: c.req.header('webhook-timestamp') ?? null,
      signature: c.req.header('webhook-signature') ?? null,
    },
    body,
  );
  if (!ok) return c.json({ error: 'invalid signature' }, 401);

  const event = JSON.parse(body) as { type: string; timestamp?: string; data: Record<string, any> };
  const data = event.data ?? {};
  const ts = Date.parse(data.created_at ?? event.timestamp ?? '') || Date.now();
  const products = dodoProducts(data);

  if (event.type === 'payment.succeeded') {
    const payment = dodoPaymentInput(site, data, ts);
    const { owned, learn } = await ownsDodoPayment(c.env.DB, site, products, payment.visitorId ?? null);
    if (owned === false) return c.json({ ok: true, ignored: 'another site\'s product' });
    if (owned === null) {
      await c.env.DB.prepare('INSERT OR IGNORE INTO pending_payments (site_id, payment_id, product_id, ts, payload) VALUES (?, ?, ?, ?, ?)')
        .bind(site.id, payment.id, payment.productId, ts, JSON.stringify(payment))
        .run();
      return c.json({ ok: true, pending: 'unknown product' });
    }
    await recordPayment(c.env.DB, site, payment);
    if (learn) await learnDodoProducts(c.env.DB, site, products);
  } else if (event.type === 'refund.succeeded') {
    const recorded = await recordDodoRefund(c.env.DB, site, data, ts);
    if (!recorded) {
      await c.env.DB.prepare('DELETE FROM pending_payments WHERE site_id = ? AND payment_id = ?').bind(site.id, String(data.payment_id)).run();
      return c.json({ ok: true, ignored: 'unknown payment' });
    }
  }
  // Every other event type is acknowledged so Dodo doesn't retry it.
  return c.json({ ok: true });
}

// ---------- shared by the Dodo webhook and the Dodo API sync (dodo.ts)

export function dodoProducts(data: Record<string, any>): string[] {
  return Array.isArray(data.product_cart) ? data.product_cart.map((p: any) => p?.product_id).filter(Boolean) : [];
}

/**
 * Is this Dodo payment an existing customer paying again? Dodo tags every charge: `new` is a first purchase or a
 * new subscription; `renewal` (the next billing period), `plan_change` and `on_demand` come from a subscription
 * that already exists.
 */
export function dodoIsRenewal(data: Record<string, any>): boolean {
  return typeof data.charge_type === 'string' && data.charge_type !== 'new';
}

/** A Dodo payment object (a webhook's `data`, or an item from `GET /payments`) as a payment record. */
export function dodoPaymentInput(site: Site, data: Record<string, any>, ts: number): PaymentInput {
  const customer = (data.customer ?? {}) as Record<string, unknown>;
  const meta = { ...(customer.metadata as object), ...(data.metadata as object) } as Record<string, unknown>;
  const charged = Number(data.total_amount) || 0;
  const chargedCurrency = String(data.currency ?? site.currency).toUpperCase();
  let amount = charged;
  let currency = chargedCurrency;
  // Dodo's own conversion, when it pays this payment out in the site's currency. Otherwise fx.ts converts it.
  if (chargedCurrency !== site.currency && str(data.settlement_currency)?.toUpperCase() === site.currency && Number(data.settlement_amount)) {
    amount = Number(data.settlement_amount);
    currency = site.currency;
  }
  return {
    id: String(data.payment_id),
    provider: 'dodo',
    ts,
    amount,
    kind: 'payment',
    currency,
    visitorId: pickMeta(meta, ['ml_visitor_id', 'visitor_id']),
    sessionId: pickMeta(meta, ['ml_session_id', 'session_id']),
    customerId: str(customer.customer_id) ?? str(data.customer_id),
    email: str(customer.email)?.toLowerCase() ?? null,
    name: str(customer.name),
    subscriptionId: str(data.subscription_id) ?? (Array.isArray(data.subscription_ids) ? str(data.subscription_ids[0]) : null),
    productId: dodoProducts(data)[0] ?? null,
    renewal: dodoIsRenewal(data),
    originalAmount: currency !== chargedCurrency ? charged : null,
    originalCurrency: currency !== chargedCurrency ? chargedCurrency : null,
    country: countryCode((data.billing as Record<string, unknown> | undefined)?.country) ?? countryCode(customer.country),
  };
}

/**
 * Record a Dodo refund against the payment it refunds, credited to the same visit. Returns false when this
 * site never recorded that payment (another product or brand, or from before tracking): not this site's.
 */
export async function recordDodoRefund(db: D1Database, site: Site, data: Record<string, any>, ts: number): Promise<boolean> {
  const original = await db
    .prepare('SELECT * FROM payments WHERE id = ? AND site_id = ?')
    .bind(String(data.payment_id), site.id)
    .first<OriginalPayment>();
  if (!original) return false;
  const customer = (data.customer ?? {}) as Record<string, unknown>;
  // A Dodo refund is in the currency the customer was charged in.
  const money = Number(data.amount)
    ? await refundInSiteCurrency(db, site.currency, { amount: Number(data.amount), currency: String(data.currency ?? original.original_currency ?? original.currency), ts }, original)
    : { amount: original.amount, currency: original.currency, original_amount: original.original_amount, original_currency: original.original_currency };
  await db
    .prepare(
      `INSERT OR IGNORE INTO payments (id, site_id, provider, ts, amount, kind, currency, visitor_id, session_id, customer_id, email, name, original_amount, original_currency)
       VALUES (?, ?, 'dodo', ?, ?, 'refund', ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      String(data.refund_id ?? `refund_${data.payment_id}`),
      site.id,
      ts,
      -Math.abs(money.amount),
      money.currency,
      original.visitor_id ?? null,
      original.session_id ?? null,
      str(customer.customer_id) ?? original.customer_id ?? null,
      str(customer.email)?.toLowerCase() ?? original.email ?? null,
      str(customer.name) ?? original.name ?? null,
      money.original_amount === null ? null : -Math.abs(money.original_amount),
      money.original_currency,
    )
    .run();
  return true;
}

interface OriginalPayment {
  id: string;
  visitor_id: string | null;
  session_id: string | null;
  currency: string;
  amount: number;
  original_amount: number | null;
  original_currency: string | null;
  customer_id: string | null;
  email: string | null;
  name: string | null;
}

/**
 * One Stripe account can feed several sites, and Stripe sends every event to every endpoint. Without this,
 * a payment lands on whichever site's webhook happens to arrive first. A payment is another site's when its
 * checkout is tagged for that site (metadata ml_site_id), when the buyer's visitor id was only ever seen on
 * other sites, or (renewals, which carry no visitor) when the customer has only ever paid on other sites.
 * With no evidence either way it's recorded, as before.
 */
export async function stripePaymentIsElsewhere(
  db: D1Database,
  site: Site,
  p: { taggedSite?: string | null; visitorId?: string | null; customerId?: string | null },
): Promise<boolean> {
  if (p.taggedSite) return p.taggedSite !== site.id;
  if (p.visitorId) {
    const r = await db.prepare('SELECT site_id FROM visitors WHERE id = ? LIMIT 20').bind(p.visitorId).all<{ site_id: string }>();
    const sites = r.results.map((x) => x.site_id);
    if (sites.length) return !sites.includes(site.id);
  }
  if (p.customerId) {
    const r = await db
      .prepare("SELECT DISTINCT site_id FROM payments WHERE provider = 'stripe' AND customer_id = ? LIMIT 20")
      .bind(p.customerId)
      .all<{ site_id: string }>();
    const sites = r.results.map((x) => x.site_id);
    if (sites.length) return !sites.includes(site.id);
  }
  return false;
}

/** Stripe webhook: POST /api/webhooks/stripe/:siteId */
export async function handleStripeWebhook(c: Context<AppEnv>) {
  const site = await getSite(c.env.DB, c.req.param('siteId')!);
  if (!site) return c.json({ error: 'unknown site' }, 404);
  if (!site.stripe_webhook_secret) return c.json({ error: 'webhook secret not configured for this site' }, 400);

  const body = await c.req.text();
  if (!(await verifyStripeWebhook(site.stripe_webhook_secret, c.req.header('stripe-signature') ?? null, body))) {
    return c.json({ error: 'invalid signature' }, 401);
  }

  const event = JSON.parse(body) as { type: string; data: { object: Record<string, any> } };
  const o = event.data?.object ?? {};
  const ts = (Number(o.created) || Date.now() / 1000) * 1000;
  // Older API versions put these on the object, newer ones under `parent`.
  const subscriptionId = str(o.subscription) ?? str(o.parent?.subscription_details?.subscription);

  if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
    if (o.payment_status !== 'paid') return c.json({ ok: true, ignored: 'not paid yet' });
    // Payment links can't carry metadata, so the script puts the visitor in client_reference_id: ml_<vid>__<sid>.
    const ref = /^ml_([\w-]+?)__([\w-]+)$/.exec(o.client_reference_id ?? '');
    const visitorId = pickMeta(o.metadata, ['ml_visitor_id', 'visitor_id']) ?? ref?.[1];
    const elsewhere = await stripePaymentIsElsewhere(c.env.DB, site, {
      taggedSite: pickMeta(o.metadata, ['ml_site_id']),
      visitorId,
      customerId: str(o.customer),
    });
    if (elsewhere) return c.json({ ok: true, ignored: 'not this site\'s payment' });
    await recordPayment(c.env.DB, site, {
      // A subscription's first invoice also arrives as invoice.paid; the same id makes them one payment.
      id: (o.mode === 'subscription' ? str(o.invoice) : str(o.payment_intent)) ?? String(o.id),
      provider: 'stripe',
      ts,
      amount: Number(o.amount_total) || 0,
      kind: 'payment',
      currency: String(o.currency ?? site.currency),
      visitorId,
      sessionId: pickMeta(o.metadata, ['ml_session_id', 'session_id']) ?? ref?.[2],
      customerId: str(o.customer),
      email: str(o.customer_details?.email)?.toLowerCase() ?? null,
      name: str(o.customer_details?.name),
      subscriptionId,
      checkoutId: str(o.id),
      country: countryCode(o.customer_details?.address?.country),
    });
  } else if (event.type === 'invoice.paid') {
    // One-time Checkout payments are counted above; here only subscription invoices (first payment and renewals).
    if (!String(o.billing_reason).startsWith('subscription') || !(Number(o.amount_paid) > 0)) {
      return c.json({ ok: true, ignored: 'not a subscription payment' });
    }
    const meta = { ...(o.parent?.subscription_details?.metadata as object), ...(o.subscription_details?.metadata as object), ...(o.metadata as object) };
    if (await stripePaymentIsElsewhere(c.env.DB, site, { taggedSite: pickMeta(meta, ['ml_site_id']), customerId: str(o.customer) })) {
      return c.json({ ok: true, ignored: 'not this site\'s payment' });
    }
    await recordPayment(c.env.DB, site, {
      id: String(o.id),
      provider: 'stripe',
      ts,
      amount: Number(o.amount_paid),
      kind: 'payment',
      currency: String(o.currency ?? site.currency),
      customerId: str(o.customer),
      email: str(o.customer_email)?.toLowerCase() ?? null,
      name: str(o.customer_name),
      subscriptionId,
      renewal: o.billing_reason === 'subscription_cycle',
      country: countryCode(o.customer_address?.country),
    });
  } else if (event.type === 'charge.refunded') {
    const original =
      (await c.env.DB.prepare('SELECT * FROM payments WHERE site_id = ? AND id IN (?, ?)')
        .bind(site.id, str(o.payment_intent) ?? '', str(o.invoice) ?? '')
        .first<OriginalPayment>()) ??
      // Newer API versions don't link a charge to its invoice; fall back to the customer's latest payment.
      (await c.env.DB.prepare("SELECT * FROM payments WHERE site_id = ? AND customer_id = ? AND kind = 'payment' ORDER BY ts DESC LIMIT 1")
        .bind(site.id, str(o.customer) ?? '')
        .first<OriginalPayment>());
    if (!original) return c.json({ ok: true, ignored: 'unknown payment' });
    const refundedAt = Date.now();
    const money = await refundInSiteCurrency(
      c.env.DB,
      site.currency,
      { amount: Number(o.amount_refunded) || 0, currency: String(o.currency ?? site.currency), ts: refundedAt },
      original,
    );
    // amount_refunded is the running total, so a second partial refund replaces the row.
    await c.env.DB.prepare(
      `INSERT OR REPLACE INTO payments (id, site_id, provider, ts, amount, kind, currency, visitor_id, session_id, customer_id, email, name, original_amount, original_currency)
       VALUES (?, ?, 'stripe', ?, ?, 'refund', ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        `${o.id}:refund`,
        site.id,
        refundedAt,
        -Math.abs(money.amount),
        money.currency,
        original.visitor_id,
        original.session_id,
        str(o.customer),
        str(o.billing_details?.email)?.toLowerCase() ?? null,
        str(o.billing_details?.name),
        money.original_amount === null ? null : -Math.abs(money.original_amount),
        money.original_currency,
      )
      .run();
  }
  // Every other event type is acknowledged so Stripe doesn't retry it.
  return c.json({ ok: true });
}

export async function siteFromApiKey(c: Context<AppEnv>): Promise<Site | null> {
  const key = c.req.header('authorization')?.replace(/^Bearer\s+/i, '');
  if (!key) return null;
  return c.env.DB.prepare('SELECT * FROM sites WHERE api_key = ?').bind(key).first<Site>();
}

/**
 * Generic payments API, for any provider without a built-in integration.
 * POST /api/v1/payments  Authorization: Bearer <site api key>
 * { "transaction_id": "...", "amount": 29.99, "currency": "USD", "visitor_id": "<ml_vid cookie>", "email": "..." }
 */
export async function handlePaymentApi(c: Context<AppEnv>) {
  const site = await siteFromApiKey(c);
  if (!site) return c.json({ error: 'invalid api key' }, 401);
  const b = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!b || !str(b.transaction_id) || typeof b.amount !== 'number') {
    return c.json({ error: 'transaction_id (string) and amount (number, e.g. 29.99) are required' }, 400);
  }
  const currency = (str(b.currency) ?? site.currency).toUpperCase();
  const minor = Math.round((b.amount as number) * 10 ** currencyDecimals(currency));
  const refunded = b.refunded === true;
  const res = await recordPayment(c.env.DB, site, {
    id: `${site.id}:${b.transaction_id}${refunded ? ':refund' : ''}`,
    provider: 'api',
    ts: typeof b.timestamp === 'string' ? Date.parse(b.timestamp) || Date.now() : Date.now(),
    amount: refunded ? -Math.abs(minor) : minor,
    kind: refunded ? 'refund' : 'payment',
    currency,
    visitorId: str(b.visitor_id),
    sessionId: str(b.session_id),
    customerId: str(b.customer_id),
    email: str(b.email)?.toLowerCase() ?? null,
    name: str(b.name),
    renewal: b.renewal === true,
    country: str(b.country),
  });
  return c.json({ ok: true, attributed: !!res.sessionId, visitor_id: res.visitorId });
}

/**
 * Server-side goals (e.g. "signup" from your backend).
 * POST /api/v1/goals  { "visitor_id": "...", "name": "signup" }
 */
export async function handleGoalApi(c: Context<AppEnv>) {
  const site = await siteFromApiKey(c);
  if (!site) return c.json({ error: 'invalid api key' }, 401);
  const b = await c.req.json<Record<string, unknown>>().catch(() => null);
  const vid = str(b?.visitor_id);
  const name = str(b?.name)?.slice(0, 64);
  if (!vid || !name) return c.json({ error: 'visitor_id and name are required' }, 400);
  const s = await c.env.DB.prepare(
    'SELECT id, exit_page FROM sessions WHERE site_id = ? AND visitor_id = ? ORDER BY started_at DESC LIMIT 1',
  )
    .bind(site.id, vid)
    .first<{ id: string; exit_page: string }>();
  if (!s) return c.json({ error: 'visitor not found' }, 404);
  const now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE sessions SET goals = goals + 1 WHERE site_id = ? AND id = ?').bind(site.id, s.id),
    c.env.DB.prepare(
      "INSERT INTO events (site_id, session_id, visitor_id, ts, type, name, path, props) VALUES (?, ?, ?, ?, 'goal', ?, ?, ?)",
    ).bind(site.id, s.id, vid, now, name, s.exit_page, b?.props ? JSON.stringify(b.props).slice(0, 1000) : null),
  ]);
  return c.json({ ok: true });
}
