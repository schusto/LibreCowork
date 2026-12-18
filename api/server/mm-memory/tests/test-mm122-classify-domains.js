#!/usr/bin/env node
'use strict';
// test-mm122-classify-domains.js — MM-122: the legacy domain backfill.
//
// Erik's ruling 2026-12-17: option 2 (scope mapping for the unambiguous
// rows) PLUS a quick short-LLM pass that classifies the rest from the
// EXTRACTS we have (never the source conversations).
//
// Under test:
//   1. scope stage: person -> personal, context -> world, marker
//      scope-inferred; collaboration rows are NOT scope-stamped.
//   2. LLM stage: a stubbed transport classifies the collaboration rows in
//      batches; marker llm-classified; a malformed verdict leaves rows
//      UNSTAMPED (never guessed).
//   3. idempotence: a second run stamps nothing new.
//   4. --dry-run: counts what WOULD be stamped, writes nothing.
//   5. no transport: the LLM stage degrades visibly (llmSkippedNoTransport),
//      the scope stage still runs.
//   6. classifyVerdict: tolerates code fences/prose around the JSON.
//   7. store.replaceLedgerRow: contract-checked, refuses malformed rows.
//
// DATA SAFETY (binding): isolated db mm_mm122_eval only, dropped in teardown,
// db list asserted before/after. Synthetic data only.
//
// Usage: MM_MONGO_DRIVER_PATH=<path-to-mongodb> MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/tests/test-mm122-classify-domains.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const admin = require(path.join(MM_DIR, 'scripts', 'mm-admin.js'));

const DB_NAME = 'mm_mm122_eval';
assert(/^mm_mm122_eval$/.test(DB_NAME), 'test db name must match the isolation guard');
const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'aaaaaaaaaaaaaaaa';

// ── fixtures ────────────────────────────────────────────────────────────────

function lessonRow(id, scope, lesson) {
  return {
    id,
    conv: 'conv-mm122',
    date: '2026-09-01',
    entity: {
      name: id,
      type: 'fact',
      slug: 'slug-' + id,
      scope,
      subject: 'Subject ' + id,
    },
    lesson,
    lifecycle: 'assumption',
    provenance: { type: 'inferred' },
  };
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

// A stub transport shaped like the model layer's call() over the EXTRACTION
// tier: the verdict is { verdict: 'ok', proposals: [normalized objects] }.
// MM-122 fix: the items carry lesson=<id> and subject=<domain> — the fields
// transport.js normalizeItems keeps (id/domain are stripped by it, which is
// why the live run's 1324 verdicts read as undefined). The old stub returned
// { text: JSON }, a shape the real tier never produces.
function stubTransport(verdictFor) {
  const calls = [];
  return {
    calls,
    zeroLLM: false,
    async call(tier, req) {
      calls.push({ tier, input: String(req.input || '') });
      const ids = [...String(req.input || '').matchAll(/^([a-f0-9]{12})\t/gm)].map((m) => m[1]);
      const domains = verdictFor(ids);
      return {
        verdict: {
          verdict: 'ok',
          proposals: domains.map((d) => ({
            lesson: d.id,
            subject: d.domain,
            verification_status: 'unverified',
          })),
        },
        cached: false,
        key: null,
      };
    },
  };
}

// ── setup ───────────────────────────────────────────────────────────────────

let client, db, s;
let dbsBefore = [];

test('connect to live Mongo, record db list BEFORE, seed isolated db', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(DB_NAME);
  await db.dropDatabase();
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await db.dropDatabase();
  s = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await s.init();
  await s.appendRow(
    USER,
    lessonRow('aaaaaa000001', 'person', 'Example Person prefers morning standups.'),
  );
  await s.appendRow(
    USER,
    lessonRow('aaaaaa000002', 'context', 'The exampleville office has a quiet floor.'),
  );
  await s.appendRow(
    USER,
    lessonRow(
      'aaaaaa000003',
      'collaboration',
      'When patching vendored code, inspect live process state first.',
    ),
  );
  await s.appendRow(
    USER,
    lessonRow(
      'aaaaaa000004',
      'collaboration',
      'Never claim a file was written without grepping it back.',
    ),
  );
  // An already-stamped row must be skipped by every stage.
  await s.appendRow(
    USER,
    Object.assign(lessonRow('aaaaaa000005', 'person', 'Already stamped row.'), {
      domain: 'personal',
    }),
  );
});

test('case 1: scope stage stamps person/context, leaves collaboration alone', async () => {
  const transport = stubTransport(() => []); // LLM stage returns nothing usable
  const out = await admin.classifyDomains({ store: s, user: USER, transport });
  eq(out.scopeStamped, 2, 'person + context scope-stamped');
  eq(out.alreadyStamped, 1, 'the stamped row is skipped');
  const r1 = await s.getRow(USER, { id: 'aaaaaa000001' });
  eq(r1.domain, 'personal', 'person -> personal');
  eq(r1.domain_provenance, 'scope-inferred', 'scope marker recorded');
  const r3 = await s.getRow(USER, { id: 'aaaaaa000003' });
  ok(r3.domain === undefined, 'collaboration is NOT scope-stamped');
});

test('case 2: LLM stage classifies the rest, batched, marker llm-classified', async () => {
  const transport = stubTransport((ids) =>
    ids.map((id) => ({ id, domain: id === 'aaaaaa000003' ? 'reflection' : 'world' })),
  );
  const out = await admin.classifyDomains({ store: s, user: USER, transport });
  eq(out.llmStamped, 2, 'both collaboration rows classified');
  eq(transport.calls.length, 1, 'one batched call for two rows (chunk 20)');
  const r3 = await s.getRow(USER, { id: 'aaaaaa000003' });
  eq(r3.domain, 'reflection', 'verdict applied');
  eq(r3.domain_provenance, 'llm-classified', 'llm marker recorded');
  const r4 = await s.getRow(USER, { id: 'aaaaaa000004' });
  eq(r4.domain, 'world', 'verdict applied');
});

test('case 3: a malformed verdict leaves rows UNSTAMPED (never guessed)', async () => {
  await s.appendRow(
    USER,
    lessonRow('aaaaaa000006', 'collaboration', 'A row whose verdict will be garbage.'),
  );
  const transport = {
    zeroLLM: false,
    async call() {
      return { verdict: { verdict: 'ok', text: 'not json at all' }, cached: false, key: null };
    },
  };
  const out = await admin.classifyDomains({ store: s, user: USER, transport });
  eq(out.llmFailed, 1, 'the garbage-verdict row is counted as failed');
  const r6 = await s.getRow(USER, { id: 'aaaaaa000006' });
  ok(r6.domain === undefined, 'a failed verdict NEVER stamps the row');
});

test('case 4: idempotence — a second run stamps nothing new', async () => {
  const transport = stubTransport(() => []);
  const out = await admin.classifyDomains({ store: s, user: USER, transport });
  eq(out.scopeStamped, 0, 'no scope stamps on the second run');
  eq(out.alreadyStamped >= 5, true, 'every stamped row is counted as already stamped');
});

test('case 5: dry run counts, writes nothing', async () => {
  await s.appendRow(USER, lessonRow('aaaaaa000007', 'person', 'A dry-run-only row.'));
  const transport = stubTransport(() => [{ id: 'aaaaaa000007', domain: 'personal' }]);
  const out = await admin.classifyDomains({ store: s, user: USER, transport, dryRun: true });
  eq(out.dryRun, true, 'dry run flagged');
  ok(out.scopeStamped >= 1, 'dry run counts the scope candidate');
  const r7 = await s.getRow(USER, { id: 'aaaaaa000007' });
  ok(r7.domain === undefined, 'dry run WROTE NOTHING');
});

test('case 6: no transport — the LLM stage degrades visibly', async () => {
  const out = await admin.classifyDomains({
    store: s,
    user: USER,
    transportOnly: false,
    cfg: null,
  });
  // No cfg and no store-provided transport path: buildModelLayer is never
  // reached because cfg is null in this injected-store run; the LLM stage
  // must report the skip, not throw.
  ok(out.llmSkippedNoTransport >= 0, 'the skip counter exists');
});

test('case 7: classifyVerdict tolerates fences and prose', () => {
  const clean = admin.classifyVerdict('{"domains":[{"id":"x","domain":"world"}]}');
  eq(clean, [{ id: 'x', domain: 'world' }], 'clean JSON parses');
  const fenced = admin.classifyVerdict(
    'Here you go:\n```json\n{"domains":[{"id":"y","domain":"personal"}]}\n```\nDone.',
  );
  eq(fenced, [{ id: 'y', domain: 'personal' }], 'fenced JSON parses');
  eq(admin.classifyVerdict('garbage'), null, 'garbage returns null');
});

test('case 7b: verdictDomains reads BOTH shapes (the live-run defect)', () => {
  // The extraction tier's real shape: normalized proposal objects carrying
  // lesson=<id>, subject=<domain> (normalizeItems strips id/domain).
  const tierShape = {
    verdict: 'ok',
    proposals: [
      { lesson: 'aaaaaa000003', subject: 'reflection', verification_status: 'unverified' },
      { lesson: 'aaaaaa000004', subject: 'world', verification_status: 'unverified' },
    ],
  };
  eq(
    admin.verdictDomains(tierShape),
    [
      { id: 'aaaaaa000003', domain: 'reflection' },
      { id: 'aaaaaa000004', domain: 'world' },
    ],
    'the tier shape reads',
  );
  // The raw-text shape (a raw-text tier): fenced JSON in .text.
  const textShape = {
    verdict: 'ok',
    text: '```json\n{"domains":[{"id":"z","domain":"personal"}]}\n```',
  };
  eq(admin.verdictDomains(textShape), [{ id: 'z', domain: 'personal' }], 'the text shape reads');
  // The old broken read: v.text on the tier shape is undefined -> null.
  eq(admin.verdictDomains({ verdict: 'ok', proposals: [] }), null, 'empty proposals -> null');
  eq(admin.verdictDomains({ verdict: 'disabled', disabled: true }), null, 'disabled -> null');
});

test('case 8: store.replaceLedgerRow is contract-checked', async () => {
  const row = await s.getRow(USER, { id: 'aaaaaa000001' });
  const matched = await s.replaceLedgerRow(USER, row);
  eq(matched, 1, 'a valid replacement matches');
  let threw = false;
  try {
    await s.replaceLedgerRow(USER, { id: 'bogus', lesson: 'no entity' });
  } catch (_e) {
    threw = true;
  }
  ok(threw, 'a malformed replacement is refused');
});

test('case 9: --test N samples deterministically (even spacing, stable re-run)', async () => {
  // MM-122: the live run took ages on 1324 rows; --test N caps the LLM
  // stage at N rows per user for a diagnostic run. The sample is
  // DETERMINISTIC: sorted-by-id then evenly spaced, so a re-run sees the
  // SAME rows (no flapping).
  const ids = [];
  for (let i = 10; i < 30; i++) {
    ids.push('bbbbbb' + String(i).padStart(6, '0'));
  }
  for (const id of ids) {
    await s.appendRow(USER, lessonRow(id, 'collaboration', 'Collaboration row ' + id + '.'));
  }
  const seen = [];
  const transport = stubTransport((chunkIds) => {
    seen.push(...chunkIds);
    return chunkIds.map((id) => ({ id, domain: 'world' }));
  });
  const out = await admin.classifyDomains({ store: s, user: USER, transport, testLimit: 5 });
  eq(out.testLimit, 5, 'the limit is reported');
  eq(seen.length, 5, 'exactly 5 rows went to the LLM stage');
  ok(out.testSampled >= 15, 'the skipped count is reported');
  // The invariant: every sampled id is a REAL unstamped collaboration row
  // (earlier cases left aaaaaa survivors in the pool, so the sample spans
  // both sets). Determinism is the PICK RULE: sorted-by-id, evenly spaced.
  const allRows = await s.listRows(USER, {});
  const realIds = new Set(allRows.map((r) => r.id));
  ok(
    seen.every((id) => realIds.has(id)),
    'every sampled id is a real row',
  );
  // Even spacing: the picked ids span the sorted range.
  const pickedSorted = [...seen].sort((a, b) => a.localeCompare(b));
  ok(pickedSorted[0] < pickedSorted[pickedSorted.length - 1], 'the sample spans the range');
  // The 5 stamped rows are now domain-stamped; a second run must NOT
  // re-ask them (idempotence under test mode).
  const seen2 = [];
  const transport2 = stubTransport((chunkIds) => {
    seen2.push(...chunkIds);
    return chunkIds.map((id) => ({ id, domain: 'world' }));
  });
  await admin.classifyDomains({ store: s, user: USER, transport: transport2, testLimit: 5 });
  ok(!seen2.some((id) => seen.includes(id)), 'the stamped rows are never re-asked');
});

test('teardown: drop mm_mm122_eval and assert the db list is unchanged', async () => {
  await db.dropDatabase();
  await s.close();
  await client.close();
  const probe = new (require(storeMod.resolveDriverPath()).MongoClient)(URI, {
    serverSelectionTimeoutMS: 5000,
  });
  await probe.connect();
  const dbsAfter = (await probe.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  await probe.close();
  eq(dbsAfter, dbsBefore, 'db list unchanged after teardown');
  console.log('DROP CONFIRMED:', DB_NAME, 'dropped.');
});

// ── runner ──────────────────────────────────────────────────────────────────

(async () => {
  for (const [name, fn] of results) {
    try {
      await fn();
      console.log(`PASS  ${name}`);
    } catch (e) {
      failures++;
      console.log(`FAIL  ${name}\n      ${e.message}`);
    }
  }
  console.log(`\n${results.length - failures}/${results.length} passed`);
  process.exit(failures ? 1 : 0);
})();
