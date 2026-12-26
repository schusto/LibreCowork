#!/usr/bin/env node
'use strict';
// mm175-s4-merge.js — MM-175 S4 operator CLI: the ARBITRATED page-absorption
// pass (owner ruling M-R3 expanded 2026-12-26: implement the merge-arbitration
// order). Wraps product-b/merge-arbitration.js exactly like
// mm145-recurrence.js wraps the recurrence judge: same yaml config bootstrap,
// same store construction discipline, operator trust boundary (this CLI is
// only reachable through docker exec or an explicit host-side run), dry-run
// posture via explicit subcommand.
//
// Subcommands:
//   dry-run --user <userId> [--json] [--out <path>] [--embedder]
//       Capture-only over BOTH writers in ruled order (entity evidence FIRST,
//       alias heuristic SECOND against fresh state). ZERO writes; exports
//       every proposed pair with origin attribution (proposer entity|alias).
//       Without --embedder the entity pass runs KEYWORD mode: stricter bars,
//       visible as entityMode:'keyword' — conservative by construction.
//   apply --user <userId> [--json] [--out <path>] [--embedder]
//       Same decision phase against the recorder, then FLUSHES recorded alias
//       rows to the live store in ruled order. Append-only, replay-safe
//       (content-derived ids dedupe at appendRow). The only mutation surface;
//       nightly toggles for both writers remain DEFAULT OFF.
//
// Read-before-write doctrine: dry-run first, review the exported pairs, then
// apply. Apply re-decides from LIVE state (never trusts stale verdict files);
// unchanged stock replays byte-exactly because every id is content-derived.
//
// Config resolution mirrors mm-admin.js / mm145-recurrence.js: the SAME
// librechat.yaml as production (memory.mm block), env fallback with a warning.
// Never prints api keys.

const fs = require('fs');

function loadYaml() {
  try {
    return require('js-yaml');
  } catch (_e) {
    const candidate = process.env.MM_YAML_MODULE || '/app/node_modules/js-yaml';
    return require(candidate);
  }
}

function resolveConfig(opts = {}) {
  const warnings = [];
  const configPath = opts.configPath || process.env.MM_ADMIN_CONFIG || '/app/librechat.yaml';
  let appConfig = {};
  let yamlOk = false;
  try {
    const yaml = loadYaml();
    const parsed = yaml.load(fs.readFileSync(configPath, 'utf8'));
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

/** Optional embedding-mode embedder through the ONE shared construction path
 *  (createSemanticLeg honors memory.mm.embeddings; returns null when disabled
 *  — never fabricates one). Host-side note: the yaml baseUrl is usually
 *  container-only; override via MM_EMBED_URL (resolveEmbeddingsConfig reads
 *  it before falling back). */
async function buildCliEmbedder(cfg, conn) {
  const { createSemanticLeg } = require('../product-b/embeddings.js');
  const { MongoClient } = require(require('../product-b/store.js').resolveDriverPath());
  const mc = new MongoClient(conn);
  await mc.connect();
  const dbName = (cfg.mm && cfg.mm.dbName) || 'mm_memory';
  const leg = createSemanticLeg({ db: mc.db(dbName), appConfig: cfg.appConfig });
  return { client: mc, embedder: leg ? leg.embedder : null };
}

async function main() {
  const argv = process.argv.slice(2);
  const mode = argv[0];
  if (mode !== 'dry-run' && mode !== 'apply') {
    console.error(
      'usage: mm175-s4-merge.js dry-run|apply --user <userId> [--json] [--out <path>] [--embedder]',
    );
    process.exit(2);
  }
  const flags = parseFlags(argv.slice(1));
  if (typeof flags.user !== 'string' || !flags.user) {
    console.error('error: --user <userId> is required');
    process.exit(2);
  }
  const cfg = resolveConfig();
  const store = await buildStore(cfg.mm);
  let embedder;
  let extraClient = null;
  try {
    if (flags.embedder === true) {
      const conn = resolveConn(cfg.mm) || 'mongodb://127.0.0.1:27017';
      const built = await buildCliEmbedder(cfg, conn);
      extraClient = built.client;
      embedder = built.embedder;
      if (!embedder) {
        console.error(
          '[s4] WARNING: --embedder requested but the semantic leg declined' +
            ' (memory.mm.embeddings.enabled? MM_EMBED_URL?) - keyword mode, visible in output',
        );
      }
    }
    const { runArbitratedMerge } = require('../product-b/merge-arbitration.js');
    const result = await runArbitratedMerge({
      userId: flags.user,
      store,
      ...(embedder ? { entityDeps: { embedder } } : {}),
      dryRun: mode === 'dry-run',
    });
    const out = {
      mode,
      entityMode: result.entity.mode,
      entityMerged: (result.entity.merged || []).length,
      entitySkipped: result.entity.skipped,
      entityErrors: result.entity.errors,
      aliasProposed: result.alias.proposed,
      aliasMerged: result.alias.merged,
      aliasSkipped: result.alias.skipped,
      aliasSkippedAttested: result.alias.skippedAttested || 0,
      aliasErrors: result.alias.errors,
      pairs: result.pairs,
      flushed: result.flushed,
      notes: result.notes,
    };
    if (flags.json === true) console.log(JSON.stringify(out, null, 2));
    else {
      console.log(`MM-175 S4 arbitrated merge (${mode}) entityMode=${out.entityMode}`);
      console.log(
        `entity: merged=${out.entityMerged} skipped=${JSON.stringify(out.entitySkipped)} | ` +
          `alias: proposed=${out.aliasProposed} merged=${out.aliasMerged} ` +
          `skipped=${out.aliasSkipped} attested-guard-skips=${out.aliasSkippedAttested}`,
      );
      for (const p of out.pairs) console.log(`  [${p.proposer}] ${p.pair} id=${p.id}`);
      for (const n of out.notes) console.log(`  note: ${n}`);
    }
    if (typeof flags.out === 'string' && flags.out) {
      fs.writeFileSync(flags.out, JSON.stringify(out, null, 2));
      console.error(`[s4] report written to ${flags.out}`);
    }
    if (out.pairs.length > 100) {
      console.error(
        `[s4] GATE: ${out.pairs.length} new alias rows (> 100).` +
          " STOP rule: do not apply without the owner's word.",
      );
    }
  } finally {
    if (extraClient) await extraClient.close().catch(() => {});
    await store.close().catch((e) => console.error('[s4] store close failed:', e.message));
  }
}

main().catch((e) => {
  console.error('mm175-s4 fatal:', e.message);
  process.exit(1);
});
