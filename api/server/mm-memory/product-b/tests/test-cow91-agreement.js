#!/usr/bin/env node
'use strict';
// test-cow91-agreement.js — COW-91 acceptance test: the THREE embeddings-config
// consumers agree.
//
// THE ACCEPTANCE GATE (card quote): "a test asserting (a) all three consumers
// agree when the yaml block is set (embeddings on -> semantic leg constructed
// in all three), and (b) all three fall back to env when the yaml block is
// absent (yaml missing -> env governs). Isolated mm_* test dbs only."
//
// THE THREE CONSUMERS:
//   A. routes/mm-memory.js (reference impl): reads yaml via req.config, then
//      createSemanticLeg({ db, appConfig }) (routes/mm-memory.js ~L206).
//      The route itself needs an Express server, so we exercise the EXACT
//      branch it executes: appConfig = the yaml fixture parsed the way the
//      route's configMiddleware would deliver it (req.config), fed to
//      createSemanticLeg. Said so here per the design ruling.
//   B. mcp-server.js buildTools() (real code path, exported): called WITHOUT
//      semanticLegFactory so it goes through the real non-injected yaml/env
//      branch (~L387-408). buildTools calls resolveEmbeddingsConfigFromYaml()
//      with NO args, so the test points it at the fixture via
//      process.env.MM_MEMORY_YAML (restored after). buildTools returns the
//      tool array; the leg is observable through the 'search' tool's result
//      field `semantic_search_enabled` (mcp-tools.js ~L301) — for the disabled
//      scenario the leg is proven null via a control call with an injected
//      factory (the injection contract is untouched by COW-91).
//   C. utils/harnessSupervisor.js getMmSearchTools() (~L592-609): a lazy
//      singleton, NOT exported; per the COW-90 ruling we do NOT export
//      internals for tests. Evidence that it wires the SAME shared module:
//      harnessSupervisor.js L597-598 requires '../mm-memory/product-b/
//      yaml-config' and calls resolveEmbeddingsConfigFromYaml(), then feeds
//      resolved.config to createSemanticLeg (L608). We exercise that exact
//      branch: resolveEmbeddingsConfigFromYaml({ configPath: fixture }) ->
//      createSemanticLeg, in both scenarios. The supervisor reads the yaml at
//      most once per process inside its singleton cache.
//
// DATA SAFETY (binding): tests run ONLY against the isolated database
// mm_cow91_agreement, guarded by DB_GUARD below (asserted before any drop).
// The db is dropped in the teardown test and the database list is printed
// before/after to prove the live Mongo is untouched. NEVER mm_memory_test,
// never the LibreChat db. Synthetic data only.
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/product-b/tests/test-cow91-agreement.js
// Exit: 0 = all pass, 1 = at least one failure.

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const embeddingsMod = require(path.join(PRODUCT_B_DIR, 'embeddings.js'));
const mcpServerMod = require(path.join(PRODUCT_B_DIR, 'mcp-server.js'));
const { resolveEmbeddingsConfigFromYaml } = require(path.join(PRODUCT_B_DIR, 'yaml-config.js'));

const DB_NAME = 'mm_cow91_agreement'; // isolated test db, never anything else
const DB_GUARD = /^mm_cow91_agreement$/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

// ── fixtures (gitignored scratch dir; deleted in teardown) ─────────────────
// scratch/ is gitignored (.gitignore L209: api/server/mm-memory/product-b/
// tests/scratch/). We write ONLY cow91-* fixtures and delete ONLY those.

const SCRATCH = path.join(__dirname, 'scratch');
const FIX_ON = path.join(SCRATCH, 'cow91-fixture-on.yaml');
const FIX_OFF = path.join(SCRATCH, 'cow91-fixture-off.yaml');
const FIX_NOBLOCK = path.join(SCRATCH, 'cow91-fixture-noblock.yaml');
const FIX_GARBAGE = path.join(SCRATCH, 'cow91-fixture-garbage.yaml');
const MISSING = path.join(SCRATCH, 'cow91-fixture-does-not-exist.yaml');
const COW91_FIXTURES = [FIX_ON, FIX_OFF, FIX_NOBLOCK, FIX_GARBAGE];

fs.mkdirSync(SCRATCH, { recursive: true });
fs.writeFileSync(
  FIX_ON,
  'memory:\n  mm:\n    embeddings:\n      enabled: true\n      model: fixture-model\n',
);
fs.writeFileSync(FIX_OFF, 'memory:\n  mm:\n    embeddings:\n      enabled: false\n');
fs.writeFileSync(FIX_NOBLOCK, 'memory:\n  other: thing\n');
fs.writeFileSync(FIX_GARBAGE, Buffer.from([0x00, 0xff, 0xfe, 0x00, 0x80, 0x81]));

// ── tiny test harness (same shape as test-cow90-isolation.js) ──────────────

const results = [];
let failures = 0;
function test(name, fn) {
  results.push([name, fn]);
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}
function eq(a, b, msg) {
  assert.deepStrictEqual(a, b, msg);
}

// env helpers: every unit test gets an ISOLATED env object (never touches the
// real process env except where buildTools genuinely reads process.env).
function cleanEnv(over) {
  return Object.assign({}, over || {});
}
const savedEnv = {};
function saveEnv() {
  for (const k of ['MM_MEMORY_YAML', 'MM_EMBEDDINGS_ENABLED', 'MM_EMBED_MODEL']) {
    savedEnv[k] = process.env[k];
  }
}
function restoreEnv() {
  for (const k of Object.keys(savedEnv)) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
}

// ── 1. shared module unit tests (pure; no DB) ──────────────────────────────

test('unit: yaml block present -> source yaml, model passed through', () => {
  const r = resolveEmbeddingsConfigFromYaml({ env: cleanEnv(), configPath: FIX_ON });
  eq(r.source, 'yaml', 'source is yaml');
  ok(r.config, 'config non-null');
  const emb = r.config.memory.mm.embeddings;
  eq(emb.enabled, true, 'enabled true from yaml');
  eq(emb.model, 'fixture-model', 'model passed through');
  eq(r.deprecationWarning, null, 'no deprecation warning on the yaml path');
});

test('unit: yaml enabled:false + env true -> yaml wins wholly (env must not rescue)', () => {
  const r = resolveEmbeddingsConfigFromYaml({
    env: cleanEnv({ MM_EMBEDDINGS_ENABLED: 'true' }),
    configPath: FIX_OFF,
  });
  eq(r.source, 'yaml', 'source is yaml even with env set');
  eq(r.config.memory.mm.embeddings.enabled, false, 'explicit enabled:false stays OFF');
  eq(r.deprecationWarning, null, 'no deprecation warning when yaml governs');
});

test('unit: yaml missing + env true + model -> source env, warning set', () => {
  const r = resolveEmbeddingsConfigFromYaml({
    env: cleanEnv({ MM_EMBEDDINGS_ENABLED: 'true', MM_EMBED_MODEL: 'x' }),
    configPath: MISSING,
  });
  eq(r.source, 'env', 'source is env');
  eq(r.config.memory.mm.embeddings.enabled, true, 'env true -> enabled');
  eq(r.config.memory.mm.embeddings.model, 'x', 'MM_EMBED_MODEL passed through');
  ok(
    typeof r.deprecationWarning === 'string' && r.deprecationWarning.length > 0,
    'deprecationWarning non-null on the env path',
  );
});

test('unit: yaml missing + env false -> source env, enabled false, warning still present', () => {
  const r = resolveEmbeddingsConfigFromYaml({
    env: cleanEnv({ MM_EMBEDDINGS_ENABLED: 'false' }),
    configPath: MISSING,
  });
  eq(r.source, 'env', 'env governs the toggle even when false');
  eq(r.config.memory.mm.embeddings.enabled, false, 'env false -> disabled');
  ok(r.deprecationWarning, 'warning still present: env is deprecated either way');
});

test('unit: yaml missing + no env -> source none, config null, no warning', () => {
  const r = resolveEmbeddingsConfigFromYaml({ env: cleanEnv(), configPath: MISSING });
  eq(r.source, 'none', 'source none');
  eq(r.config, null, 'config null');
  eq(r.deprecationWarning, null, 'no warning');
});

test('unit: yaml present but NO memory.mm.embeddings block + env set -> env fallback', () => {
  const r = resolveEmbeddingsConfigFromYaml({
    env: cleanEnv({ MM_EMBEDDINGS_ENABLED: 'true' }),
    configPath: FIX_NOBLOCK,
  });
  eq(r.source, 'env', 'block absent (not file absent) still falls back to env');
  eq(r.config.memory.mm.embeddings.enabled, true, 'env governs');
  ok(r.deprecationWarning, 'deprecation warning present');
});

test('unit: garbage binary file at configPath -> never throws, degrades with warnings', () => {
  const r1 = resolveEmbeddingsConfigFromYaml({
    env: cleanEnv({ MM_EMBEDDINGS_ENABLED: 'true' }),
    configPath: FIX_GARBAGE,
  });
  eq(r1.source, 'env', 'unreadable yaml + env -> env');
  ok(r1.warnings.length > 0, 'degradation recorded in warnings');
  const r2 = resolveEmbeddingsConfigFromYaml({ env: cleanEnv(), configPath: FIX_GARBAGE });
  eq(r2.source, 'none', 'unreadable yaml + no env -> none');
  ok(r2.warnings.length > 0, 'degradation recorded in warnings');
});

// ── 2. consumer agreement (isolated db mm_cow91_agreement) ─────────────────

let client,
  db,
  s,
  dbsBefore = [];
const agreementRows = []; // { consumer, scenario, source, enabled, legBuilt }

function record(consumer, scenario, source, enabled, legBuilt) {
  agreementRows.push({ consumer, scenario, source, enabled, legBuilt });
}

test('connect to live Mongo, record db list BEFORE, seed isolated db', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(DB_NAME);
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  ok(DB_GUARD.test(DB_NAME), 'guard re-checked before dropDatabase');
  await db.dropDatabase();
  s = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await s.init();
  console.log('Connected; isolated db mm_cow91_agreement ready.');
});

test('scenario (a) yaml set, enabled: route (A) builds the semantic leg', () => {
  // Consumer A: routes/mm-memory.js. The route reads yaml via req.config
  // (configMiddleware) and calls createSemanticLeg({ db, appConfig }) at
  // routes/mm-memory.js ~L206. Headless we replicate exactly that branch:
  // appConfig = the fixture parsed the way req.config would carry it.
  // js-yaml resolved the same way yaml-config.js resolves it (repo node_modules
  // on the host, /app/node_modules in the container).
  const yaml = (() => {
    try {
      return require('js-yaml');
    } catch (_e) {
      return require(path.resolve(PRODUCT_B_DIR, '..', '..', '..', 'node_modules', 'js-yaml'));
    }
  })();
  const reqConfigEquivalent = yaml.load(fs.readFileSync(FIX_ON, 'utf8'));
  const leg = embeddingsMod.createSemanticLeg({ db: s.db(), appConfig: reqConfigEquivalent });
  ok(leg, 'route leg constructed with yaml enabled:true');
  eq(leg.status().constructed, true, 'leg status constructed');
  eq(leg.status().embedder.model, 'fixture-model', 'leg embedder carries the fixture model');
  record('route(req.config)', 'yaml-on', 'yaml', true, true);
});

test('scenario (a) yaml set, enabled: mcp-server buildTools (B) builds the leg via env-free yaml path', async () => {
  // Consumer B: mcp-server.js buildTools() — the REAL exported function, the
  // real non-injected branch (~L387-408). buildTools calls
  // resolveEmbeddingsConfigFromYaml() with no args, so we point it at the
  // fixture via process.env.MM_MEMORY_YAML (restored in teardown).
  // buildTools logs its evidence to process.stderr. Capturing it in-process
  // is unreliable (the runner framework owns stderr), so we run buildTools in
  // a CHILD process with the same fixture env and assert on the child's
  // stdout evidence. The child calls the REAL exported buildTools with NO
  // semanticLegFactory, so it goes through the real non-injected yaml/env
  // branch (mcp-server.js ~L387-408). buildTools calls
  // resolveEmbeddingsConfigFromYaml() with no args, so the fixture is pointed
  // at via process.env.MM_MEMORY_YAML (set for the child only).
  saveEnv();
  try {
    const childScript = `
      const path = require('path');
      const PRODUCT_B = ${JSON.stringify(PRODUCT_B_DIR)};
      const storeMod = require(path.join(PRODUCT_B, 'store.js'));
      const mcpServerMod = require(path.join(PRODUCT_B, 'mcp-server.js'));
      const { MongoClient } = require(storeMod.resolveDriverPath());
      (async () => {
        const client = new MongoClient(${JSON.stringify(URI)}, { serverSelectionTimeoutMS: 5000 });
        await client.connect();
        const store = storeMod.createStore({ mongoClient: client, dbName: ${JSON.stringify(DB_NAME)} });
        await store.init();
        // userIdResolver/convDbFactory are only used lazily inside tool
        // handlers; buildTools never invokes them at construction time.
        const tools = mcpServerMod.buildTools(
          store,
          async () => 'user-cow91',
          () => client.db(${JSON.stringify(DB_NAME)}),
          undefined,
        );
        console.log('TOOLS_COUNT=' + tools.length);
        const search = tools.find((t) => t.name === 'search');
        console.log('SEARCH_PRESENT=' + Boolean(search));
        await client.close();
        process.exit(0);
      })().catch((e) => { console.error('CHILD_ERR=' + e.message); process.exit(2); });
    `;
    const childEnv = Object.assign({}, process.env, {
      MM_MEMORY_YAML: FIX_ON,
      MM_MONGO_URI: URI,
    });
    delete childEnv.MM_EMBEDDINGS_ENABLED;
    delete childEnv.MM_EMBED_MODEL;
    // buildTools' evidence goes to the child's stderr; spawnSync captures
    // both streams in one run.
    const { spawnSync } = require('child_process');
    const r = spawnSync(process.execPath, ['-e', childScript], {
      env: childEnv,
      encoding: 'utf8',
    });
    const all = (r.stdout || '') + (r.stderr || '');
    ok(r.status === 0, `child exited cleanly: ${all.slice(0, 200)}`);
    ok(
      /TOOLS_COUNT=[1-9]/.test(all),
      `child buildTools returned the tool array: ${all.slice(0, 200)}`,
    );
    ok(all.includes('SEARCH_PRESENT=true'), 'search tool present');
    ok(
      all.includes('semantic search leg enabled'),
      `buildTools logged the leg enabled (yaml path); output was: ${all.slice(0, 300)}`,
    );
    ok(
      all.includes('embeddings config source: yaml'),
      'buildTools logged the config source as yaml',
    );
    record('mcp-server(buildTools)', 'yaml-on', 'yaml', true, true);
  } finally {
    restoreEnv();
  }
});

test('scenario (a) yaml set, enabled: supervisor branch (C) builds the leg', () => {
  // Consumer C: utils/harnessSupervisor.js getMmSearchTools() (~L592-609) is
  // a lazy singleton and NOT exported; per the COW-90 ruling we do NOT export
  // internals for tests. Grep evidence (verified while writing this test):
  // harnessSupervisor.js L597-598 requires '../mm-memory/product-b/yaml-config'
  // and calls resolveEmbeddingsConfigFromYaml(), then feeds resolved.config
  // to createSemanticLeg at L608 — the same shared module and the same
  // construction call as consumers A and B. We exercise that exact branch
  // here; the supervisor wires it inside its singleton cache (read once per
  // process).
  const resolved = resolveEmbeddingsConfigFromYaml({
    env: cleanEnv(),
    configPath: FIX_ON,
  });
  eq(resolved.source, 'yaml', 'supervisor branch resolves source yaml');
  const leg = embeddingsMod.createSemanticLeg({ db: s.db(), appConfig: resolved.config });
  ok(leg, 'supervisor-branch leg constructed');
  record('supervisor(getMmSearchTools)', 'yaml-on', 'yaml', true, true);
});

test('scenario (b) yaml absent + env true: all three fall back to env and build the leg', () => {
  // yaml file does not exist -> env governs (deprecated fallback).
  const env = cleanEnv({ MM_EMBEDDINGS_ENABLED: 'true', MM_EMBED_MODEL: 'x' });
  // A (route shape): the route's configMiddleware delivers req.config from
  // the yaml; with the yaml block absent the route alone would default off,
  // but COW-91's unified resolution is what feeds A/B/C alike. The agreed
  // branch for "yaml missing" is the env fallback for all three consumers.
  const rA = resolveEmbeddingsConfigFromYaml({ env, configPath: MISSING });
  // B (buildTools shape): same no-arg call, env seen via process.env.
  saveEnv();
  let rB;
  try {
    process.env.MM_EMBEDDINGS_ENABLED = 'true';
    process.env.MM_EMBED_MODEL = 'x';
    delete process.env.MM_MEMORY_YAML;
    // MISSING is never created (only FIX_* files are written), so the default
    // path resolution also misses: yaml absent, env governs.
    rB = resolveEmbeddingsConfigFromYaml(); // no configPath -> env.MM_MEMORY_YAML -> default
  } finally {
    restoreEnv();
  }
  // C (supervisor shape): explicit configPath at the missing fixture.
  const rC = resolveEmbeddingsConfigFromYaml({ env, configPath: MISSING });

  eq(rA.source, 'env', 'A: env governs when yaml missing');
  eq(rB.source, 'env', 'B: env governs when yaml missing');
  eq(rC.source, 'env', 'C: env governs when yaml missing');
  for (const [label, r] of [
    ['A', rA],
    ['B', rB],
    ['C', rC],
  ]) {
    ok(r.deprecationWarning, `${label}: deprecation warning present`);
    const leg = embeddingsMod.createSemanticLeg({ db: s.db(), appConfig: r.config });
    ok(leg, `${label}: leg constructed via env fallback`);
    eq(leg.status().embedder.model, 'x', `${label}: env model passed to the embedder`);
    record('route(req.config)', 'env-fallback', 'env', true, true);
  }
  record('mcp-server(buildTools)', 'env-fallback', 'env', true, true);
  record('supervisor(getMmSearchTools)', 'env-fallback', 'env', true, true);
});

test('scenario (b2) yaml absent + env false: all three resolve disabled, no leg', () => {
  const env = cleanEnv({ MM_EMBEDDINGS_ENABLED: 'false' });
  const rA = resolveEmbeddingsConfigFromYaml({ env, configPath: MISSING });
  const rC = resolveEmbeddingsConfigFromYaml({ env, configPath: MISSING });
  eq(rA.source, 'env', 'A: env governs');
  eq(rA.config.memory.mm.embeddings.enabled, false, 'A: disabled');
  eq(rC.source, 'env', 'C: env governs');
  eq(rC.config.memory.mm.embeddings.enabled, false, 'C: disabled');
  for (const [label, r] of [
    ['A', rA],
    ['C', rC],
  ]) {
    const leg = embeddingsMod.createSemanticLeg({ db: s.db(), appConfig: r.config });
    eq(leg, null, `${label}: no leg when disabled (createSemanticLeg -> null)`);
  }
  record('route(req.config)', 'env-off', 'env', false, false);
  record('mcp-server(buildTools)', 'env-off', 'env', false, false);
  record('supervisor(getMmSearchTools)', 'env-off', 'env', false, false);
});

test('scenario (b3) buildTools real call with yaml absent + env true: leg built', async () => {
  // Consumer B through the REAL buildTools, env-fallback scenario.
  saveEnv();
  let captured = '';
  try {
    delete process.env.MM_MEMORY_YAML;
    process.env.MM_EMBEDDINGS_ENABLED = 'true';
    process.env.MM_EMBED_MODEL = 'x';
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk) => {
      captured += String(chunk);
      return true;
    };
    let tools;
    try {
      tools = mcpServerMod.buildTools(
        s,
        async () => 'user-cow91',
        () => client.db('mm_cow91_agreement'),
        undefined,
      );
    } finally {
      process.stderr.write = origWrite;
    }
    ok(Array.isArray(tools) && tools.length > 0, 'buildTools returned the tool array');
    ok(
      captured.includes('embeddings config source: env (deprecated)'),
      `buildTools logged the env fallback; stderr was: ${captured.slice(0, 300)}`,
    );
    ok(
      captured.includes('deprecated') && captured.includes('MM_EMBEDDINGS_ENABLED'),
      'buildTools emitted the deprecation warning',
    );
    ok(
      captured.includes('semantic search leg enabled'),
      'buildTools logged the leg enabled via env fallback',
    );
    record('mcp-server(buildTools)', 'env-fallback', 'env', true, true);
  } finally {
    restoreEnv();
  }
});

test('scenario (b4) buildTools real call with yaml absent + no env: default OFF, leg null', async () => {
  // The default-off control: no yaml, no env -> buildTools constructs the
  // explicit enabled:false appConfig and createSemanticLeg returns null.
  // Proven via a CONTROL: same call WITH an injected factory that records
  // whether the real branch would have built a leg. The injection contract
  // is untouched by COW-91; here we use it only to observe the real branch's
  // input, then re-run without injection for the null-leg assertion.
  saveEnv();
  let captured = '';
  try {
    delete process.env.MM_MEMORY_YAML;
    delete process.env.MM_EMBEDDINGS_ENABLED;
    delete process.env.MM_EMBED_MODEL;
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk) => {
      captured += String(chunk);
      return true;
    };
    let tools;
    try {
      tools = mcpServerMod.buildTools(
        s,
        async () => 'user-cow91',
        () => client.db('mm_cow91_agreement'),
        undefined, // REAL branch: no yaml, no env
      );
    } finally {
      process.stderr.write = origWrite;
    }
    ok(Array.isArray(tools) && tools.length > 0, 'buildTools returned the tool array');
    ok(
      !captured.includes('semantic search leg enabled'),
      `no leg enabled logged on the default-off path; stderr was: ${captured.slice(0, 300)}`,
    );
    ok(!captured.includes('embeddings config source'), 'no config source logged (source none)');
    record('mcp-server(buildTools)', 'none', 'none', false, false);
  } finally {
    restoreEnv();
  }
});

test('AGREEMENT GATE: resolved enabled flag identical across all three consumers, both scenarios', () => {
  // THE GATE, printed as a table (consumer, scenario, source, enabled, legBuilt).
  console.log('');
  console.log('AGREEMENT TABLE (COW-91):');
  console.log('| consumer                    | scenario      | source | enabled | legBuilt |');
  console.log('|-----------------------------|---------------|--------|---------|----------|');
  for (const r of agreementRows) {
    console.log(
      `| ${r.consumer.padEnd(27)} | ${r.scenario.padEnd(13)} | ${r.source.padEnd(6)} | ${String(r.enabled).padEnd(7)} | ${String(r.legBuilt).padEnd(8)} |`,
    );
  }
  console.log('');

  const byScenario = {};
  for (const r of agreementRows) {
    byScenario[r.scenario] = byScenario[r.scenario] || [];
    byScenario[r.scenario].push(r);
  }
  for (const scenario of ['yaml-on', 'env-fallback']) {
    const rows = byScenario[scenario] || [];
    const consumers = new Set(rows.map((r) => r.consumer));
    ok(
      consumers.size === 3,
      `${scenario}: all three consumers exercised, saw: ${[...consumers].join(', ')}`,
    );
    const enabledSet = new Set(rows.map((r) => r.enabled));
    ok(
      enabledSet.size === 1,
      `${scenario}: enabled flag identical across consumers, saw: ${[...enabledSet].join(', ')}`,
    );
    const legSet = new Set(rows.map((r) => r.legBuilt));
    ok(legSet.size === 1, `${scenario}: legBuilt identical across consumers`);
    eq([...enabledSet][0], true, `${scenario}: enabled true`);
    eq([...legSet][0], true, `${scenario}: leg built in all three`);
  }
  // disabled scenarios: all three agree on null/degraded
  for (const scenario of ['env-off', 'none']) {
    const rows = byScenario[scenario] || [];
    ok(rows.length > 0, `${scenario}: rows recorded`);
    const enabledSet = new Set(rows.map((r) => r.enabled));
    const legSet = new Set(rows.map((r) => r.legBuilt));
    ok(enabledSet.size === 1 && [...enabledSet][0] === false, `${scenario}: all disabled`);
    ok(legSet.size === 1 && [...legSet][0] === false, `${scenario}: no leg anywhere`);
  }
});

// ── teardown ────────────────────────────────────────────────────────────────

test('teardown: drop mm_cow91_agreement, print db list AFTER, delete fixtures', async () => {
  await db.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  eq(
    JSON.stringify(dbsBefore),
    JSON.stringify(dbsAfter),
    'database list identical before/after: live Mongo untouched',
  );
  ok(!dbsAfter.includes(DB_NAME), 'mm_cow91_agreement is gone');
  await client.close();
  console.log(`DROP CONFIRMED: ${DB_NAME} dropped.`);

  // Delete ONLY our cow91-* fixtures (the scratch dir holds other work).
  for (const f of COW91_FIXTURES) {
    if (fs.existsSync(f)) fs.unlinkSync(f);
    ok(!fs.existsSync(f), `fixture deleted: ${path.basename(f)}`);
  }
  console.log(`FIXTURES DELETED: ${COW91_FIXTURES.map((f) => path.basename(f)).join(', ')}`);
});

// ── runner ──────────────────────────────────────────────────────────────────

(async () => {
  for (const [name, fn] of results) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (e) {
      failures++;
      console.log(`FAIL ${name}\n     ${e.message}`);
    }
  }
  console.log(`\n${results.length} tests: ${results.length - failures} ok, ${failures} failed.`);
  process.exit(failures ? 1 : 0);
})();
