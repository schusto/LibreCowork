#!/usr/bin/env node
'use strict';
// mm145-recurrence.js — MM-145 operator CLI: the recurrence judge, dry-run
// (Layer 0) and apply (Layer 2).
//
// Invocation (inside the container):
//   docker exec LibreCowork node /app/api/server/mm-memory/scripts/mm145-recurrence.js <subcommand> [flags]
//
// Subcommands:
//   dry-run --user <userId> [--json] [--out <path>] [--grouping subjectKey|entity-slug] [--min-containment 0.9]
//       Layer 0: plan subject-group clusters, run the judge, report what
//       WOULD be confirmed. READ-ONLY: zero writes on any collection.
//   apply --user <userId> [--json] [--date YYYY-MM-DD] [--grouping ...] [--min-containment 0.9]
//       MM-175 S3a/S3b: --grouping entity-slug clusters within entity.slug
//       instead of the MM-141 subject key (default stays subjectKey).
//       --min-containment gates APPLY to judge-ok clusters whose conservative
//       (min-pairwise) containment >= threshold; lower ones are reported as
//       skipped for human review (owner ruling M-R2, 2026-12-26).
//       --allow-clusters <csv-keys>|@<file.json> restricts APPLY to exactly
//       these cluster keys (the owner-review band carrier); other judge-ok
//       clusters skip visibly. Unset: no restriction.
//       Layer 2: judge, then confirm each confirmed cluster (>= 2 distinct
//       convs) through the EXISTING lifecycle path (createResolveRunner ->
//       core/lifecycle.js two-source rule) + a recurrence-confirm audit row.
//       Writes to the live store. Idempotent: re-running over unchanged
//       state confirms nothing new.
//
// Config resolution mirrors scripts/mm-admin.js: the SAME librechat.yaml as
// production (memory.mm block), the SAME buildModelLayer builder the route
// uses (one implementation, reachable — MM-87 lesson). The recurrence tier
// (memory.mm.tiers.recurrenceModel, defaulting to extractionModel) is wired
// there; without a transport every cluster degrades to not-confirmed.
//
// Safety: never prints api keys. dry-run writes nothing. apply is gated by
// the operator (this CLI is only reachable through docker exec).

const path = require('path');
const fs = require('fs');
const Module = require('module');

// ── config loading (same discipline as mm-admin.js) ──────────────────────────
function loadYaml() {
  try {
    return require('js-yaml');
  } catch (_e) {
    return require('/Users/erik/proj/cowork/LibreCowork/node_modules/js-yaml');
  }
}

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
    }
  } catch (e) {
    warnings.push(`WARNING: could not read config ${configPath} (${e.message}); env fallback.`);
  }
  const mm = yamlOk && appConfig.memory && appConfig.memory.mm ? appConfig.memory.mm : null;
  if (!mm) {
    for (const w of warnings) console.error(w + ' (source: env — may DIFFER from production)');
    return { mm: {}, appConfig: yamlOk ? appConfig : {}, source: 'env', warnings };
  }
  return { mm, appConfig, source: 'yaml', warnings };
}

// ── route module bootstrap (middleware stub; same pattern as mm-admin.js) ────
function loadRoute() {
  const stub = { requireJwtAuth: () => {}, configMiddleware: () => {} };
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

// ── store construction (mirrors mm-admin.js buildStore) ──────────────────────
function resolveConn(mm) {
  let conn = (mm && mm.connectionString) || process.env.MM_MONGO_URI;
  if (!conn && process.env.MONGO_URI) {
    conn = process.env.MONGO_URI.replace(/\/[^/]*\/?$/, '/');
  }
  return conn;
}

async function buildStore(mm) {
  const { createStore } = require('../product-b/store.js');
  const store = createStore({
    connectionString: resolveConn(mm) || undefined,
    dbName: (mm && mm.dbName) || 'mm_memory',
  });
  await store.connect();
  await Promise.race([
    store.init(),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('store.init() timed out after 15s')), 15000).unref(),
    ),
  ]);
  return store;
}

// ── flags ────────────────────────────────────────────────────────────────────
function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const name = argv[i].slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        flags[name] = next;
        i++;
      } else {
        flags[name] = true;
      }
    }
  }
  return flags;
}

// ── report printing ──────────────────────────────────────────────────────────
function printReport(result) {
  const t = result.totals;
  const L = [];
  L.push(`MM-145 recurrence judge — ${result.dryRun ? 'DRY RUN (read-only)' : 'APPLY'}`);
  L.push(
    `groups=${t.groups} rowsInGroups=${t.rowsInGroups} clustersJudged=${t.clustersJudged} ` +
      `clustersConfirmed=${t.clustersConfirmed} rowsFlippable=${t.rowsFlippable} degraded=${t.degraded}`,
  );
  if (!result.dryRun) {
    L.push(
      `applied=${result.applied.length} auditRows=${result.auditRows.length} skipped=${result.skipped.length}`,
    );
    for (const a of result.applied)
      L.push(`  CONFIRMED ${a.subject}: members=${a.member_ids.join(',')} audit=${a.audit_id}`);
    for (const s of result.skipped) L.push(`  skipped ${s.cluster_key || s.row_id}: ${s.why}`);
  }
  L.push('');
  L.push('per-group breakdown (judged / confirmed / flippable rows):');
  for (const g of result.judge.perGroup)
    L.push(`  ${g.subject}: ${g.judged} / ${g.confirmed} / ${g.flippableRows}`);
  L.push('');
  L.push('sample verdicts (capped 20):');
  for (const v of result.judge.verdicts.slice(0, 20))
    L.push(
      `  [${v.confirm ? 'CONFIRM' : 'reject'}] ${v.subject} convs=${v.convs.length} rows=${v.row_ids.length} reason="${v.reason}"`,
    );
  console.log(L.join('\n'));
}

// ── subcommands ──────────────────────────────────────────────────────────────
async function run(flags) {
  const dryRun = process.argv[2] === 'dry-run';
  const apply = process.argv[2] === 'apply';
  if (!dryRun && !apply) {
    console.error('usage: mm145-recurrence.js dry-run|apply --user <userId> [--json]');
    process.exit(2);
  }
  if (typeof flags.user !== 'string' || !flags.user) {
    console.error('error: --user <userId> is required (the pass is per-user)');
    process.exit(2);
  }
  const cfg = resolveConfig();
  const route = loadRoute();
  const modelLayer = route.buildModelLayer(cfg.mm, cfg.appConfig);
  const store = await buildStore(cfg.mm);
  const { createResolveTools } = require('../product-b/mcp-tools.js');
  // The resolve runner comes through the SAME tools factory the route uses:
  // one lifecycle path, no hand-wiring (MM-87 lesson).
  const tools = createResolveTools({ store, libDb: () => null });
  try {
    let grouping;
    if (typeof flags.grouping === 'string' && flags.grouping) {
      const g = flags.grouping.trim();
      if (/^(entity[-_]?slug)$/i.test(g)) grouping = 'entitySlug';
      else if (/^subject[-_]?key$/i.test(g)) grouping = 'subjectKey';
      else {
        console.error('error: --grouping must be subject-key or entity-slug');
        process.exit(2);
      }
    }
    let minContainment;
    if (typeof flags['min-containment'] === 'string') {
      minContainment = Number(flags['min-containment']);
      if (!Number.isFinite(minContainment) || minContainment <= 0 || minContainment > 1) {
        console.error('error: --min-containment must be a number in (0,1]');
        process.exit(2);
      }
    }
    let allowClusterKeys;
    if (typeof flags['allow-clusters'] === 'string' && flags['allow-clusters']) {
      let raw = flags['allow-clusters'];
      if (raw.startsWith('@')) raw = fs.readFileSync(raw.slice(1), 'utf8');
      const pickArray = (obj) => {
        // Accepted JSON shapes: a bare array, or an object carrying one of
        // cluster_keys / auto / review (the S3b review-band artifact shape).
        if (Array.isArray(obj)) return obj;
        for (const k of ['cluster_keys', 'auto', 'review']) {
          if (obj && Array.isArray(obj[k])) return obj[k];
        }
        return null;
      };
      let keys = null;
      try {
        keys = pickArray(JSON.parse(raw));
      } catch (_) {
        /* not JSON -> CSV below */
      }
      if (!keys)
        keys = raw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
      if (!Array.isArray(keys) || !keys.length) {
        console.error('error: --allow-clusters wants CSV keys, JSON array, @file');
        process.exit(2);
      }
      allowClusterKeys = keys.map(String);
    }
    const result = await require('../product-b/recurrence-judge.js').applyConfirmed({
      store,
      resolveRunner: tools,
      modelLayer,
      userId: flags.user,
      ...(typeof flags.date === 'string' ? { date: flags.date } : {}),
      ...(grouping ? { grouping } : {}),
      ...(typeof minContainment === 'number' ? { minContainment } : {}),
      ...(allowClusterKeys ? { allowClusterKeys } : {}),
      dryRun,
    });
    if (flags.json === true || process.argv.includes('--json')) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printReport(result);
    }
    if (typeof flags.out === 'string' && flags.out) {
      fs.writeFileSync(flags.out, JSON.stringify(result, null, 2));
      console.error(`[mm145] full report written to ${flags.out}`);
    }
    if (dryRun && result.totals.rowsFlippable > 100) {
      console.error(
        `[mm145] GATE: dry-run would confirm ${result.totals.rowsFlippable} rows (> 100). STOP: this is a ruling point, do not apply without the owner's word.`,
      );
    }
  } finally {
    await store.close().catch((e) => console.error('[mm145] store close failed:', e.message));
  }
}

run(parseFlags(process.argv.slice(3))).catch((e) => {
  console.error('mm145 fatal:', e.message);
  process.exit(1);
});
