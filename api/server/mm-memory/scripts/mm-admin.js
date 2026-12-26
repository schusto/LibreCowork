#!/usr/bin/env node
'use strict';
// mm-admin.js — MM-94 admin ops CLI.
//
// Invocation (inside the container):
//   docker exec LibreCowork node /app/api/server/mm-memory/scripts/mm-admin.js <subcommand>
//
// No auth: docker exec inside the container IS the trust boundary. The CLI
// loads the SAME librechat.yaml as production (memory.mm from the parsed
// yaml), so a run from here is the production run — same store, same model
// layer, same ingestion stack the route builds (routes/mm-memory.js exports
// buildModelLayer / buildIngestionStack for exactly this reason; one
// implementation, reachable — MM-87 lesson).
//
// Handover §3.3: NEVER silently run with a config that may differ from
// production. When the yaml is missing/unreadable or has no memory.mm, the
// CLI falls back to env vars (MONGO_URI, MM_LIBRECHAT_DB, MM_MONGO_URI) and
// prints a LOUD warning to stderr.
//
// Safety: never prints api keys. ingest-run WRITES to the MM store (that is
// its job); cost-overview is read-only.

const fs = require('fs');
const path = require('path');
const Module = require('module');

// ── config loading ───────────────────────────────────────────────────────────

// js-yaml resolves from /app/node_modules in the container; on the host repo
// fall back to the repo's node_modules. Fail loud if neither exists.
function loadYaml() {
  try {
    return require('js-yaml');
  } catch (_e) {
    return require('/Users/erik/proj/cowork/LibreCowork/node_modules/js-yaml');
  }
}

/**
 * resolveConfig({ configPath }) -> { mm, appConfig, source: 'yaml'|'env', warnings }
 *
 * Config resolution order:
 *   1. process.env.MM_ADMIN_CONFIG (explicit path)
 *   2. /app/librechat.yaml (the production config inside the container)
 * memory.mm is read from the parsed yaml. Missing file, unreadable file, or
 * missing memory.mm => env fallback (MONGO_URI, MM_LIBRECHAT_DB,
 * MM_MONGO_URI) with a loud stderr warning (handover §3.3).
 * warnings is an array of strings so tests can assert without capturing
 * stderr; resolveConfig ALSO prints them to stderr.
 */
function resolveConfig(opts = {}) {
  const warnings = [];
  const configPath = opts.configPath || process.env.MM_ADMIN_CONFIG || '/app/librechat.yaml';
  let appConfig = {};
  let yamlOk = false;
  try {
    const yaml = loadYaml();
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = yaml.load(raw);
    if (parsed && typeof parsed === 'object') {
      appConfig = parsed;
      yamlOk = true;
    } else {
      warnings.push(`WARNING: ${configPath} parsed to a non-object; falling back to env config.`);
    }
  } catch (e) {
    warnings.push(
      `WARNING: could not read config ${configPath} (${e.message}); falling back to env config.`,
    );
  }
  const mm = yamlOk && appConfig.memory && appConfig.memory.mm ? appConfig.memory.mm : null;
  if (yamlOk && !mm) {
    warnings.push(
      `WARNING: ${configPath} has no memory.mm block; falling back to env config. This run may differ from production.`,
    );
  }
  if (!mm) {
    for (const w of warnings)
      console.error(w + ' (source: env — config may DIFFER from production)');
    return { mm: {}, appConfig: yamlOk ? appConfig : {}, source: 'env', warnings };
  }
  return { mm, appConfig, source: 'yaml', warnings };
}

// ── route module bootstrap (middleware stub) ─────────────────────────────────

// The route file requires '~/server/middleware', a webpack/babel alias that
// only resolves inside the server process. The CLI never uses the router —
// only the two exported builders — so a stub makes the module loadable
// (same pattern as tests/test-mm89-tier-wiring.js).
function loadRoute() {
  const stub = { requireJwtAuth: () => {}, configMiddleware: () => {} };
  // MM-96 follow-up (live failure 2026-12-18, post-rebuild): the route now
  // requires the capability system at load time, and the CLI runs OUTSIDE
  // the server's module-alias context (~ -> /app/api per api/package.json),
  // so '~/server/middleware/roles/capabilities' is unresolvable here. The
  // CLI never serves HTTP; the gate is unreachable from this process. Stub
  // it fail-CLOSED (deny) so a mis-wired future call cannot grant anything.
  const capStub = { hasCapability: async () => false };
  const stubbedIds = new Set([
    '~/server/middleware',
    '~/server/middleware/roles/capabilities',
    '@librechat/data-schemas',
    path.resolve(__dirname, '..', '..', 'middleware.js'),
  ]);
  const stubExports = {
    '~/server/middleware': stub,
    '~/server/middleware/roles/capabilities': capStub,
    '@librechat/data-schemas': { SystemCapabilities: { ACCESS_ADMIN: 'access:admin' } },
  };
  for (const id of stubbedIds) {
    const m = new Module();
    m.id = m.filename = id;
    m.loaded = true;
    m.exports = stubExports[id] || stub;
    require.cache[id] = m;
  }
  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function (request, ...rest) {
    if (stubbedIds.has(request)) return request;
    return origResolve.call(this, request, ...rest);
  };
  return require('../../routes/mm-memory.js');
}

// ── store construction (mirrors the route's ensureReady discipline) ──────────

function resolveConn(mm) {
  let conn = (mm && mm.connectionString) || process.env.MM_MONGO_URI;
  if (!conn && process.env.MONGO_URI) {
    conn = process.env.MONGO_URI.replace(/\/[^/]*\/?$/, '/'); // strip the db path
  }
  return conn;
}

async function buildStore(mm) {
  const { createStore } = require('../product-b/store.js');
  const store = createStore({
    connectionString: resolveConn(mm) || undefined, // store defaults to 127.0.0.1:27017
    dbName: (mm && mm.dbName) || 'mm_memory',
  });
  // Fail loud: the CLI is an operator tool, not a request path. A store that
  // cannot connect must exit non-zero, not run half-blind. The timeout bounds
  // the wait so an unreachable mongo fails in seconds, not the driver default.
  await store.connect();
  await Promise.race([
    store.init(),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('store.init() timed out after 15s')), 15000).unref(),
    ),
  ]);
  return store;
}

// ── tier report (stderr, one line, never any api key) ────────────────────────

function printTierReport(modelLayer, mm) {
  const zeroLLM = !!(modelLayer && modelLayer.zeroLLM);
  let models = 'none (zero-LLM)';
  if (!zeroLLM && mm) {
    // Report only model NAMES resolved from config; keys never leave here.
    const names = [];
    for (const k of ['extractionBaseUrl', 'extractionModel']) {
      if (mm[k]) names.push(`${k}=set`);
    }
    const tiers = mm.tiers && typeof mm.tiers === 'object' ? mm.tiers : {};
    for (const t of [
      'momentModel',
      'distillModel',
      'baselineModel',
      'personalModel',
      'linkJudgeModel',
    ]) {
      if (tiers[t]) names.push(`${t}=${tiers[t]}`);
    }
    models = names.length ? names.join(' ') : 'default tier model (no per-tier overrides)';
  }
  console.error(`[mm-admin] tiers: zeroLLM=${zeroLLM} resolved: ${models}`);
}

// ── verdict (pure; the docker-exec proof reads this shape) ───────────────────

/**
 * computeVerdict(summary) -> { llmCalls, disabledCalls, phases, tiersLive }
 * Pure: pins the SHAPE the operator reads after a run. No mongo, no I/O.
 */
function computeVerdict(summary) {
  const meter = (summary && summary.meter) || {};
  const disabledCalls = meter.disabledCalls || 0;
  return {
    llmCalls: meter.llmCalls || 0,
    disabledCalls,
    phases: Object.keys(meter.byPhase || {}),
    tiersLive: disabledCalls === 0,
  };
}

function printVerdict(summary) {
  const v = computeVerdict(summary);
  console.error(
    `[mm-admin] verdict: llmCalls=${v.llmCalls} disabledCalls=${v.disabledCalls} phases=[${v.phases.join(',')}] tiersLive=${v.tiersLive}`,
  );
  if (v.disabledCalls > 0) {
    console.error(
      `[mm-admin] WARNING: ${v.disabledCalls} disabled call(s) — tiers may not be live (check memory.mm.tiers / extraction config). Exiting 0; the operator judges.`,
    );
  }
  // MM-176 (preflight lesson ported from the interim drainer): a bulk run
  // that walked conversations but completed ZERO llm calls did nothing,
  // however clean its exit code. Measured 2026-12-26: an mlx-proxy lazy-load
  // window turned a whole backfill into 0-llm work finishing in ~0.3s with
  // exit 0. Zero-proposal passes correctly advance no ledger rows, but they
  // DO advance pointers, so silence here is how starvation hides. Print-only
  // liveness net; computeVerdict's pinned shape stays untouched
  // (test-mm94-admin-cli asserts it byte-for-byte). An all-memo-hit run is
  // NOT flagged: cacheHits > 0 means the layer answered from cache, not died.
  const m = (summary && summary.meter) || {};
  const walked = (summary && summary.conversationsProcessed) || 0;
  if (v.llmCalls === 0 && !(m.cacheHits > 0) && walked > 0) {
    console.error(
      `[mm-admin] LIVENESS WARNING: conversations processed=${walked} but llmCalls=0 - the model layer did nothing this run (endpoint down/lazy-loading?). Exit code will still say success; believe this line instead.`,
    );
  }
  return v;
}

// ── progress logging (stderr; lengths/tiers/models/timings/tokens ONLY) ──────

const DEFAULT_HARD_STOP_MS = 300000;

/**
 * resolveHardStopMs(flags) -> positive integer ms.
 * Pure: --timeout wins when it is a positive integer, else the 300000 default.
 * Garbage (non-integer, zero, negative) falls back to the default, never throws.
 */
function resolveHardStopMs(flags = {}) {
  const raw = flags.timeout;
  if (raw === undefined || raw === null || raw === '') return DEFAULT_HARD_STOP_MS;
  const n = Number(raw);
  if (Number.isInteger(n) && n > 0) return n;
  return DEFAULT_HARD_STOP_MS;
}

/**
 * withProgressLogging(modelLayer) -> { modelLayer, stats }
 *
 * Wraps the model layer's `call` with a stderr logging proxy so a long run is
 * observable (one line per call, before and after). Transparent: same return
 * value, `this` bound to the original layer, all other properties (meter,
 * zeroLLM, shapeInput) passed through untouched by reference.
 * stats.callCount increments per call (used by the heartbeat line).
 */
function withProgressLogging(modelLayer) {
  const stats = { callCount: 0 };
  if (!modelLayer || typeof modelLayer.call !== 'function') {
    return { modelLayer, stats };
  }
  const original = modelLayer.call;
  const loggedCall = async function (tier, req) {
    const n = ++stats.callCount;
    const input = req && req.input != null ? String(req.input) : '';
    const model = (req && req.model) || (tier && tier.model) || '-';
    console.error(
      `[mm-admin] call #${n} phase=${tier || '-'} model=${model} inputChars=${input.length}`,
    );
    const t0 = Date.now();
    // `this` semantics: bind to the wrapped layer itself (the object callers
    // hold), not the spread copy that happens to invoke this function.
    const result = await original.call(modelLayer, tier, req);
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    const verdictName = (result && result.verdict && result.verdict.verdict) || '-';
    const cached = !!(result && result.cached);
    const usage = (result && result.usage) || null;
    const usageStr =
      usage && usage.input_tokens != null && usage.output_tokens != null
        ? `${usage.input_tokens}/${usage.output_tokens}`
        : '-';
    console.error(
      `[mm-admin] call #${n} done in ${secs}s verdict=${verdictName} cached=${cached} usage=${usageStr}`,
    );
    return result;
  };
  return {
    modelLayer: { ...modelLayer, call: loggedCall },
    stats,
  };
}

// ── subcommand: ingest-run ───────────────────────────────────────────────────

async function ingestRun(flags) {
  const cfg = resolveConfig();
  const route = loadRoute();
  const builtLayer = route.buildModelLayer(cfg.mm, cfg.appConfig);
  printTierReport(builtLayer, cfg.mm);
  const { modelLayer, stats } = withProgressLogging(builtLayer);
  const store = await buildStore(cfg.mm);
  const startedAt = Date.now();
  // Heartbeat: every 60s, one stderr line so silence never means "dead".
  // unref'd => never keeps the loop alive on its own; cleared in finally.
  const heartbeat = setInterval(() => {
    console.error(
      `[mm-admin] still running, elapsed=${Math.round((Date.now() - startedAt) / 1000)}s, calls completed=${stats.callCount}`,
    );
  }, 60000);
  heartbeat.unref();
  try {
    const stack = route.buildIngestionStack({
      mmCfg: cfg.mm,
      store,
      modelLayer,
      appConfig: cfg.appConfig,
    });
    await stack.promptStore.init(); // fail loud; the builder's own init is fire-and-forget
    const summary = await stack.loop.runPass(flags.user ? { userId: flags.user } : {});
    console.log(JSON.stringify(summary, null, 2));
    printVerdict(summary);
  } finally {
    clearInterval(heartbeat);
    await store.close().catch((e) => console.error('[mm-admin] store close failed:', e.message));
  }
}

// ── subcommand: link-run (MM-138) ───────────────────────────────────────────

/**
 * MM-138: the standalone relink pass core (store-injectable, the
 * classify-domains/republish pattern). Runs ONE link pass over the whole
 * graph through the loop's runLinkPassOnly (the existing link-growth
 * mechanism: candidate generation + judge + verdict memory) plus the MM-110
 * surgical republish of touched slugs. Conversation ingest is NOT touched.
 *
 * flags: { user?, force?, dryRun?, budgetMs? }
 *   --force   manual full run: re-litigates decided pairs AND bypasses the
 *             pass-local wall-clock budget (Erik ruling: force stays
 *             manual-only).
 *   --dry-run counts what WOULD be judged and writes nothing (consistent
 *             with classify-domains).
 *   --budget-ms overrides the pass-local wall-clock budget for this run.
 * Returns the run summary (JSON on stdout by the caller).
 */
async function linkRun(opts = {}) {
  const cfg = resolveConfig({ configPath: opts.configPath });
  const route = loadRoute();
  const builtLayer = route.buildModelLayer(cfg.mm, cfg.appConfig);
  printTierReport(builtLayer, cfg.mm);
  const { modelLayer, stats } = withProgressLogging(builtLayer);
  const store = await buildStore(cfg.mm);
  const startedAt = Date.now();
  // Heartbeat: same discipline as ingest-run (60s stderr line; unref'd).
  const heartbeat = setInterval(() => {
    console.error(
      `[mm-admin] still running, elapsed=${Math.round((Date.now() - startedAt) / 1000)}s, calls completed=${stats.callCount}`,
    );
  }, 60000);
  heartbeat.unref();
  try {
    const stack = route.buildIngestionStack({
      mmCfg: cfg.mm,
      store,
      modelLayer,
      appConfig: cfg.appConfig,
    });
    await stack.promptStore.init(); // fail loud; the builder's own init is fire-and-forget
    if (typeof stack.loop.runLinkPassOnly !== 'function') {
      throw new Error('the ingestion loop exposes no runLinkPassOnly (stale build?)');
    }
    const flags = opts.flags || {};
    const summary = await stack.loop.runLinkPassOnly({
      ...(flags.user ? { userId: flags.user } : {}),
      ...(flags.force === true ? { force: true } : {}),
      ...(flags.dryRun === true ? { dryRun: true } : {}),
      ...(Number.isFinite(flags.budgetMs) && flags.budgetMs > 0
        ? { budgetMs: flags.budgetMs }
        : {}),
    });
    console.log(JSON.stringify(summary, null, 2));
    printVerdict(summary);
    return summary;
  } finally {
    clearInterval(heartbeat);
    await store.close().catch((e) => console.error('[mm-admin] store close failed:', e.message));
  }
}

// ── subcommand: skill-candidates (MM-131) ────────────────────────────────────

/**
 * MM-131: draft SKILL.md candidates from mature task-type pages (port of the
 * old consolidate Phase 6). Runs ONE promotion pass for a single user.
 *
 * DESIGN CHOICE (documented): the pass is constructed DIRECTLY from
 * product-b/skill-promotion.js rather than through the ingestion loop, the
 * opposite of link-run. Reason: skill promotion is not part of ingestion;
 * it drafts review artifacts and never writes ledger rows or page
 * projections, so it does not belong in the ingestion stack. It does reuse
 * the stack's prompt store (the skill-promotion slot) so the prompt stays
 * admin-editable through the same mechanism as every other slot.
 *
 * flags: { user (REQUIRED), dryRun?, out?, timeout? }
 *   --user <id>: required. Every MM pass is per-user; there is no
 *                all-users enumeration here because drafting is a review
 *                workflow, not a nightly sweep.
 *   --dry-run:   reports what WOULD be drafted; writes no files, no state.
 *   --out <dir>: candidates output dir (default <cwd>/skill-candidates).
 *                The container bakes /app at build time, so drafts land
 *                under the CLI's cwd and the full text ALSO rides in the
 *                stdout summary JSON (retrievable without docker cp).
 * Returns the run summary.
 */
async function skillCandidates(opts = {}) {
  const flags = opts.flags || {};
  if (typeof flags.user !== 'string' || !flags.user) {
    throw new Error(
      'skill-candidates: --user <userId> is required (the pass is per-user; there is no all-users mode)',
    );
  }
  const cfg = resolveConfig({ configPath: opts.configPath });
  const route = loadRoute();
  const builtLayer = route.buildModelLayer(cfg.mm, cfg.appConfig);
  printTierReport(builtLayer, cfg.mm);
  const { modelLayer, stats } = withProgressLogging(builtLayer);
  const store = await buildStore(cfg.mm);
  const startedAt = Date.now();
  // Heartbeat: same discipline as ingest-run (60s stderr line; unref'd).
  const heartbeat = setInterval(() => {
    console.error(
      `[mm-admin] still running, elapsed=${Math.round((Date.now() - startedAt) / 1000)}s, calls completed=${stats.callCount}`,
    );
  }, 60000);
  heartbeat.unref();
  try {
    const stack = route.buildIngestionStack({
      mmCfg: cfg.mm,
      store,
      modelLayer,
      appConfig: cfg.appConfig,
    });
    await stack.promptStore.init(); // fail loud; the builder's own init is fire-and-forget
    const { createSkillPromotion } = require('../product-b/skill-promotion.js');
    const promotion = createSkillPromotion({
      store,
      modelLayer,
      promptStore: stack.promptStore,
      // Knob source: memory.mm.skillPromotion (yaml; snippets live in the
      // MM-131 evidence comment; the yaml itself is Erik's and not edited
      // here). Absent knobs fall back to the proven reference defaults.
      // outDir: the yaml knob wins over the module default (Erik ruling
      // 2026-12-18: the nightly outDir is configurable in the yaml).
      knobs: (cfg.mm && cfg.mm.skillPromotion) || undefined,
    });
    const spCfg = (cfg.mm && cfg.mm.skillPromotion) || {};
    const summary = await promotion.runPass({
      userId: flags.user,
      ...(flags.dryRun === true ? { dryRun: true } : {}),
      ...(typeof flags.out === 'string' && flags.out // eslint-disable-line no-nested-ternary
        ? { outDir: flags.out }
        : typeof spCfg.outDir === 'string' && spCfg.outDir
          ? { outDir: spCfg.outDir }
          : {}),
    });
    console.log(JSON.stringify(summary, null, 2));
    printVerdict(summary);
    return summary;
  } finally {
    clearInterval(heartbeat);
    await store.close().catch((e) => console.error('[mm-admin] store close failed:', e.message));
  }
}

// ── subcommand: cost-overview ────────────────────────────────────────────────

async function costOverview() {
  const cfg = resolveConfig();
  const route = loadRoute();
  const { createCostAggregator, rebuildMoney } = require('../product-b/cost-events.js');
  const costCfg = (cfg.mm && cfg.mm.cost) || {};
  const prices = costCfg.prices && typeof costCfg.prices === 'object' ? costCfg.prices : {};
  const store = await buildStore(cfg.mm);
  try {
    const agg = createCostAggregator({ store, prices });

    // Rebuild projection: the SAME estimate path as POST /rebuild
    // { mode: "estimate" }, built the same way the route's ensureRebuild
    // builds it. Read-only. A failure must not blind the actual-spend view.
    let rebuildProjection = null;
    try {
      const modelLayer = route.buildModelLayer(cfg.mm, cfg.appConfig);
      const stack = route.buildIngestionStack({
        mmCfg: cfg.mm,
        store,
        modelLayer,
        appConfig: cfg.appConfig,
      });
      await stack.promptStore.init();
      const { createRebuild } = require('../product-b/rebuild.js');
      const {
        createAgentImprovementPass,
        createPersonalLearningPass,
        runDistillSubPass,
      } = require('../product-b/ingest-passes.js');
      const passesCfg = (cfg.mm && cfg.mm.ingest && cfg.mm.ingest.passes) || {};
      const runner = createRebuild({
        store,
        modelLayer,
        ingestAdapter: stack.ingestAdapter,
        promptStore: stack.promptStore,
        ingestLoop: stack.loop,
        passes: {
          agentImprovementPass: createAgentImprovementPass({ promptStore: stack.promptStore }),
          personalLearningPass: createPersonalLearningPass({ promptStore: stack.promptStore }),
          runDistillSubPass,
          linkGrowth: passesCfg.linkGrowth === true,
          aliasMerge: passesCfg.aliasMerge === true,
        },
      });
      const userIds = await runner.listUserIds();
      const plans = [];
      for (const uid of userIds)
        plans.push((await runner.estimate({ userId: uid, scope: 'user' })).plan);
      const totals = plans.reduce(
        (acc, p) => ({
          conversations: acc.conversations + p.conversations,
          estimated_new_calls: acc.estimated_new_calls + p.estimated_new_calls,
          estimated_input_tokens: acc.estimated_input_tokens + p.estimated_tokens.input,
          estimated_output_tokens: acc.estimated_output_tokens + p.estimated_tokens.output,
          estimated_total_tokens: acc.estimated_total_tokens + p.estimated_tokens.total,
        }),
        {
          conversations: 0,
          estimated_new_calls: 0,
          estimated_input_tokens: 0,
          estimated_output_tokens: 0,
          estimated_total_tokens: 0,
        },
      );
      rebuildProjection = {
        scope: 'all',
        users: plans.length,
        plans,
        totals,
        note: 'Read-only estimate (POST /rebuild { mode: "estimate" } is the same scan path). Memoised conversations cost zero new calls.',
      };
      // rebuildMoney prices a PLAN (it reads plan.extraction / plan.passes
      // buckets), not the summed totals: pass the plans array, same as the
      // route's /cost/overview handler (rebuildMoney(plans, prices)).
      const money = rebuildMoney(plans, prices);
      if (money) rebuildProjection.totals.money = money;
    } catch (e) {
      rebuildProjection = { scope: 'all', error: e.message };
    }

    const overview = await agg.overview({
      intervalHours: cfg.mm && cfg.mm.ingest && cfg.mm.ingest.intervalHours,
      rebuildProjection,
    });
    console.log(
      JSON.stringify(
        {
          ...overview,
          pricesConfigured: Object.keys(prices).length > 0,
          note: 'actual = persisted per-run snapshots (mm_cost_events); projection.nightly = last nightly run x cadence; projection.rebuild = the { mode: "estimate" } plan path. Money computed at read time from memory.mm.cost.prices.',
        },
        null,
        2,
      ),
    );
  } finally {
    await store.close().catch((e) => console.error('[mm-admin] store close failed:', e.message));
  }
}

// ── subcommand: republish (MM-110) ──────────────────────────────────────────

/**
 * republish({ store?, mm?, user? }) -> { ok, failed, edges }
 *
 * MM-110: standalone see_also republish. Projects EVERY page of the user(s)
 * through the SAME alias-aware core projection as the nightly surgical
 * republish and the rebuild (product-b/republish.js: buildSeeAlso +
 * mergeSeeAlso over the ledger), so the written projections are
 * byte-identical to those paths for the same ledger state. No model layer:
 * resolveConfig + buildStore only.
 *
 * `store` may be injected (tests point it at an isolated eval db); without
 * it the subcommand builds its own store from the resolved config. Without
 * `user`, ALL users are enumerated the way ingest-run does (the ingestion
 * stack's listUserIds: every user owning at least one conversation).
 */
async function republish(opts = {}) {
  const { republishAllPages } = require('../product-b/republish.js');
  const out = { ok: 0, failed: [], edges: 0 };
  let store = opts.store || null;
  let owned = false;
  try {
    if (!store) {
      const cfg = resolveConfig(opts.configPath ? { configPath: opts.configPath } : {});
      store = await buildStore(cfg.mm);
      owned = true;
    }
    let userIds;
    if (opts.user) {
      userIds = [opts.user];
    } else {
      // Mirror ingest-run's user enumeration: the route-built ingestion
      // stack's adapter (listUserIds = every user owning a conversation).
      // The adapter is built over the SAME resolved connection as the store
      // (resolveConn discipline), so an env-pointed run enumerates the same
      // deployment's users.
      const cfg = resolveConfig(opts.configPath ? { configPath: opts.configPath } : {});
      const { createIngestAdapter } = require('../product-b/ingest.js');
      const adapter = createIngestAdapter({
        connectionString: resolveConn(cfg.mm) || undefined,
        dbName: process.env.MM_LIBRECHAT_DB || 'LibreChat',
        stateDbName: (cfg.mm && cfg.mm.dbName) || 'mm_memory',
      });
      userIds = await adapter.listUserIds();
      await adapter.close().catch(() => {});
    }
    for (const uid of userIds) {
      const r = await republishAllPages(store, uid);
      out.ok += r.ok;
      out.edges += r.edges;
      out.failed.push(...r.failed.map((f) => ({ userId: uid, ...f })));
    }
    return out;
  } finally {
    if (owned && store && typeof store.close === 'function') {
      await store.close().catch((e) => console.error('[mm-admin] store close failed:', e.message));
    }
  }
}

async function republishSub(flags) {
  const summary = await republish({ user: flags.user });
  console.log(JSON.stringify(summary, null, 2));
  console.error(`[mm-admin] republished: ${summary.ok} pages, ${summary.edges} edges`);
}

// ── subcommand: embed (MM-114) ──────────────────────────────────────────────

/**
 * embed({ store?, mm?, appConfig?, user? }) -> { users, pages, embedded, failed: [] }
 *
 * MM-114: backfill the mm_embeddings collection. Enumerates the users the
 * same way republish/ingest-run do, lists each user's pages, and runs
 * embedder.upsertPageMany per user (sequential, idempotent: same
 * text+model replaces, never duplicates). No see_also projection is touched
 * — this is the vector-only path (the republish path does its own
 * best-effort vector refresh since MM-114).
 *
 * `store` may be injected (tests point it at an isolated eval db); without
 * it the subcommand builds its own store from the resolved config.
 * `appConfig` (full yaml shape, {memory:{mm:{embeddings:...}}}) feeds
 * resolveEmbeddingsConfig; without it the resolved config's appConfig is
 * used. Returns null when embeddings are disabled in the config (the
 * subcommand then exits 2 with a loud message — never silently succeed).
 */
async function embed(opts = {}) {
  const { resolveEmbeddingsConfig } = require('../product-b/embeddings.js');
  const appConfig = opts.appConfig || opts.cfgAppConfig || null;
  const embCfg = resolveEmbeddingsConfig(appConfig);
  if (!embCfg) return null; // disabled: caller exits loud, never silent
  let store = opts.store || null;
  let owned = false;
  try {
    let cfg = null;
    if (!store || !userIdsGiven(opts)) {
      cfg = resolveConfig(opts.configPath ? { configPath: opts.configPath } : {});
    }
    if (!store) {
      store = await buildStore(cfg.mm);
      owned = true;
    }
    const embedder = require('../product-b/embeddings.js').createEmbeddingStore(
      Object.assign({ db: store.db(), enabled: true }, embCfg),
    );
    let userIds;
    if (opts.user) {
      userIds = [opts.user];
    } else {
      // Mirror republish's user enumeration: the ingestion stack's adapter
      // (listUserIds = every user owning a conversation).
      if (!cfg) cfg = resolveConfig(opts.configPath ? { configPath: opts.configPath } : {});
      const { createIngestAdapter } = require('../product-b/ingest.js');
      const adapter = createIngestAdapter({
        connectionString: resolveConn(cfg.mm) || undefined,
        dbName: process.env.MM_LIBRECHAT_DB || 'LibreChat',
        stateDbName: (cfg.mm && cfg.mm.dbName) || 'mm_memory',
      });
      userIds = await adapter.listUserIds();
      await adapter.close().catch(() => {});
    }
    const out = { users: userIds.length, pages: 0, embedded: 0, failed: [] };
    for (const uid of userIds) {
      const pages = await store.listPages(uid, {});
      out.pages += pages.length;
      const results = await embedder.upsertPageMany(uid, pages);
      for (const r of results) {
        if (r && r.error) out.failed.push({ userId: uid, slug: r.slug || null, error: r.error });
        else out.embedded++;
      }
    }
    return out;
  } finally {
    if (owned && store && typeof store.close === 'function') {
      await store.close().catch((e) => console.error('[mm-admin] store close failed:', e.message));
    }
  }
}

// ── MM-122: classify-domains — assign the LEGACY rows their domains ────────
//
// Owner ruling 2026-12-17: option 2 (scope mapping for the unambiguous rows)
// PLUS a quick short-LLM pass that classifies the rest. The classification
// source is the EXTRACTS we have (the lesson text itself), never the source
// conversations: much cheaper than a full rebuild.
//
// Two stages, both recorded with domain_provenance so the inference stays
// visible and reversible:
//   1. scope-inferred: entity.scope person -> personal, context -> world.
//      Deterministic, no model call.
//   2. llm-classified: the remaining rows (collaboration scope) go through
//      ONE batched model call per chunk (default 20 lessons per call) with a
//      strict JSON verdict. The model is the extraction tier (same endpoint,
//     same model as ingestion). A failed or malformed verdict leaves the row
//      UNSTAMPED: never guessed, never silently wrong.
//
// Idempotent: rows that already carry a domain are skipped. --dry-run counts
// what WOULD be stamped and writes nothing.

const CLASSIFY_CHUNK = 20;

const CLASSIFY_PROMPT = [
  'You classify memory lessons into exactly one domain each.',
  'Domains:',
  '- personal: facts about the USER — preferences, family, health, belongings, habits.',
  '- reflection: lessons about how the ASSISTANT should work — methods, process corrections, tooling behaviour, workflow rules.',
  '- world: durable facts about the user world — projects, tools, places, organisations, logistics.',
  'Answer JSON only, no prose, no code fences, starting with { :',
  '{"proposals":[{"lesson":"<the row id, verbatim>","subject":"personal|reflection|world"}]}',
  'Each item: lesson = the row id EXACTLY as given, subject = exactly one of the three domain values.',
  'Every id you were given MUST appear exactly once.',
].join('\n');

function classifyVerdict(text) {
  const start = String(text || '').indexOf('{');
  const end = String(text || '').lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(String(text).slice(start, end + 1));
    return Array.isArray(parsed.domains) ? parsed.domains : null;
  } catch (_) {
    return null;
  }
}

/**
 * MM-122 fix: read the domain verdict from a model-layer verdict object.
 * The extraction tier's transport returns { verdict: 'ok', proposals: [...] }
 * with NORMALIZED OBJECTS (transport.js), never a `text` field — the live
 * run proved it (1324 llmFailed, 0 stamped: classifyVerdict(v.text) read
 * undefined every time). Two accepted shapes:
 *   - proposals: an array whose items are { id, domain } (the tier's real
 *     contract; normalizeItems passes id/domain through additively), or a
 *     single raw JSON string item;
 *   - text: a raw string (a raw-text tier, e.g. the link tier's shape).
 * Returns the domains array or null (never guessed).
 */
function verdictDomains(verdict) {
  if (!verdict || verdict.disabled) return null;
  if (Array.isArray(verdict.proposals)) {
    if (verdict.proposals.length === 1 && typeof verdict.proposals[0] === 'string') {
      return classifyVerdict(verdict.proposals[0]);
    }
    // The transport's normalizeItems keeps lesson/statement + subject and
    // DROPS unknown fields, so the verdict items carry lesson=<id> and
    // subject=<domain> (the prompt demands exactly that shape).
    const items = verdict.proposals.filter(
      (p) =>
        p &&
        typeof p === 'object' &&
        typeof (p.lesson ?? p.statement) === 'string' &&
        typeof p.subject === 'string',
    );
    if (items.length) {
      return items.map((p) => ({ id: String(p.lesson ?? p.statement), domain: p.subject }));
    }
    // The model answered in the proposals envelope but not in our shape:
    // try the first item's raw text (the model may have nested the JSON).
    if (verdict.proposals.length && typeof verdict.proposals[0] === 'string') {
      return classifyVerdict(verdict.proposals[0]);
    }
    return null;
  }
  if (typeof verdict.text === 'string') return classifyVerdict(verdict.text);
  return null;
}

async function classifyDomains(opts = {}) {
  let store = opts.store || null;
  let owned = false;
  let cfg = null;
  try {
    if (!store) {
      cfg = resolveConfig(opts.configPath ? { configPath: opts.configPath } : {});
      store = await buildStore(cfg.mm);
      owned = true;
    }
    let userIds;
    if (opts.user) {
      userIds = [opts.user];
    } else {
      if (!cfg) cfg = resolveConfig(opts.configPath ? { configPath: opts.configPath } : {});
      const { createIngestAdapter } = require('../product-b/ingest.js');
      const adapter = createIngestAdapter({
        connectionString: resolveConn(cfg.mm) || undefined,
        dbName: process.env.MM_LIBRECHAT_DB || 'LibreChat',
        stateDbName: (cfg.mm && cfg.mm.dbName) || 'mm_memory',
      });
      userIds = await adapter.listUserIds();
      await adapter.close().catch(() => {});
    }

    // The model layer: the same transport the ingestion uses (extraction
    // tier). No transport configured -> the LLM stage degrades to skipped
    // with a visible reason; the scope stage still runs.
    // The transport: an INJECTED one wins (tests inject a stub shaped like
    // the model layer's call()); otherwise build it from the resolved config
    // (the extraction tier, same endpoint as ingestion). No transport -> the
    // LLM stage degrades to a visible skip; the scope stage still runs.
    let transport = opts.transport || null;
    if (!transport && !opts.transportOnly && cfg) {
      const route = loadRoute();
      const layer = route.buildModelLayer(cfg.mm, cfg.appConfig);
      if (layer && !layer.zeroLLM) transport = layer;
    }

    const out = {
      users: userIds.length,
      scanned: 0,
      scopeStamped: 0,
      llmStamped: 0,
      llmSkippedNoTransport: 0,
      llmFailed: 0,
      alreadyStamped: 0,
      dryRun: opts.dryRun === true,
      // MM-122: --test mode reporting (absent keys when not in test mode).
      ...(Number.isInteger(opts.testLimit) && opts.testLimit > 0
        ? { testLimit: opts.testLimit, testSampled: 0 }
        : {}),
      failed: [],
    };

    const SCOPE_MAP = { person: 'personal', context: 'world' };
    for (const uid of userIds) {
      const rows = await store.listRows(uid, {});
      const lessons = rows.filter(
        (r) => r && r.kind === undefined && r.lesson && r.entity && r.entity.slug,
      );
      out.scanned += lessons.length;
      const unstamped = lessons.filter((r) => !r.domain);
      out.alreadyStamped += lessons.length - unstamped.length;

      // Stage 1: scope mapping (deterministic).
      const scopeCandidates = unstamped.filter((r) => SCOPE_MAP[(r.entity || {}).scope]);
      let llmCandidates = unstamped.filter((r) => !SCOPE_MAP[(r.entity || {}).scope]);
      // MM-122: --test=N samples at most N rows per user. Deterministic:
      // sorted by id first, then evenly spaced picks, so a diagnostic run
      // and a re-run see the SAME rows (no flapping sample).
      if (
        Number.isInteger(opts.testLimit) &&
        opts.testLimit > 0 &&
        llmCandidates.length > opts.testLimit
      ) {
        const sorted = [...llmCandidates].sort((x, y) => String(x.id).localeCompare(String(y.id)));
        const step = sorted.length / opts.testLimit;
        const picked = [];
        for (let k = 0; k < opts.testLimit; k++) {
          picked.push(sorted[Math.floor(k * step)]);
        }
        llmCandidates = picked;
        out.testSampled = (out.testSampled || 0) + sorted.length - opts.testLimit;
      }

      if (!out.dryRun) {
        for (const r of scopeCandidates) {
          try {
            const next = Object.assign({}, r, {
              domain: SCOPE_MAP[r.entity.scope],
              domain_provenance: 'scope-inferred',
            });
            await store.replaceLedgerRow(uid, next);
            out.scopeStamped++;
          } catch (e) {
            out.failed.push({ userId: uid, id: r.id, error: e.message });
          }
        }
      } else {
        out.scopeStamped += scopeCandidates.length;
      }

      // Stage 2: LLM classification of the rest, batched.
      if (llmCandidates.length === 0) continue;
      if (!transport) {
        out.llmSkippedNoTransport += llmCandidates.length;
        continue;
      }
      for (let i = 0; i < llmCandidates.length; i += CLASSIFY_CHUNK) {
        const chunk = llmCandidates.slice(i, i + CLASSIFY_CHUNK);
        const listing = chunk
          .map((r) => `${r.id}\t${String(r.lesson).replace(/\s+/g, ' ').slice(0, 300)}`)
          .join('\n');
        const input = `${CLASSIFY_PROMPT}\n\nLESSONS:\n${listing}`;
        let verdict = null;
        try {
          const result = await transport.call('extraction', {
            input,
            userId: uid,
            promptText: CLASSIFY_PROMPT,
          });
          // MM-122 fix: the extraction tier returns normalized proposal
          // OBJECTS, never v.text. verdictDomains reads the real shape.
          verdict = verdictDomains(result && result.verdict);
        } catch (_) {
          verdict = null;
        }
        if (!verdict) {
          out.llmFailed += chunk.length;
          continue;
        }
        const byId = new Map(verdict.map((d) => [String(d && d.id), String(d && d.domain)]));
        for (const r of chunk) {
          const domain = byId.get(r.id);
          if (!['personal', 'reflection', 'world'].includes(domain)) {
            out.llmFailed++;
            continue;
          }
          if (out.dryRun) {
            out.llmStamped++;
            continue;
          }
          try {
            const next = Object.assign({}, r, {
              domain,
              domain_provenance: 'llm-classified',
            });
            await store.replaceLedgerRow(uid, next);
            out.llmStamped++;
          } catch (e) {
            out.failed.push({ userId: uid, id: r.id, error: e.message });
          }
        }
      }
    }
    return out;
  } finally {
    if (owned && store && typeof store.close === 'function') {
      await store.close().catch((e) => console.error('[mm-admin] store close failed:', e.message));
    }
  }
}

async function classifyDomainsSub(flags) {
  const summary = await classifyDomains({
    user: flags.user,
    dryRun: flags.dryRun === true,
    testLimit: flags.testLimit,
  });
  // MM-123 (owner ruling: have the backfill live): the backfill ends by
  // republishing the touched pages, so the domain pills are live immediately
  // — no second command. Dry runs never write, never republish.
  // MM-123 follow-up: the gate used to require NEW stamps this run, so a run
  // that found everything already stamped (idempotent re-run) skipped the
  // republish — and a store whose pages were never republished after the
  // backfill stayed all-unsegmented with nothing to trigger the fix. The
  // republish is idempotent and cheap; run it on every non-dry run.
  if (!summary.dryRun) {
    try {
      const { republishAllPages } = require('../product-b/republish.js');
      // Reuse the SAME store the classify run used: pass it through.
      // classifyDomains closes its store in finally, so rebuild a short-lived
      // one for the republish (same resolved connection).
      const cfg = resolveConfig();
      const store = await buildStore(cfg.mm);
      try {
        const userIds = flags.user ? [flags.user] : await listAllUserIds(cfg);
        let ok = 0;
        for (const uid of userIds) {
          const r = await republishAllPages(store, uid);
          ok += r.ok;
        }
        summary.republished = ok;
      } finally {
        await store.close().catch(() => {});
      }
    } catch (e) {
      summary.republishFailed = e.message;
    }
  }
  console.log(JSON.stringify(summary, null, 2));
  console.error(
    `[mm-admin] classify-domains${summary.dryRun ? ' (DRY RUN)' : ''}${summary.testLimit ? ` (TEST ${summary.testLimit}/user)` : ''}: scanned ${summary.scanned}, scope ${summary.scopeStamped}, llm ${summary.llmStamped}, llm-failed ${summary.llmFailed}, no-transport ${summary.llmSkippedNoTransport}, already stamped ${summary.alreadyStamped}, failed ${summary.failed.length}${summary.republished !== undefined ? `, republished ${summary.republished} pages` : ''}${summary.republishFailed ? `, REPUBLISH FAILED: ${summary.republishFailed}` : ''}`,
  );
}

function userIdsGiven(opts) {
  return !!(opts && opts.user);
}

/** MM-123: the user enumeration shared by republish/embed/classify-domains:
 *  every user owning a conversation (the ingestion adapter's listUserIds). */
async function listAllUserIds(cfg) {
  const { createIngestAdapter } = require('../product-b/ingest.js');
  const adapter = createIngestAdapter({
    connectionString: resolveConn(cfg.mm) || undefined,
    dbName: process.env.MM_LIBRECHAT_DB || 'LibreChat',
    stateDbName: (cfg.mm && cfg.mm.dbName) || 'mm_memory',
  });
  const userIds = await adapter.listUserIds();
  await adapter.close().catch(() => {});
  return userIds;
}

async function embedSub(flags) {
  const cfg = resolveConfig(flags.configPath ? { configPath: flags.configPath } : {});
  const summary = await embed({ user: flags.user, appConfig: cfg.appConfig });
  if (!summary) {
    console.error(
      '[mm-admin] embed: embeddings are DISABLED in the config (memory.mm.embeddings.enabled must be exactly true). Nothing was written; refusing to exit silently.',
    );
    process.exit(2);
  }
  console.log(JSON.stringify(summary, null, 2));
  console.error(
    `[mm-admin] embedded: ${summary.embedded}/${summary.pages} pages across ${summary.users} users, ${summary.failed.length} failed`,
  );
}

// ── help / CLI surface ───────────────────────────────────────────────────────

const HELP = `mm-admin — MM-94 admin ops CLI (docker exec IS the trust boundary; no auth).

Usage:
  docker exec LibreCowork node /app/api/server/mm-memory/scripts/mm-admin.js <subcommand>

Subcommands:
  ingest-run [--user <userId>] [--timeout <ms>]
                                 Run the ingestion pass. Without --user, runs for
                                 ALL users: this is admin tooling, so the route's
                                 memory.mm.ingest.allUsersOnRun gate does NOT
                                 apply — docker exec IS the admin boundary.
                                 Writes to the MM store. Prints the run summary
                                 JSON on stdout, a verdict line on stderr.
                                 Progress goes to stderr: one line per model call
                                 (phase, model, input length, timing, verdict)
                                 plus a 60s heartbeat while the run is in flight.
                                 --timeout <ms>: hard-stop bound for the run,
                                 positive integer milliseconds. Default 300000
                                 (5 min); use 1800000 for a 30 min run.
  link-run [--user <userId>] [--force] [--dry-run] [--budget-ms <ms>]
                                 MM-138: the standalone nightly relink pass.
                                 ONE link pass over the whole graph (the
                                 existing link-growth mechanism: candidate
                                 generation + judge + verdict memory) plus
                                 the surgical see_also republish of touched
                                 slugs. Conversation ingest is NOT touched.
                                 Without --user, runs for ALL users (same
                                 enumeration as ingest-run). Prints the run
                                 summary JSON on stdout, a verdict line on
                                 stderr; per-run wall-clock and avg seconds
                                 per judged call are in the summary (the
                                 latency measurement, MM-124 §3).
                                 --force: manual full run — re-litigates
                                 decided pairs and bypasses the wall-clock
                                 budget. Manual-only by design.
                                 --dry-run: counts what WOULD be judged and
                                 writes nothing.
                                 --budget-ms <ms>: override the pass-local
                                 wall-clock budget for this run (yaml knob:
                                 memory.mm.ingest.passes.linkGrowth.budgetMs).
                                 --timeout <ms>: hard-stop bound (default
                                 300000; use 1800000 for a 30 min run).
  skill-candidates --user <userId> [--dry-run] [--out <dir>] [--timeout <ms>]
                                 MM-131: draft SKILL.md candidates from
                                 mature task-type pages (port of the old
                                 consolidate Phase 6). --user is REQUIRED
                                 (per-user pass; no all-users mode). Drafts
                                 are written to <out>/<slug>/SKILL.md with a
                                 DRAFT header (default out: ./skill-candidates
                                 under the cwd) and the full draft text also
                                 rides in the stdout summary JSON, so an
                                 admin can retrieve drafts without docker cp.
                                 Never writes into any skills/ tree; promotion
                                 into a real skill is a human act. Maturity
                                 bar and knobs: memory.mm.skillPromotion in
                                 the yaml (minSources 4, minRetrospective 2,
                                 minSourcesDelta 2 by default).
                                 --dry-run: reports what WOULD be drafted;
                                 writes nothing.
                                 --timeout <ms>: hard-stop bound (default
                                 300000).
  republish [--user <userId>]    MM-110: standalone see_also republish. Projects
                                 every page through the alias-aware ledger
                                 projection (buildSeeAlso + mergeSeeAlso, the
                                 same core the nightly and rebuild paths use),
                                 so projections are byte-identical across
                                 paths. No model layer needed. Without
                                 --user, runs for ALL users (same enumeration
                                 as ingest-run). Prints the summary JSON on
                                 stdout and a verdict line on stderr.
                                 Writes page projections to the MM store.
  embed [--user <userId>]       MM-114: backfill mm_embeddings. Embeds every
                                 page of the user(s) (sequential, idempotent:
                                 same text+model replaces, never duplicates).
                                 Requires memory.mm.embeddings.enabled to be
                                 EXACTLY true in the resolved config; when
                                 disabled, exits 2 with a loud message and
                                 writes nothing. Prints the summary JSON on
                                 stdout and a verdict line on stderr.
                                 Writes vectors to the MM store.
  cost-overview                  Read-only cost overview (actual snapshots +
                                 nightly/rebuild projections) as JSON on stdout.
  classify-domains [--user U] [--dry-run] [--test N]
                                 MM-122: assign the LEGACY rows their domains.
                                 Stage 1 maps entity.scope (person->personal,
                                 context->world, marker scope-inferred).
                                 Stage 2 classifies the rest with one batched
                                 model call per 20 lessons (marker
                                 llm-classified); a failed verdict leaves the
                                 row unstamped. Idempotent; --dry-run counts
                                 what WOULD be stamped and writes nothing.
                                 --test N: classify at most N rows per user
                                 (deterministic even-spacing sample, default
                                 10) — a diagnostic run without the full
                                 batch time.

Config resolution order:
  1. $MM_ADMIN_CONFIG (explicit yaml path)
  2. /app/librechat.yaml (the production config)
  memory.mm is read from the yaml. If the yaml is missing/unreadable or has no
  memory.mm, the CLI falls back to env (MONGO_URI, MM_LIBRECHAT_DB,
  MM_MONGO_URI) and warns loudly on stderr — that run may differ from
  production (handover §3.3).

Exit codes: 0 = ok, 2 = usage error (unknown/missing subcommand).
`;

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    // MM-112 follow-up: accept BOTH `--flag value` and `--flag=value`.
    // The `=` form was silently ignored (hit live 2026-12-16:
    // `--timeout=1000000` ran at the 300s default).
    let name = argv[i];
    let inlineValue;
    const eq = name.indexOf('=');
    if (name.startsWith('--') && eq > 2) {
      inlineValue = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    if (name === '--user') {
      flags.user = inlineValue !== undefined ? inlineValue : argv[++i];
    } else if (name === '--timeout') {
      flags.timeout = inlineValue !== undefined ? inlineValue : argv[++i];
    } else if (name === '--dry-run') {
      // MM-122: classify-domains dry run (count what WOULD be stamped).
      flags.dryRun = inlineValue !== undefined ? inlineValue === 'true' : true;
    } else if (name === '--force') {
      // MM-138: link-run --force: manual full run (re-litigate decided
      // pairs, bypass the wall-clock budget). Manual-only surface.
      flags.force = inlineValue !== undefined ? inlineValue === 'true' : true;
    } else if (name === '--out') {
      // MM-131: skill-candidates output dir for the drafted SKILL.md files.
      flags.out = inlineValue !== undefined ? inlineValue : argv[++i];
    } else if (name === '--budget-ms') {
      // MM-138: override the pass-local wall-clock budget for this run.
      const raw = inlineValue !== undefined ? inlineValue : argv[++i];
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) flags.budgetMs = n;
    } else if (name === '--test') {
      // MM-122: sample mode — classify at most N rows per user (default 10).
      // A diagnostic run without burning the full 1324-row batch time.
      const raw = inlineValue !== undefined ? inlineValue : argv[++i];
      const n = Number(raw);
      flags.testLimit = Number.isInteger(n) && n > 0 ? n : 10;
    }
  }
  return flags;
}

async function main(argv = process.argv.slice(2)) {
  const [sub, ...rest] = argv;
  if (sub === '--help' || sub === '-h' || sub === 'help') {
    console.log(HELP);
    return;
  }
  if (!sub) {
    console.error(HELP);
    process.exitCode = 2;
    return;
  }
  if (sub === 'ingest-run') {
    const flags = parseFlags(rest);
    // Hard stop: the mongo driver's default server-selection wait can leave an
    // unreachable-host CLI hanging for two minutes after all work is done. The
    // CLI must exit; a killed process cannot wedge the operator's terminal.
    // --timeout <ms> raises the bound for long runs (default 300000 = 5 min).
    // (unref'd timer => never keeps the loop alive on its own.)
    const hardStopMs = resolveHardStopMs(flags);
    const hardStop = setTimeout(() => {
      console.error(
        `[mm-admin] fatal: hard stop after ${Math.round(hardStopMs / 1000)}s — run still in progress? raise --timeout <ms> or check the model endpoint`,
      );
      process.exit(1);
    }, hardStopMs);
    hardStop.unref();
    await ingestRun(flags);
    return;
  }
  if (sub === 'link-run') {
    // MM-138: same hard-stop discipline as ingest-run (the driver's
    // server-selection wait must never wedge the operator's terminal).
    const flags = parseFlags(rest);
    const hardStopMs = resolveHardStopMs(flags);
    const hardStop = setTimeout(() => {
      console.error(
        `[mm-admin] fatal: hard stop after ${Math.round(hardStopMs / 1000)}s — run still in progress? raise --timeout <ms> or check the model endpoint`,
      );
      process.exit(1);
    }, hardStopMs);
    hardStop.unref();
    await linkRun({ flags });
    return;
  }
  if (sub === 'skill-candidates') {
    // MM-131: same hard-stop discipline as ingest-run (the driver's
    // server-selection wait must never wedge the operator's terminal).
    const flags = parseFlags(rest);
    const hardStopMs = resolveHardStopMs(flags);
    const hardStop = setTimeout(() => {
      console.error(
        `[mm-admin] fatal: hard stop after ${Math.round(hardStopMs / 1000)}s — run still in progress? raise --timeout <ms> or check the model endpoint`,
      );
      process.exit(1);
    }, hardStopMs);
    hardStop.unref();
    await skillCandidates({ flags });
    return;
  }
  if (sub === 'republish') {
    await republishSub(parseFlags(rest));
    return;
  }
  if (sub === 'embed') {
    await embedSub(parseFlags(rest));
    return;
  }
  if (sub === 'classify-domains') {
    await classifyDomainsSub(parseFlags(rest));
    return;
  }
  if (sub === 'cost-overview') {
    await costOverview();
    return;
  }
  console.error(HELP);
  process.exitCode = 2;
}

module.exports = {
  resolveConfig,
  computeVerdict,
  printVerdict,
  resolveHardStopMs,
  parseFlags, // MM-112 follow-up: exported for the --flag=value test
  withProgressLogging,
  republish, // MM-110: standalone see_also republish core (store-injectable)
  embed, // MM-114: vector backfill core (store-injectable, config-gated)
  classifyDomains, // MM-122: legacy domain backfill core (store-injectable)
  linkRun, // MM-138: standalone relink pass core
  skillCandidates, // MM-131: skill-candidate drafting pass core
  classifyVerdict, // MM-122: exported for the unit test
  verdictDomains, // MM-122 fix: the verdict-shape reader (proposals | text)
  main,
};

if (require.main === module) {
  main()
    .then(() => {
      // Explicit exit so lingering driver handles cannot keep the CLI alive,
      // but NEVER clobber a usage-error exit code set via process.exitCode.
      process.exit(process.exitCode || 0);
    })
    .catch((e) => {
      console.error('[mm-admin] fatal:', e && e.message ? e.message : e);
      process.exit(1);
    });
}
