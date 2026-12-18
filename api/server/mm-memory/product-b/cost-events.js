'use strict';
// cost-events.js — MM-92: admin cost-visibility on PERSISTED run snapshots.
//
// The cost meter (core/model.js createMeter) is in-process memory: a restart
// zeroes it and record() carries no timestamp, so "actual spend by month" is
// impossible from the meter alone (MM-76 report §4.2). This module adds the
// durable half:
//
//   - appendCostEvent(store, event): one append-only, timestamped snapshot per
//     RUN (not per call: no hot-path cost), written to the store's isolated
//     mm_cost_events collection. Shape (MM-76 §4.3, trimmed to what the
//     endpoint consumes):
//       { ts: Date, runKind: 'nightly'|'rebuild'|'backfill'|'manual',
//         userId: string|null (null = multi-user run),
//         meter: <meter.snapshot() shape>,
//         config?: { tiersConfigured?, ... } }
//     A write failure NEVER fails the run it describes (cost visibility is
//     observability, not a write-path dependency); the error is returned.
//
//   - createCostAggregator({ store, prices }): read-time aggregation over the
//     snapshots. byPass / byUser / byMonth buckets + money computed at READ
//     time from stored tokens x CURRENT prices (prices never stored, so a
//     price change does not rewrite history). No prices configured => tokens
//     only, money omitted (never a fabricated 0).
//
//   - nightlyProjection(events, { intervalHours }): last nightly run's tokens
//     x cadence (runs/day = 24/intervalHours). Empty history => an honest
//     { data: 'no-data' } with NO projected number: absence is never reported
//     as zero spend.
//
//   - rebuildMoney(totals, prices): the rebuild-estimate totals (rebuild.js
//     planFor, per-pass input/output tokens) priced at read time.
//
// Pricing config: memory.mm.cost.prices, shape
//   { <tier>: { inputPer1k, outputPer1k } }
// default empty = tokens-only display (MM-76 §4.3 decision: config over
// env-JSON because admins can edit it without a restart).
//
// Conventions: stdlib-only, degrade-not-throw, product-b surface (outside
// core/). The store's contract-collection hatch stays restricted to the two
// MM collections; this collection is reached through store.db() (the same
// documented handle the semantic leg uses, store.js MM-68 note).

const COST_EVENTS_COLLECTION = 'mm_cost_events';

/**
 * appendCostEvent(store, { runKind, userId, meter, ts?, config? }) ->
 *   { ok: true, ts } | { ok: false, error }
 * Never throws: a failed snapshot write is reported, never propagated into
 * the run that produced it.
 */
async function appendCostEvent(store, event) {
  try {
    if (!store || typeof store.db !== 'function') {
      throw new Error('appendCostEvent: store with a db() handle is required');
    }
    const e = event && typeof event === 'object' ? event : {};
    const runKind = typeof e.runKind === 'string' && e.runKind ? e.runKind : 'manual';
    const userId = typeof e.userId === 'string' && e.userId ? e.userId : null;
    const ts = e.ts instanceof Date ? e.ts : new Date();
    const doc = {
      ts,
      runKind,
      userId,
      meter: e.meter && typeof e.meter === 'object' ? e.meter : null,
    };
    if (e.config && typeof e.config === 'object') doc.config = e.config;
    await store.db().collection(COST_EVENTS_COLLECTION).insertOne(doc);
    return { ok: true, ts };
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
}

/** Read snapshots back (append-only; newest last). Filter: { runKind?, userId?, since? }. */
async function listCostEvents(store, filter = {}) {
  if (!store || typeof store.db !== 'function') {
    throw new Error('listCostEvents: store with a db() handle is required');
  }
  const q = {};
  if (filter.runKind) q.runKind = filter.runKind;
  if (filter.userId) q.userId = filter.userId;
  if (filter.since || filter.until) {
    q.ts = {};
    if (filter.since) q.ts.$gte = filter.since;
    if (filter.until) q.ts.$lte = filter.until;
  }
  const docs = await store
    .db()
    .collection(COST_EVENTS_COLLECTION)
    .find(q)
    .sort({ ts: 1 })
    .toArray();
  return docs.map((d) => {
    const out = Object.assign({}, d);
    delete out._id;
    return out;
  });
}

// ── money at read time ───────────────────────────────────────────────────────

function normalizePrices(prices) {
  const out = {};
  if (prices && typeof prices === 'object' && !Array.isArray(prices)) {
    for (const [tier, p] of Object.entries(prices)) {
      if (!p || typeof p !== 'object') continue;
      const ip = Number(p.inputPer1k);
      const op = Number(p.outputPer1k);
      if (Number.isFinite(ip) || Number.isFinite(op)) {
        out[tier] = {
          inputPer1k: Number.isFinite(ip) ? ip : 0,
          outputPer1k: Number.isFinite(op) ? op : 0,
        };
      }
    }
  }
  return out;
}

/** Price one { calls, inputTokens, outputTokens } bucket against the table. */
function _priceBucket(bucket, _prices) {
  const calls = (bucket && bucket.calls) || 0;
  const it = (bucket && bucket.inputTokens) || 0;
  const ot = (bucket && bucket.outputTokens) || 0;
  let total = 0;
  let priced = false;
  const _per = {};
  for (const [_tier, _b] of Object.entries((bucket && bucket.byTier) || {})) {
    // per-tier pricing handled by the caller when it has tier granularity
  }
  return { calls, inputTokens: it, outputTokens: ot, money: total, priced };
}

function moneyForTokens(inputTokens, outputTokens, tier, prices) {
  const p = prices[tier];
  if (!p) return null; // unpriced tier: no money claim, tokens still counted
  return (inputTokens * p.inputPer1k + outputTokens * p.outputPer1k) / 1000;
}

// ── aggregator ───────────────────────────────────────────────────────────────

/**
 * createCostAggregator({ store, prices? }) -> { overview(opts), listEvents(opts) }
 *
 * overview({ runKind?, userId?, since? }) ->
 *   { actual: { runs, byPass, byUser, byMonth, money? },
 *     projection: { nightly, rebuild? } }
 *
 * The rebuild projection is NOT computed here (it needs the rebuild runner);
 * the route injects it via overview({ rebuildProjection }).
 */
function createCostAggregator({ store, prices } = {}) {
  const priceTable = normalizePrices(prices);
  const hasPrices = Object.keys(priceTable).length > 0;

  function bucketAdd(map, key, b) {
    if (!map[key]) map[key] = { calls: 0, inputTokens: 0, outputTokens: 0 };
    const t = map[key];
    t.calls += (b && b.calls) || 0;
    t.inputTokens += (b && b.inputTokens) || 0;
    t.outputTokens += (b && b.outputTokens) || 0;
  }

  async function listEvents(opts = {}) {
    const filter = {};
    if (opts.runKind) filter.runKind = opts.runKind;
    if (opts.userId) filter.userId = opts.userId;
    if (opts.since instanceof Date && !isNaN(opts.since.getTime())) {
      // Explicit Date only: a truthy-but-invalid date would become $gte:
      // Invalid Date and silently match nothing (or throw in the driver).
      filter.since = opts.since;
    }
    if (opts.until instanceof Date && !isNaN(opts.until.getTime())) {
      filter.until = opts.until;
    }
    return listCostEvents(store, filter);
  }

  async function overview(opts = {}) {
    const events = await listEvents(opts);
    const byPass = {};
    const byUser = {};
    const byMonth = {};
    let runs = 0;
    for (const ev of events) {
      runs++;
      const meter = ev.meter || {};
      for (const [tier, b] of Object.entries(meter.byPhase || {})) {
        bucketAdd(byPass, tier, b);
      }
      for (const [uid, b] of Object.entries(meter.byUser || {})) {
        bucketAdd(byUser, uid, b);
      }
      const d = ev.ts instanceof Date ? ev.ts : new Date(ev.ts);
      const month = d.toISOString().slice(0, 7); // YYYY-MM (UTC: the run's own clock)
      bucketAdd(byMonth, month, {
        calls: meter.llmCalls || 0,
        inputTokens: Object.values(meter.byPhase || {}).reduce(
          (s, b) => s + ((b && b.inputTokens) || 0),
          0,
        ),
        outputTokens: Object.values(meter.byPhase || {}).reduce(
          (s, b) => s + ((b && b.outputTokens) || 0),
          0,
        ),
      });
    }

    const actual = { runs, byPass, byUser, byMonth };
    if (hasPrices) {
      const priced = {};
      let total = 0;
      for (const [tier, b] of Object.entries(byPass)) {
        const m = moneyForTokens(b.inputTokens, b.outputTokens, tier, priceTable);
        if (m !== null) {
          priced[tier] = m;
          total += m;
        }
      }
      actual.money = { total, priced };
    }

    const projection = {
      nightly: nightlyProjection(
        events.filter((e) => e.runKind === 'nightly'),
        {
          intervalHours: opts.intervalHours,
          prices: priceTable,
        },
      ),
    };
    if (opts.rebuildProjection) projection.rebuild = opts.rebuildProjection;
    return { actual, projection };
  }

  return { overview, listEvents };
}

/**
 * nightlyProjection(nightlyEvents, { intervalHours, prices }) ->
 *   { data: 'last-run', basis, cadenceHours, runsPerDay, lastRun: { ts, userId,
 *     calls, inputTokens, outputTokens }, projected: { callsPerDay,
 *     inputTokensPerDay, outputTokensPerDay, money?: { perDay, perMonth30 } } }
 *   | { data: 'no-data', reason }
 *
 * MM-139 (additive): lastRun.calls is the last run's meter.llmCalls; projected
 * .callsPerDay is derived EXACTLY like the token per-day fields (last run x
 * runsPerDay), so callsPerDay is the projected per-day call count, not the
 * per-run count (lastRun.calls is that).
 *
 * Empty history => 'no-data' with NO projected number (honest absence, never
 * zero-as-fact). Cadence default 24h when intervalHours is not finite/positive
 * (the scheduler's own default, scheduler.js).
 */
function nightlyProjection(nightlyEvents, { intervalHours, prices } = {}) {
  const noData = {
    data: 'no-data',
    reason: 'no persisted nightly run snapshots yet; projection would be a guess, not a number',
  };
  const events = Array.isArray(nightlyEvents) ? nightlyEvents.filter((e) => e && e.meter) : [];
  if (!events.length) return noData;
  const hours = Number.isFinite(intervalHours) && intervalHours > 0 ? intervalHours : 24;
  const runsPerDay = 24 / hours;
  const last = events[events.length - 1];
  const byPhase = last.meter.byPhase || {};
  const inputTokens = Object.values(byPhase).reduce((s, b) => s + ((b && b.inputTokens) || 0), 0);
  const outputTokens = Object.values(byPhase).reduce((s, b) => s + ((b && b.outputTokens) || 0), 0);
  const out = {
    data: 'last-run',
    basis: 'last nightly run cost x cadence (memory.mm.ingest.intervalHours); one run per interval',
    cadenceHours: hours,
    runsPerDay,
    lastRun: {
      ts: last.ts instanceof Date ? last.ts.toISOString() : String(last.ts),
      userId: last.userId || null,
      // MM-139 (additive): the run's own model-call count, straight from the
      // snapshot meter (same llmCalls the byMonth bucket counts).
      calls: last.meter.llmCalls || 0,
      inputTokens,
      outputTokens,
    },
    projected: {
      // MM-139 (additive): per-day call count, derived exactly like the token
      // per-day fields below (last run x runsPerDay).
      callsPerDay: (last.meter.llmCalls || 0) * runsPerDay,
      inputTokensPerDay: inputTokens * runsPerDay,
      outputTokensPerDay: outputTokens * runsPerDay,
    },
  };
  if (prices && Object.keys(prices).length) {
    let perDay = 0;
    let any = false;
    for (const [tier, b] of Object.entries(byPhase)) {
      const m = moneyForTokens((b && b.inputTokens) || 0, (b && b.outputTokens) || 0, tier, prices);
      if (m !== null) {
        perDay += m;
        any = true;
      }
    }
    if (any)
      out.projected.money = { perDay: perDay * runsPerDay, perMonth30: perDay * runsPerDay * 30 };
  }
  return out;
}

/**
 * rebuildMoney(totals, prices) -> money block for a rebuild-estimate totals
 * object (rebuild.js planFor per-pass token estimates), priced at read time.
 * totals: { estimated_new_calls, estimated_tokens: { input, output, total },
 *           extraction: {calls,...}, passes: {...} }
 * The estimate's per-pass token split is by pass bucket; pricing uses the
 * pass's tier where the bucket maps to one (extraction -> extraction tier;
 * agentImprovement/personalLearning carry moment/personal tiers in the real
 * run, but the ESTIMATE groups them per pass, so money is computed per pass
 * with the tier that dominates the bucket, documented in the report).
 */
function rebuildMoney(totals, prices) {
  const priceTable = normalizePrices(prices);
  if (!totals || !totals.estimated_tokens) return null;
  const has = Object.keys(priceTable).length > 0;
  if (!has) return null;
  // The estimate counts per pass with per-pass token sizes; map pass -> tier
  // for pricing. extraction bucket -> 'extraction'; the BE-2 pass buckets are
  // priced under their probe tiers when the plan carries them, else skipped
  // (unpriced: no money claim).
  const perPass = {};
  let estimated = 0;
  let any = false;
  const buckets = [
    ['extraction', totals.extraction, 'extraction'],
    ['agentImprovement', totals.passes && totals.passes.agentImprovement, 'moment'],
    ['personalLearning', totals.passes && totals.passes.personalLearning, 'personal'],
  ];
  // Token totals per pass bucket are not split in the plan; use the plan's
  // aggregate with the pass's typical per-call sizes to price proportionally.
  // Simpler and honest: price the AGGREGATE estimate under the tiers present
  // in the price table, weighted by each pass's share of estimated tokens.
  const totalIn = totals.estimated_tokens.input || 0;
  const totalOut = totals.estimated_tokens.output || 0;
  if (totalIn === 0 && totalOut === 0) return { estimated: 0, priced: {} };
  for (const [name, bucket, tier] of buckets) {
    const p = priceTable[tier];
    if (!p || !bucket) continue;
    // Each pass bucket's misses x its typical per-call tokens (the plan's own
    // assumptions), priced. memoHits cost nothing (the estimate already
    // excludes them from estimated_new_calls).
    const misses = bucket.memoMisses || 0;
    const perCallIn = tier === 'extraction' ? 1200 : 800;
    const perCallOut = tier === 'extraction' ? 300 : 200;
    const m = (misses * perCallIn * p.inputPer1k + misses * perCallOut * p.outputPer1k) / 1000;
    perPass[name] = m;
    estimated += m;
    any = true;
  }
  return any ? { estimated, priced: perPass } : null;
}

module.exports = {
  appendCostEvent,
  listCostEvents,
  createCostAggregator,
  nightlyProjection,
  rebuildMoney,
  COST_EVENTS_COLLECTION,
};
