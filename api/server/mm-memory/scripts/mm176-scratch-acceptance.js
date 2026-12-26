#!/usr/bin/env node
'use strict';
/**
 * mm176-scratch-acceptance.js — operator acceptance for the convLimit knob
 * (card MM-176). Runs the REAL builder chain (routes buildIngestionStack ->
 * real ingest adapter -> real ingestion loop) against TWO throwaway databases
 * built from synthetic LibreChat-shaped fixtures ABOVE the reader cap, then
 * drops both. Nothing outside the two scratch dbs is ever opened; the guards
 * below enforce that loudly (any name resembling a live store aborts before
 * connect, and the full database list is asserted identical before/after).
 *
 *   HOST db  : mm_b176_fakehost   (conversations + messages fixtures)
 *   STATE db : mm_b176_scratch    (pointers / ledger / store collections)
 *
 * Model layer: a minimal stub whose every call returns the SAME shape a
 * config-gap disable produces (verdict.disabled + reason, see ingest-loop.js
 * D4 branch: "a CONFIG-gap disable ... pointer may advance, disabledCalls is
 * the signal"). Zero LLM, zero cost, nothing invented. Pointer advancement
 * under zero-proposal passes is precisely the production behavior that makes
 * this acceptance meaningful.
 *
 * Assertions:
 *   A1  defaulted stack (no convLimit): pointers == 300 of 350 fixtures, AND
 *       a repeat pass changes nothing (recency-window history is immutable -
 *       the defect itself, pinned).
 *   A2  stack built through the SAME builder with memory.mm.ingest.convLimit
 *       = 400: every fixture conversation gets a pointer (raised window
 *       covers the universe).
 *
 * Usage: node api/server/mm-memory/scripts/mm176-scratch-acceptance.js
 * Exit: 0 = acceptance passed, 1 = failed (scratch dbs still dropped).
 */

const path = require('path');
const assert = require('assert');
const Module = require('module');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const FAKE_HOST_DB = 'mm_b176_fakehost';
const SCRATCH_STATE_DB = 'mm_b176_scratch';
const N_CONVOS = 350; // deliberately > the 300 reader cap
const USER_A = 'b176-user-defaulted';
const USER_B = 'b176-user-raised';

for (const n of [FAKE_HOST_DB, SCRATCH_STATE_DB]) {
  assert(!/librechat/i.test(n), `guard: scratch name must never resemble LibreChat: ${n}`);
  assert(/^mm_b176_/.test(n), `guard: scratch name must match /^mm_b176_/ : ${n}`);
}

// ── route-module load: express + middleware stubs ───────────────────────────
// Same pattern as tests/test-mm89-tier-wiring.js. No HTTP layer is needed:
// we only call the exported buildIngestionStack.
const MM_DIR = path.resolve(__dirname, '..');
const stubbedIds = new Map();
function stubModule(id, exportsObj) {
  stubbedIds.set(id, true);
  const m = new Module();
  m.id = m.filename = id;
  m.loaded = true;
  m.exports = exportsObj;
  require.cache[id] = m;
}
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (stubbedIds.has(request)) return request;
  return origResolve.call(this, request, ...rest);
};
function fakeExpress() {
  const router = { routes: [], get: () => {}, post: () => {} };
  const app = { use: () => app };
  app.Router = () => router;
  return app;
}
stubModule('express', fakeExpress());
stubModule(path.join(MM_DIR, '..', 'middleware.js'), {
  requireJwtAuth: (q, s, n) => n(),
  configMiddleware: (q, s, n) => n(),
});
stubModule('~/server/middleware', {
  requireJwtAuth: (q, s, n) => n(),
  configMiddleware: (q, s, n) => n(),
});
stubModule('~/server/middleware/roles/capabilities', { hasCapability: async () => true });
stubModule('@librechat/data-schemas', { SystemCapabilities: { ACCESS_ADMIN: 'access:admin' } });

const ROUTE_PATH = path.resolve(MM_DIR, '..', 'routes', 'mm-memory.js');
const route = require(ROUTE_PATH);
assert.strictEqual(typeof route.buildIngestionStack, 'function', 'route exports builder');

// The shared builder resolves the host db eagerly from this env: set it to
// the FAKE host BEFORE any stack is constructed. The live LibreChat db can
// therefore not be reached by anything in this file.
process.env.MM_LIBRECHAT_DB = FAKE_HOST_DB;

const { MongoClient } = require(
  require.resolve('mongodb', {
    paths: [path.resolve(MM_DIR, '..', '..', '..'), MM_DIR],
  }),
);
const { createStore } = require(path.join(MM_DIR, 'product-b', 'store.js'));

/**
 * Honest zero-LLM posture: byte-identical verdict shape to core/model.js
 * DISABLED() incl. its exact reason string - callCombinedOnce recognizes the
 * config-gap wording ("/no model transport configured|no model id/") and
 * SKIPS the D8 retry, so the loop takes its D4 branch (reasons, finalize,
 * pointer advances). An invented reason string here gets retried, stamped
 * 'combined-call-failed', lands in errors, and blocks pointers - measured
 * 2026-12-26 during this acceptance's authoring.
 */
const disabledModelLayer = {
  async call() {
    return {
      verdict: {
        verdict: 'disabled',
        disabled: true,
        proposals: [],
        reason: 'no model transport configured (zero-LLM mode)',
      },
      usage: null,
    };
  },
};

async function seedFixtures(client) {
  const host = client.db(FAKE_HOST_DB);
  await host.collection('conversations').deleteMany({});
  await host.collection('messages').deleteMany({});
  const base = Date.UTC(2026, 0, 1);
  const convDocs = [];
  const msgDocs = [];
  for (const uid of [USER_A, USER_B]) {
    for (let i = 0; i < N_CONVOS; i++) {
      const cid = `${uid}-conv-${String(i).padStart(4, '0')}`;
      // updatedAt grows with i: descending sort puts conv-0349 first, so a
      // DEFAULTED (cap 300) run holds exactly the newest 300 per user.
      const t = new Date(base + i * 60000);
      convDocs.push({ conversationId: cid, user: uid, isArchived: null, updatedAt: t });
      msgDocs.push({
        conversationId: cid,
        isCreatedByUser: true,
        text: `Synthetic instruction ${i}: always run the parity audit before shipping migrations.`,
        createdAt: new Date(t.getTime() - 30000),
      });
      msgDocs.push({
        conversationId: cid,
        isCreatedByUser: false,
        text: `Synthetic acknowledgement ${i}.`,
        createdAt: t,
      });
    }
  }
  await host.collection('conversations').insertMany(convDocs);
  await host.collection('messages').insertMany(msgDocs);
  return { convs: convDocs.length, msgs: msgDocs.length };
}

/** Stack built through the SHARED builder, exactly like routes do. */
function makeStack(ingestCfg) {
  const store = createStore({ connectionString: URI, dbName: SCRATCH_STATE_DB });
  const mmCfg = {
    enabled: true,
    connectionString: URI,
    dbName: SCRATCH_STATE_DB,
    // enabled:false keeps the SCHEDULERS inert (they read ingest.enabled);
    // runPass itself is driven explicitly below. convLimit rides this same
    // block - the exact yaml surface operators edit.
    ingest: Object.assign({ enabled: false }, ingestCfg),
  };
  const stack = route.buildIngestionStack({ mmCfg, store, modelLayer: disabledModelLayer });
  return { stack, store };
}

async function pointerCount(client, uid) {
  return client.db(SCRATCH_STATE_DB).collection('mm_ingest_state').countDocuments({ userId: uid });
}

(async () => {
  let failed = 0;
  const client = new MongoClient(URI);
  await client.connect();
  const dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DB LIST BEFORE: ${dbsBefore.join(', ')}`);
  try {
    assert(
      !dbsBefore.includes(FAKE_HOST_DB) && !dbsBefore.includes(SCRATCH_STATE_DB),
      'precondition: scratch dbs must not pre-exist (leftover from an aborted run?)',
    );
    const seeded = await seedFixtures(client);
    console.log(
      `seeded ${seeded.convs} conversations / ${seeded.msgs} messages in ${FAKE_HOST_DB} (> cap 300)`,
    );

    // -- A1: the DEFAULT posture through the real builder ---------------------
    const a = makeStack({});
    const sumA = await a.stack.loop.runPass({ userId: USER_A });
    const pA1 = await pointerCount(client, USER_A);
    const pX1 = await pointerCount(client, USER_B);
    console.log(
      `A1 pass#1 defaulted   : pointers=${pA1} (summary conversationsProcessed=${sumA && sumA.conversationsProcessed}, completed=${sumA && sumA.conversationsCompleted})`,
    );
    const sumA2 = await a.stack.loop.runPass({ userId: USER_A });
    const pA2 = await pointerCount(client, USER_A);
    const pX2 = await pointerCount(client, USER_B);
    console.log(`A1 pass#2 defaulted   : pointers=${pA2}`);
    void sumA2;
    try {
      assert.strictEqual(pA1, 300, `expected EXACTLY the capped 300 pointers, got ${pA1}`);
      assert.strictEqual(pA2, 300, `defaulted posture drifted across runs (${pA2})`);
      assert.strictEqual(pX1, 0, `user-scoping leak: runPass(USER_A) pointed ${pX1} of USER_B`);
      assert.strictEqual(pX2, 0, `user-scoping leak across repeat: ${pX2} of USER_B`);
      console.log('A1 PASS: default caps at 300/350, FROZEN across repeats, user-scoped');
    } catch (e) {
      failed++;
      console.error(`A1 FAIL: ${e.message}`);
    }

    // -- A2: raised convLimit through the SAME builder ------------------------
    const b = makeStack({ convLimit: N_CONVOS + 50 });
    const sumB = await b.stack.loop.runPass({ userId: USER_B });
    const pB = await pointerCount(client, USER_B);
    console.log(
      `A2 pass convLimit=400 : pointers=${pB}/${N_CONVOS} (conversationsProcessed=${sumB && sumB.conversationsProcessed})`,
    );
    try {
      assert.strictEqual(pB, N_CONVOS, `expected ALL ${N_CONVOS} pointed, got ${pB}`);
      console.log('A2 PASS: raised convLimit points-through EVERY fixture conversation');
    } catch (e) {
      failed++;
      console.error(`A2 FAIL: ${e.message}`);
    }

    await client.db(FAKE_HOST_DB).dropDatabase();
    await client.db(SCRATCH_STATE_DB).dropDatabase();
    console.log(`dropped ${FAKE_HOST_DB} and ${SCRATCH_STATE_DB}`);
  } catch (e) {
    failed++;
    console.error(`RUN ERROR: ${e && e.stack ? e.stack : e}`);
    try {
      await client.db(FAKE_HOST_DB).dropDatabase();
      await client.db(SCRATCH_STATE_DB).dropDatabase();
    } catch (_) {
      /* best effort cleanup */
    }
  } finally {
    const dbsAfter = (await client.db().admin().listDatabases()).databases
      .map((d) => d.name)
      .sort();
    console.log(`DB LIST AFTER : ${dbsAfter.join(', ')}`);
    try {
      assert.deepStrictEqual(dbsAfter, dbsBefore, 'database list drifted across the run');
    } catch (e) {
      failed++;
      console.error(`GUARD FAIL: ${e.message}`);
    }
    await client.close();
  }
  console.log(failed ? 'ACCEPTANCE FAILED' : 'ACCEPTANCE PASSED');
  process.exit(failed ? 1 : 0);
})();
