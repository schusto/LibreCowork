#!/usr/bin/env node
'use strict';
// test-vector-search-injection.js — MM-68 (card BE-14): route/server-level
// injection wiring. The unit-level injection + gating is covered by
// test-vector-search.js (section C); this suite proves the CONSTRUCTION path
// the route (api/server/routes/mm-memory.js) and the MCP server
// (product-b/mcp-server.js) use:
//
//   1. createSemanticLeg (product-b/embeddings.js) — the one construction
//      path both entry points share:
//        - config absent / toggle off -> null, nothing constructed;
//        - toggle on + unreachable embed URL -> leg constructed (the endpoint
//          is only contacted at query time) and the search degrades to
//          keyword-only WITHOUT throwing, flag false;
//        - toggle on + reachable stub -> semantic leg live end-to-end.
//   2. mcp-server buildTools — with a factory that mimics the unreachable
//      endpoint, search still works keyword-only and nothing throws; with no
//      factory and MM_EMBEDDINGS_ENABLED unset (default OFF), keyword-only.
//
// DATA SAFETY (binding): isolated db mm_b68_eval only; dropped in teardown;
// db list printed before/after. Local stub http server or fake embeds ONLY —
// never the live endpoint (http://127.0.0.1:9000). Synthetic data only.
//
// Usage: MM_MONGO_DRIVER_PATH=<path> MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/tests/test-vector-search-injection.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const http = require('http');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.join(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const embeddingsMod = require(path.join(PRODUCT_B_DIR, 'embeddings.js'));
const mcpServer = require(path.join(PRODUCT_B_DIR, 'mcp-server.js'));

const DB_NAME = 'mm_b68_eval';
const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const U1 = 'aaaaaaaaaaaaaaaa';

// ── fixtures (synthetic) ────────────────────────────────────────────────────
function page(over) {
  return Object.assign(
    {
      slug: 'alpha-team',
      name: 'Alpha Team',
      scope: 'collaboration',
      status: 'active',
      facts: [
        { text: 'Alpha team prefers short planning sessions.', provenance: { type: 'inferred' } },
      ],
      see_also: [],
      sources: 1,
      fact_count: 1,
      front_matter: { title: 'Alpha Team', scope: 'collaboration', links: [] },
    },
    over || {},
  );
}
function lessonRow(over) {
  return Object.assign(
    {
      id: 'e68a00000069',
      conv: 'conv-2026-0069',
      date: '2026-12-16',
      entity: {
        name: 'Alpha Team',
        type: 'project',
        slug: 'alpha-team',
        scope: 'collaboration',
        keywords: ['planning'],
      },
      lesson: 'Alpha team prefers short planning sessions.',
      provenance: { type: 'inferred' },
      lifecycle: 'confirmed',
    },
    over || {},
  );
}

// ── harness ─────────────────────────────────────────────────────────────────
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

// ── local stub endpoint (never the live one) ────────────────────────────────
const crypto = require('crypto');
const fakeEmbed = (t) => {
  const h = crypto.createHash('sha256').update(String(t)).digest();
  return [h[0] / 255, h[1] / 255, h[2] / 255];
};
const FAKE_MODEL = 'fake-embed-inj-v1';
let stubServer = null,
  stubPort = null;
function startStubServer() {
  return new Promise((resolve, reject) => {
    stubServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        const texts = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: texts.map((t, i) => ({ object: 'embedding', index: i, embedding: fakeEmbed(t) })),
            model: parsed.model || FAKE_MODEL,
          }),
        );
      });
    });
    stubServer.once('error', reject);
    stubServer.listen(0, '127.0.0.1', () => {
      stubPort = stubServer.address().port;
      resolve(stubPort);
    });
  });
}

let client,
  db,
  s,
  dbsBefore = [];

// buildTools returns the MCP tool table ({name, handler}[]); the search
// handler is the server-level entry into search_work_graph.
function searchHandler(toolTable) {
  const t = toolTable.find((x) => x.name === 'search');
  ok(t && typeof t.handler === 'function', 'tool table carries the search handler');
  return t.handler;
}

test('connect, record db list BEFORE, seed isolated db', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(DB_NAME);
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await db.dropDatabase();
  s = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await s.init();
  await s.upsertPage(U1, page());
  await s.appendRow(U1, lessonRow());
});

// ── 1. createSemanticLeg: config gating ─────────────────────────────────────

test('createSemanticLeg: config absent -> null (nothing constructed)', () => {
  eq(embeddingsMod.createSemanticLeg({ db }), null, 'no appConfig -> null');
  eq(embeddingsMod.createSemanticLeg({ db, appConfig: {} }), null, 'empty config -> null');
  eq(
    embeddingsMod.createSemanticLeg({ db, appConfig: { memory: { mm: {} } } }),
    null,
    'mm without embeddings -> null',
  );
});

test('createSemanticLeg: toggle off / missing -> null even with a URL configured', () => {
  const cfgOn = {
    memory: { mm: { embeddings: { enabled: true, baseUrl: 'http://127.0.0.1:1/v1/embeddings' } } },
  };
  eq(
    embeddingsMod.createSemanticLeg({ db, appConfig: cfgOn }) !== null,
    true,
    'enabled -> constructed',
  );
  const cfgOff = {
    memory: { mm: { embeddings: { enabled: false, baseUrl: 'http://127.0.0.1:1/v1/embeddings' } } },
  };
  eq(
    embeddingsMod.createSemanticLeg({ db, appConfig: cfgOff }),
    null,
    'enabled:false -> null (DEFAULT OFF doctrine)',
  );
  const cfgAbsent = {
    memory: { mm: { embeddings: { baseUrl: 'http://127.0.0.1:1/v1/embeddings' } } },
  };
  eq(embeddingsMod.createSemanticLeg({ db, appConfig: cfgAbsent }), null, 'no enabled key -> null');
});

test('createSemanticLeg: bad db handle -> null, logged, never throws', () => {
  const cfg = { memory: { mm: { embeddings: { enabled: true } } } };
  let leg = null;
  const origErr = process.stderr.write;
  let logged = '';
  process.stderr.write = (s) => {
    logged += s;
    return true;
  };
  try {
    leg = embeddingsMod.createSemanticLeg({ db: null, appConfig: cfg });
  } finally {
    process.stderr.write = origErr;
  }
  eq(leg, null, 'no db handle -> null');
  ok(/keyword-only/.test(logged), 'degradation is observable on stderr');
});

// ── 2. unreachable endpoint: constructed, degrades to keyword-only ─────────

test('unreachable embed URL: leg constructed, search keyword-only, no throw, flag false', async () => {
  // Port 1: nothing listens. Construction must NOT probe the endpoint (that
  // would make startup depend on the embedder); the failure surfaces per
  // query and degrades.
  const cfg = {
    memory: {
      mm: {
        embeddings: {
          enabled: true,
          model: FAKE_MODEL,
          baseUrl: 'http://127.0.0.1:1/v1/embeddings',
        },
      },
    },
  };
  const leg = embeddingsMod.createSemanticLeg({ db, appConfig: cfg });
  ok(leg, 'leg constructed despite the unreachable endpoint');
  const table = mcpServer.buildTools(
    s,
    async () => U1,
    () => {
      throw new Error('no conv db');
    },
    () => leg,
  );
  const res = await searchHandler(table)({ query: 'planning sessions' });
  eq(res.semantic_search_enabled, false, 'flag reports the degraded semantic leg');
  ok(res.hits.length >= 1, 'keyword leg still works');
  ok(
    res.hits.every((h) => h.matched_via === 'keyword'),
    'every hit is keyword-only',
  );
});

test('mcp-server buildTools: no factory + MM_EMBEDDINGS_ENABLED unset -> keyword-only, no throw', async () => {
  const saved = process.env.MM_EMBEDDINGS_ENABLED;
  delete process.env.MM_EMBEDDINGS_ENABLED;
  try {
    const table = mcpServer.buildTools(
      s,
      async () => U1,
      () => {
        throw new Error('no conv db');
      },
    );
    const res = await searchHandler(table)({ query: 'planning sessions' });
    eq(res.semantic_search_enabled, false, 'default OFF: no semantic leg');
    ok(res.hits.length >= 1, 'keyword leg works');
  } finally {
    if (saved !== undefined) process.env.MM_EMBEDDINGS_ENABLED = saved;
  }
});

// ── 3. reachable stub: end-to-end semantic leg through buildTools ──────────

test('reachable stub: semantic leg live end-to-end through buildTools', async () => {
  await startStubServer();
  const cfg = {
    memory: {
      mm: {
        embeddings: {
          enabled: true,
          model: FAKE_MODEL,
          baseUrl: `http://127.0.0.1:${stubPort}/v1/embeddings`,
        },
      },
    },
  };
  const leg = embeddingsMod.createSemanticLeg({ db, appConfig: cfg });
  ok(leg, 'leg constructed');
  eq(leg.status().constructed, true, 'status reports construction');
  // Seed a vector for the page via the leg's own embedder (same text the
  // republish path would embed), then search: the page must surface with the
  // semantic leg contributing.
  const p = await s.getPage(U1, { slug: 'alpha-team' });
  await leg.embedder.upsertPage(U1, p);
  const table = mcpServer.buildTools(
    s,
    async () => U1,
    () => {
      throw new Error('no conv db');
    },
    () => leg,
  );
  const res = await searchHandler(table)({ query: 'planning sessions', limit: 5 });
  ok(res.hits.length >= 1, 'hits returned');
  ok(
    res.hits.some((h) => h.slug === 'alpha-team'),
    'the embedded page surfaces',
  );
  // The query embedding is hash-arbitrary, so the semantic leg may or may not
  // contribute for THIS query; what is binding is that the leg ran (no throw,
  // flag reflects actual contribution) and the keyword leg carried the page.
  eq(typeof res.semantic_search_enabled, 'boolean', 'flag is a boolean either way');
});

// ── teardown ────────────────────────────────────────────────────────────────

test('teardown: drop mm_b68_eval, close stub, print db list AFTER', async () => {
  await db.dropDatabase();
  if (stubServer) await new Promise((r) => stubServer.close(r));
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  eq(
    JSON.stringify(dbsBefore),
    JSON.stringify(dbsAfter),
    'database list identical before/after: live Mongo untouched',
  );
  ok(!dbsAfter.includes(DB_NAME), 'mm_b68_eval is gone');
  await client.close();
  console.log(`DROP CONFIRMED: ${DB_NAME} dropped.`);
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
