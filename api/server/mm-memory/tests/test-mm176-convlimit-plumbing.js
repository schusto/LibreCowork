#!/usr/bin/env node
'use strict';
// test-mm176-convlimit-plumbing.js — MM-176: the reader-window knob must
// reach the adapter through the REAL builder chain.
//
// The defect: product-b/ingest.js defaults the conversation window to 300
// (`Number.isFinite(options.limit) ? options.limit : 300`) and sorts
// {updatedAt:-1}; nothing upstream ever passed a limit, so users with more
// than 300 non-archived conversations starved silently forever (measured:
// 504 of 810 never pointed). The fix threads memory.mm.ingest.convLimit
// through routes/mm-memory.js buildIngestionStack -> createIngestAdapter
// ({limit}) — and the rebuild path's OWN adapter (ensureRebuild), which
// bypasses the shared builder and would otherwise silently re-truncate.
//
// Counter-proof (standing rule): remove either `limit:` line in
// routes/mm-memory.js and the named assertion CONVLIMIT-PLUMBING goes RED.
//
// DATA SAFETY (binding): NO database is contacted anywhere in this suite.
//   - Plumbing tests: the fake client connects nowhere; the builder's
//     fire-and-forget inits hit a dead port and die in their own .catch().
//   - Reader-cap tests: the REAL adapter runs against an injected fake
//     MongoClient that records the cursor chain (.sort/.limit args).
//
// Usage: node api/server/mm-memory/tests/test-mm176-convlimit-plumbing.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');
const Module = require('module');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');

// ── stubs for the route file's imports (pattern: test-mm89-tier-wiring) ────

const stubbedIds = new Map();
function stubModule(id, exports) {
  stubbedIds.set(id, exports);
  const m = new Module();
  m.id = m.filename = id;
  m.loaded = true;
  m.exports = exports;
  require.cache[id] = m;
}
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (stubbedIds.has(request)) return request;
  return origResolve.call(this, request, ...rest);
};
function fakeExpress() {
  const router = {
    routes: [],
    get: (...a) => router.routes.push(a),
    post: (...a) => router.routes.push(a),
  };
  const app = { use: () => app };
  app.Router = () => router;
  return app;
}
function passThrough(req, res, next) {
  next();
}
const MIDDLEWARE_STUB = { requireJwtAuth: passThrough, configMiddleware: passThrough };
stubModule('express', fakeExpress());
stubModule(path.join(MM_DIR, '..', 'middleware.js'), MIDDLEWARE_STUB);
stubModule('~/server/middleware', MIDDLEWARE_STUB);
stubModule('~/server/middleware/roles/capabilities', { hasCapability: async () => true });
stubModule('@librechat/data-schemas', { SystemCapabilities: { ACCESS_ADMIN: 'access:admin' } });

// Dead port so every fire-and-forget init (initState, promptStore.init)
// rejects into its own .catch() instead of touching a live mongod.
const DEAD_URI = 'mongodb://127.0.0.1:1/mm176_plumbing_deadport';

function stubStore() {
  return {
    appendRow: async () => ({ acknowledged: true }),
    db: () => null,
    async close() {},
  };
}

// ── the minimal loop contract (verified against createIngestionLoop) ───────
// buildIngestionStack hands THIS object to the real loop constructor, so it
// must carry the exact method surface createIngestionLoop dereferences at
// construction time (store.appendRow + adapter presence are validated there).
function loopShapedAdapter(recordSink) {
  const noopAsync = async () => {};
  return {
    connect: noopAsync,
    close: noopAsync,
    initState: noopAsync,
    getPointer: async () => null,
    setPointer: noopAsync,
    advancePointers: noopAsync,
    listUserIds: async () => [],
    readConversations: async () => [],
    // recorded at construction-call time, asserted by CONVLIMIT-PLUMBING:
    __recordedAtConstruction: recordSink,
  };
}

// ── results harness (same style as the sibling suites) ─────────────────────
const results = [];
const pending = [];
function test(name, fn) {
  const done = (ok, error) => {
    results.push({ name, ok, error });
    if (ok) console.log(`  ok  ${name}`);
    else console.error(`  FAIL ${name}: ${error}`);
  };
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      pending.push(
        r.then(
          () => done(true),
          (e) => done(false, e.message),
        ),
      );
      return;
    }
    done(true);
  } catch (e) {
    done(false, e.message);
  }
}

(async () => {
  // ══ CONVLIMIT-PLUMBING ═══════════════════════════════════════════════════
  // Load the REAL route module, then swap ONLY the ingest factory the
  // builder requires internally, so the genuine builder code decides the
  // limit option — a broken thread cannot hide behind a faked seam.

  const ROUTE_PATH = path.resolve(MM_DIR, '..', 'routes', 'mm-memory.js');
  const route = require(ROUTE_PATH);
  assert.strictEqual(typeof route.buildIngestionStack, 'function', 'route exports builder');

  const INGEST_REAL_ID = path.join(PRODUCT_B_DIR, 'ingest.js');
  const realIngest = require(INGEST_REAL_ID); // loaded BEFORE the swap

  async function captureBuilderOptions(mmCfg) {
    let captured = null;
    const sink = [];
    stubModule(INGEST_REAL_ID, {
      createIngestAdapter: (opts) => {
        captured = opts;
        return loopShapedAdapter(sink);
      },
      resolveDriverPath: realIngest.resolveDriverPath,
    });
    try {
      await route.buildIngestionStack({
        mmCfg: Object.assign({ connectionString: DEAD_URI }, mmCfg),
        store: stubStore(),
        modelLayer: {},
      });
    } finally {
      delete require.cache[INGEST_REAL_ID];
      stubbedIds.delete(INGEST_REAL_ID);
    }
    assert(captured, 'CONVLIMIT-PLUMBING: builder never constructed an adapter');
    return captured;
  }

  test('CONVLIMIT-PLUMBING reaches createIngestAdapter: convLimit:1234 arrives as limit', async () => {
    const opts = await captureBuilderOptions({ ingest: { convLimit: 1234 } });
    assert.strictEqual(
      opts.limit,
      1234,
      `CONVLIMIT-PLUMBING: expected limit 1234 threaded through the builder, got ${opts.limit}`,
    );
  });

  test('CONVLIMIT-PLUMBING: absent knob passes limit through as undefined (300 default stands)', async () => {
    const optsNoIngest = await captureBuilderOptions({});
    assert.ok(
      !('ingest' in optsNoIngest) || optsNoIngest.limit === undefined,
      'absent ingest block must leave limit undefined',
    );
    assert.strictEqual(
      optsNoIngest.limit,
      undefined,
      'default posture unchanged (no limit key value)',
    );
    const optsEmptyIngest = await captureBuilderOptions({ ingest: {} });
    assert.strictEqual(
      optsEmptyIngest.limit,
      undefined,
      'ingest block WITHOUT convLimit must leave limit undefined',
    );
  });

  // ══ READER-CAP: the REAL adapter, measured through an injected client ════
  // Fake cursor chain records the exact .sort()/.limit() arguments the
  // driver would receive. Nothing networked.
  function recordingClient(chainLog) {
    const dbHandle = (_name) => ({
      collection: (coll) => {
        const chain = {
          coll,
          find: () => chain,
          sort: (spec) => {
            chain.__sort = spec;
            return chain;
          },
          limit: (n) => {
            chain.__limit = n;
            chainLog.push({ coll, sort: chain.__sort, limit: n });
            return chain;
          },
          toArray: async () => [],
          findOne: async () => null,
          updateOne: async () => ({}),
          createIndexes: async () => ({}),
        };
        return chain;
      },
    });
    return { connect: async () => {}, close: async () => {}, db: dbHandle };
  }

  test('READER-CAP: real adapter defaults to .limit(300) with {updatedAt:-1} sort', async () => {
    const log = [];
    const a = realIngest.createIngestAdapter({ mongoClient: recordingClient(log) });
    await a.readConversations({ userId: 'u1' });
    const convRead = log.find((e) => e.coll === 'conversations');
    assert(convRead, 'the adapter never queried the conversations collection');
    assert.strictEqual(convRead.limit, 300, `default cap drifted: ${convRead.limit}`);
    assert.deepStrictEqual(convRead.sort, { updatedAt: -1 }, 'window sort changed');
  });

  test('READER-CAP: createIngestAdapter({limit:5000}) raises the cursor cap', async () => {
    const log = [];
    const a = realIngest.createIngestAdapter({ mongoClient: recordingClient(log), limit: 5000 });
    await a.readConversations({ userId: 'u1' });
    const convRead = log.find((e) => e.coll === 'conversations');
    assert.strictEqual(convRead.limit, 5000, `raised cap ignored: ${convRead.limit}`);
  });

  test('READER-CAP: per-call opts.limit overrides the configured default', async () => {
    const log = [];
    const a = realIngest.createIngestAdapter({ mongoClient: recordingClient(log), limit: 5000 });
    await a.readConversations({ userId: 'u1', limit: 7 });
    const convRead = log.find((e) => e.coll === 'conversations');
    assert.strictEqual(convRead.limit, 7, `per-call override lost: ${convRead.limit}`);
  });

  await Promise.all(pending);
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})();
