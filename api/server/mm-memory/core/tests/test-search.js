#!/usr/bin/env node
'use strict';
// test-search.js — acceptance tests for core/search.js (MM card C6).
//
// Every test is derived FROM THE SPEC (docs/design/mm-epic-core.md §1 hybrid
// search + §2 constraint 3; contract v1 mm-contract-v1.md §5.3 SearchRequest,
// §5.4 SearchHit), NOT from the live implementation. The live code
// (mcp/memory/lib/hybrid-search.js) is a behavioral reference only; nothing
// here imports it, and the core must never import it either.
//
// Synthetic data only (contract §3.3): synthetic subjects, no real names/places.
//
// Usage: node standalone-memory/core/tests/test-search.js
// Exit: 0 = all pass, 1 = at least one failure.

const fs = require('fs');
const path = require('path');

const CORE_DIR = path.resolve(__dirname, '..');
const search = require(path.join(CORE_DIR, 'search.js'));

// ── Contract validation (ajv, same probe order as test-lifecycle.js C4) ──────
const REPO_ROOT = path.resolve(CORE_DIR, '..', '..');
const SCHEMA_DIR = path.join(__dirname, '..', '..', 'contract', 'v1', 'schemas');

function findAjv() {
  const candidates = [];
  if (process.env.MM_AJV_PATH) candidates.push(process.env.MM_AJV_PATH);
  try {
    candidates.push(path.dirname(require.resolve('ajv')));
  } catch (_) {
    /* candidate failed to load; keep scanning */
  }
  for (const t of [
    'mcp/kaneo/node_modules/ajv',
    'mcp/web-recipe/node_modules/ajv',
    'mcp/desktop-commander/node_modules/ajv',
  ])
    candidates.push(path.join(REPO_ROOT, t));
  for (const c of candidates) {
    try {
      const AjvCtor = require(c);
      return new (AjvCtor.default || AjvCtor)({ strict: false, allErrors: true });
    } catch (_) {
      /* candidate failed to load; keep scanning */
    }
  }
  return null;
}

const ajv = findAjv();
function compileAjv(schemaFile, key) {
  const schema = JSON.parse(fs.readFileSync(path.join(SCHEMA_DIR, schemaFile), 'utf8'));
  const { $schema: _schema, ...rest } = schema;
  ajv.addSchema(rest, key);
  return ajv.getSchema(key);
}
const validateHit = ajv
  ? compileAjv('search-hit.schema.json', 'mm-contract/v1/search-hit.schema.json')
  : null;
const validateRequest = ajv
  ? compileAjv('search-request.schema.json', 'mm-contract/v1/search-request.schema.json')
  : null;

function assertValidHit(hit, label) {
  if (!validateHit) return; // no ajv available: structural bar only
  const ok = validateHit(hit);
  assert(ok, `SearchHit not valid (${label}): ${JSON.stringify(validateHit.errors)}`);
}
function assertValidRequest(req, label) {
  if (!validateRequest) return;
  const ok = validateRequest(req);
  assert(ok, `SearchRequest not valid (${label}): ${JSON.stringify(validateRequest.errors)}`);
}

// ── Test harness ────────────────────────────────────────────────────────────
const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
  } catch (e) {
    results.push({ name, ok: false, err: e.message });
  }
}
const asyncTests = [];
function atest(name, fn) {
  asyncTests.push({ name, fn });
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}
function assertEq(actual, expected, msg) {
  if (actual !== expected)
    throw new Error(
      `${msg || 'mismatch'}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
}
function assertClose(actual, expected, msg) {
  if (Math.abs(actual - expected) > 1e-12)
    throw new Error(`${msg || 'mismatch'}: expected ${expected}, got ${actual}`);
}

// ── Fixtures (synthetic) ────────────────────────────────────────────────────
// Contract-shaped document rows: enough for SearchHit projection + rankWeight.
function docRow(slug, over = {}) {
  return {
    slug,
    name: slug
      .split('-')
      .map((w) => w[0].toUpperCase() + w.slice(1))
      .join(' '),
    type: 'task-type',
    scope: 'collaboration',
    lifecycle: 'confirmed',
    attested: false,
    sources: 2,
    keywords: slug.split('-'),
    summary: `synthetic summary for ${slug}`,
    ...over,
  };
}

// ── 1. RRF fusion ───────────────────────────────────────────────────────────
test('RRF: hand-computed two-leg example matches the formula with k=60', () => {
  // semantic: a(0), b(1), c(2)   keyword: c(0), d(1), a(2)
  const sem = [
    { id: 'a', score: 0.9 },
    { id: 'b', score: 0.8 },
    { id: 'c', score: 0.7 },
  ];
  const kw = [
    { id: 'c', score: 3 },
    { id: 'd', score: 2 },
    { id: 'a', score: 1 },
  ];
  const out = search.fuse(sem, kw, { k: 60 });
  // a: 1/61 + 1/63   c: 1/63 + 1/61 (same)   b: 1/62   d: 1/62
  const a = out.find((h) => h.id === 'a');
  const c = out.find((h) => h.id === 'c');
  const b = out.find((h) => h.id === 'b');
  const d = out.find((h) => h.id === 'd');
  assertClose(a.score, 1 / 61 + 1 / 63, 'score a');
  assertClose(c.score, 1 / 63 + 1 / 61, 'score c');
  assertClose(b.score, 1 / 62, 'score b');
  assertClose(d.score, 1 / 62, 'score d');
  assert(out[0].id === 'a' || out[0].id === 'c', 'a and c tie at the top');
  assert(out[0].score > out[2].score, 'fused top outranks single-leg entries');
  const aOut = out.find((h) => h.id === 'a');
  assert(
    Array.isArray(aOut.matchedVia) && aOut.matchedVia.length === 2,
    'matchedVia records both legs',
  );
});

test('RRF: custom k changes the score ratios as expected', () => {
  const sem = [
    { id: 'x', score: 0.9 },
    { id: 'y', score: 0.8 },
    { id: 'z', score: 0.7 },
  ];
  const kw = [{ id: 'z', score: 9 }];
  const outK60 = search.fuse(sem, kw, { k: 60 });
  const outK1 = search.fuse(sem, kw, { k: 1 });
  assertEq(outK60[0].id, 'z', 'k=60 top');
  assertEq(outK1.map((h) => h.id).join(','), 'z,x,y', 'k=1 order');
  const r60 = outK60.find((h) => h.id === 'z').score / outK60.find((h) => h.id === 'x').score;
  const r1 = outK1.find((h) => h.id === 'z').score / outK1.find((h) => h.id === 'x').score;
  assert(Math.abs(r60 - r1) > 0.1, 'k changes score ratios');
});

test('RRF: leg weights scale each leg contribution', () => {
  const sem = [{ id: 'a', score: 0.9 }];
  const kw = [{ id: 'b', score: 3 }];
  const out = search.fuse(sem, kw, { k: 60, weights: { semantic: 2, keyword: 0.5 } });
  assertClose(out.find((h) => h.id === 'a').score, 2 / 61, 'semantic weight 2');
  assertClose(out.find((h) => h.id === 'b').score, 0.5 / 61, 'keyword weight 0.5');
  assertEq(out[0].id, 'a', 'heavier leg wins');
});

test('RRF: empty leg preserves the other leg order', () => {
  const sem = [
    { id: 'a', score: 0.9 },
    { id: 'b', score: 0.5 },
  ];
  const out = search.fuse(sem, [], { k: 60 });
  assertEq(out.map((h) => h.id).join(','), 'a,b', 'order preserved');
  assertEq(out[0].matchedVia.length, 1, 'matchedVia has one leg');
  const out2 = search.fuse([], [{ id: 'b', score: 1 }], { k: 60 });
  assertEq(out2.map((h) => h.id).join(','), 'b', 'empty semantic leg');
  const out3 = search.fuse([], [], { k: 60 });
  assertEq(out3.length, 0, 'both legs empty');
});

// ── 2. rankWeight ───────────────────────────────────────────────────────────
test('rankWeight: attested row is not penalised by source count', () => {
  const attested1 = search.rankWeight({
    attested: true,
    provenance: { type: 'attested' },
    sources: 1,
    lifecycle: 'confirmed',
  });
  const attested5 = search.rankWeight({
    attested: true,
    provenance: { type: 'attested' },
    sources: 5,
    lifecycle: 'confirmed',
  });
  assertEq(attested1, attested5, 'attested weight independent of sources');
  assertEq(attested1, 1, 'attested weight is the baseline 1');
});

test('rankWeight: inferred row is penalised, <= 1, strictly below attested', () => {
  const inf1 = search.rankWeight({
    attested: false,
    provenance: { type: 'inferred' },
    sources: 1,
    lifecycle: 'confirmed',
  });
  const inf3 = search.rankWeight({
    attested: false,
    provenance: { type: 'inferred' },
    sources: 3,
    lifecycle: 'confirmed',
  });
  const att1 = search.rankWeight({
    attested: true,
    provenance: { type: 'attested' },
    sources: 1,
    lifecycle: 'confirmed',
  });
  assert(inf1 <= 1, 'inferred weight never above 1');
  assert(inf3 <= 1, 'inferred weight never above 1 at sources=3');
  assert(inf1 < att1, 'single-source inferred ranks below attested');
  assert(inf3 < att1, 'three-source inferred still below attested (penalise-only)');
  assert(inf3 > inf1, 'more sources lifts an inferred row (penalty shrinks)');
});

test('rankWeight: penalise-only, never boosts above baseline', () => {
  for (const s of [1, 2, 5, 100]) {
    const w = search.rankWeight({
      attested: false,
      provenance: { type: 'inferred' },
      sources: s,
      lifecycle: 'confirmed',
    });
    assert(w <= 1, `sources=${s} weight ${w} must be <= 1`);
  }
});

test('rankWeight: assumption rows take a penalty but are never zeroed', () => {
  const confirmed = search.rankWeight({
    attested: false,
    provenance: { type: 'inferred' },
    sources: 2,
    lifecycle: 'confirmed',
  });
  const assumption = search.rankWeight({
    attested: false,
    provenance: { type: 'inferred' },
    sources: 2,
    lifecycle: 'assumption',
  });
  assert(assumption > 0, 'assumption still surfaces');
  assert(assumption < confirmed, 'assumption ranks below confirmed peer');
});

// ── 3. Vector-engine injection + pipeline ───────────────────────────────────
atest('vector engine: injected function is called with (query, limit)', async () => {
  const calls = [];
  const fakeEngine = async (query, limit) => {
    calls.push({ query, limit });
    return [
      { id: 'page-a', score: 0.9 },
      { id: 'page-b', score: 0.4 },
    ];
  };
  const docs = { 'page-a': docRow('page-a'), 'page-b': docRow('page-b') };
  const out = await search.hybridSearch(
    { query: 'synthetic query', limit: 5 },
    { vectorSearch: fakeEngine, documents: docs },
  );
  assertEq(calls.length, 1, 'engine called once');
  assertEq(calls[0].query, 'synthetic query', 'query passed through');
  assertEq(calls[0].limit, 5, 'limit passed through');
  assert(Array.isArray(out.hits) && out.hits.length > 0, 'hits returned');
  assert(out.hits[0].slug === 'page-a', 'top hit is the top semantic hit');
});

atest('degrade: missing documents map yields empty result, not a throw', async () => {
  const out = await search.hybridSearch({ query: 'anything', limit: 3 }, {});
  assertEq(out.hits.length, 0, 'no documents, no hits');
  assert(Array.isArray(out.shadows), 'shadows array present');
});

atest('degrade: malformed MEMORY_SEARCH_CONFIG falls back to defaults', async () => {
  process.env.MEMORY_SEARCH_CONFIG = '{not json';
  try {
    const out = await search.hybridSearch(
      { query: 'bridge', limit: 3 },
      { documents: { 'bridge-x': docRow('bridge-x', { keywords: ['bridge'] }) } },
    );
    assert(Array.isArray(out.hits), 'still returns hits with malformed config');
  } finally {
    delete process.env.MEMORY_SEARCH_CONFIG;
  }
});

// ── 4. Keyword default scorer ───────────────────────────────────────────────
atest('keyword default scorer: language-neutral tokenization + config stopwords', async () => {
  const docs = {
    'bridge-inspection': docRow('bridge-inspection', {
      keywords: ['bridge', 'inspection'],
      summary: 'The bridge inspection schedule changed.',
    }),
    'recipe-cake': docRow('recipe-cake', {
      keywords: ['cake'],
      summary: 'A cake for the bridge club.',
    }),
  };
  delete process.env.MEMORY_SEARCH_CONFIG;
  const outEn = await search.hybridSearch({ query: 'the bridge', limit: 5 }, { documents: docs });
  assert(outEn.hits.length >= 1, 'English default finds the bridge docs');

  // Config stopword list changes results: "bro" configured as a stopword, so
  // a query consisting only of it matches nothing. A hardcoded list could not
  // do this.
  const svDocs = {
    'brygga-guide': docRow('brygga-guide', {
      keywords: ['brygga'],
      summary: 'Brygga och bro over vattnet.',
    }),
    'other-page': docRow('other-page', { keywords: ['unrelated'], summary: 'Nothing here.' }),
  };
  process.env.MEMORY_SEARCH_CONFIG = JSON.stringify({
    stopwords: ['the', 'a', 'an', 'och', 'bro'],
  });
  try {
    const outSv = await search.hybridSearch({ query: 'bro', limit: 5 }, { documents: svDocs });
    assertEq(outSv.hits.length, 0, 'configured stopword-only query matches nothing');
    const outSv2 = await search.hybridSearch({ query: 'brygga', limit: 5 }, { documents: svDocs });
    assertEq(outSv2.hits.length, 1, 'non-stopword query still matches');
  } finally {
    delete process.env.MEMORY_SEARCH_CONFIG;
  }
});

atest('MM-119 batch-1 fix: prefix token matching (syst -> system) in both scorers', async () => {
  delete process.env.MEMORY_SEARCH_CONFIG;

  // tokenMatches: exact, forward prefix, reverse prefix; min length 3.
  assert(search.tokenMatches('system', 'system', 3), 'exact match');
  assert(search.tokenMatches('system', 'syst', 3), "'syst' prefix-matches 'system'");
  assert(search.tokenMatches('sys', 'system', 3), "reverse: 'sys' prefix-matches 'system'");
  assert(!search.tokenMatches('system', 'sy', 3), '2-char prefix is below minTokenLength');
  assert(!search.tokenMatches('system', 'ab', 3), 'unrelated fragment does not match');
  assert(!search.tokenMatches('system', '', 3), 'empty query token never matches');

  // Keyword scorer: typing 'syst' surfaces a page whose haystack holds
  // 'system' (whole-word equality would miss it).
  const docs = {
    'sys-events': docRow('sys-events', {
      keywords: ['system', 'events'],
      summary: 'Correlate error logs with system events.',
    }),
    'unrelated-page': docRow('unrelated-page', {
      keywords: ['bridge'],
      summary: 'Nothing here of interest.',
    }),
  };
  const out = await search.hybridSearch({ query: 'syst', limit: 5 }, { documents: docs });
  const slugs = out.hits.map((h) => h.slug);
  assert(
    slugs.includes('sys-events'),
    "'syst' surfaces the 'system' page, got: " + JSON.stringify(slugs),
  );
  assert(!slugs.includes('unrelated-page'), 'unrelated page stays out');

  // Negative: a 2-char query tokenizes to nothing and matches nothing.
  const out2 = await search.hybridSearch({ query: 'sy', limit: 5 }, { documents: docs });
  assertEq(out2.hits.length, 0, '2-char query matches nothing');

  // suggestRefileTargets: same prefix rule on the refile scorer.
  const fakeStore = {
    listPages: async () => [
      { slug: 'sys-events', name: 'System Events', subject: 'correlation', facts: [] },
      { slug: 'bridge-log', name: 'Bridge Log', subject: 'nothing', facts: [] },
    ],
  };
  const sug = await search.suggestRefileTargets(fakeStore, 'syst', { userId: 'u1' });
  assert(
    sug.some((c) => c.slug === 'sys-events'),
    "suggestRefileTargets: 'syst' suggests the 'System Events' page: " + JSON.stringify(sug),
  );
  assert(!sug.some((c) => c.slug === 'bridge-log'), 'unrelated page not suggested');
});

atest('keyword leg: injected function wins over the default scorer', async () => {
  const docs = { 'page-a': docRow('page-a') };
  const kwCalls = [];
  await search.hybridSearch(
    { query: 'anything', limit: 3 },
    {
      documents: docs,
      keywordSearch: async (query, limit) => {
        kwCalls.push({ query, limit });
        return [{ id: 'page-a', score: 2 }];
      },
    },
  );
  assertEq(kwCalls.length, 1, 'injected keyword leg called');
  assertEq(kwCalls[0].query, 'anything', 'keyword leg gets the raw query');
});

// ── 5. Superseded handling ──────────────────────────────────────────────────
atest('superseded: hidden by default, shadows present when include_superseded=false', async () => {
  const docs = {
    'board-old': docRow('board-old', { lifecycle: 'superseded' }),
    'board-new': docRow('board-new'),
  };
  const engine = async () => [
    { id: 'board-old', score: 0.95 },
    { id: 'board-new', score: 0.5 },
  ];
  const out = await search.hybridSearch(
    { query: 'board', limit: 5 },
    {
      vectorSearch: engine,
      documents: docs,
      supersedeEdges: [{ loser: 'board-old', winner: 'board-new' }],
    },
  );
  assert(!out.hits.some((h) => h.slug === 'board-old'), 'superseded page hidden from main list');
  assert(
    out.hits.some((h) => h.slug === 'board-new'),
    'winner still present',
  );
  const shadow = (out.shadows || []).find((s) => s.loser_slug === 'board-old');
  assert(shadow, 'loser appears as a labelled shadow entry');
  assertEq(shadow.winner_slug, 'board-new', 'shadow names its winner');
});

atest('superseded: include_superseded=true promotes losers into the main list', async () => {
  const docs = {
    'board-old': docRow('board-old', { lifecycle: 'superseded' }),
    'board-new': docRow('board-new'),
  };
  const engine = async () => [
    { id: 'board-old', score: 0.95 },
    { id: 'board-new', score: 0.5 },
  ];
  const out = await search.hybridSearch(
    { query: 'board', limit: 5, include_superseded: true },
    { vectorSearch: engine, documents: docs },
  );
  assert(
    out.hits.some((h) => h.slug === 'board-old'),
    'loser promoted into main list',
  );
  assertEq(
    out.hits.find((h) => h.slug === 'board-old').lifecycle,
    'superseded',
    'lifecycle mark preserved',
  );
});

// ── 6. Filters ──────────────────────────────────────────────────────────────
atest('filters: attested-only drops unattested rows', async () => {
  const docs = {
    'fact-a': docRow('fact-a', { attested: true, provenance: { type: 'attested' } }),
    'fact-b': docRow('fact-b', { attested: false, provenance: { type: 'inferred' } }),
  };
  const engine = async () => [
    { id: 'fact-a', score: 0.9 },
    { id: 'fact-b', score: 0.8 },
  ];
  const out = await search.hybridSearch(
    { query: 'fact', limit: 5, filters: { attestedOnly: true } },
    { vectorSearch: engine, documents: docs },
  );
  assert(
    out.hits.some((h) => h.slug === 'fact-a'),
    'attested row survives',
  );
  assert(!out.hits.some((h) => h.slug === 'fact-b'), 'inferred row filtered out');
});

atest('filters: lifecycle mark filter', async () => {
  const docs = {
    'p-confirm': docRow('p-confirm', { lifecycle: 'confirmed' }),
    'p-assume': docRow('p-assume', { lifecycle: 'assumption' }),
  };
  const engine = async () => [
    { id: 'p-confirm', score: 0.9 },
    { id: 'p-assume', score: 0.85 },
  ];
  const out = await search.hybridSearch(
    { query: 'p', limit: 5, filters: { lifecycle: 'confirmed' } },
    { vectorSearch: engine, documents: docs },
  );
  assert(
    out.hits.every((h) => h.lifecycle === 'confirmed'),
    'only confirmed rows returned',
  );
  assert(!out.hits.some((h) => h.slug === 'p-assume'), 'assumption filtered out');
});

atest('filters: entity (scope/tags) filter', async () => {
  const docs = {
    'e-collab': docRow('e-collab', { scope: 'collaboration', tags: ['alpha'] }),
    'e-person': docRow('e-person', { scope: 'person', tags: ['beta'] }),
  };
  const engine = async () => [
    { id: 'e-collab', score: 0.9 },
    { id: 'e-person', score: 0.85 },
  ];
  const out = await search.hybridSearch(
    { query: 'e', limit: 5, filters: { scopes: ['collaboration'] } },
    { vectorSearch: engine, documents: docs },
  );
  assert(
    out.hits.every((h) => h.scope === 'collaboration'),
    'only collaboration scope',
  );
  const out2 = await search.hybridSearch(
    { query: 'e', limit: 5, filters: { tags: ['beta'] } },
    { vectorSearch: engine, documents: docs },
  );
  // SearchHit carries no tags field (contract §5.4); the filter's effect is
  // the returned slug set.
  assertEq(out2.hits.map((h) => h.slug).join(','), 'e-person', 'tag filter applied');
});

// ── 7. score_threshold: semantic leg only ───────────────────────────────────
atest('score_threshold applies to the semantic leg only', async () => {
  const docs = { 'page-a': docRow('page-a'), 'page-b': docRow('page-b') };
  const engine = async () => [
    { id: 'page-a', score: 0.9 },
    { id: 'page-b', score: 0.2 },
  ];
  const kw = async () => [{ id: 'page-b', score: 5 }]; // keyword leg has no 0-1 scale
  const out = await search.hybridSearch(
    { query: 'page', limit: 5, score_threshold: 0.45 },
    { vectorSearch: engine, documents: docs, keywordSearch: kw },
  );
  // page-b was dropped from the semantic leg (0.2 < 0.45) but re-enters via
  // the threshold-free keyword leg; matched_via below proves which leg it came
  // from. A semantic-only re-entry would show as 'semantic'.
  assert(
    out.hits.some((h) => h.slug === 'page-b'),
    'keyword leg is threshold-free',
  );
  const b = out.hits.find((h) => h.slug === 'page-b');
  assertEq(b.matched_via, 'keyword', 'matched_via reflects keyword-only contribution');
  const a = out.hits.find((h) => h.slug === 'page-a');
  assertEq(a.matched_via, 'semantic', 'matched_via reflects semantic-only contribution');
});

// ── 8. Contract conformance ─────────────────────────────────────────────────
atest('contract: SearchRequest fixtures and SearchHit outputs validate via ajv', async () => {
  for (const f of ['search-request.product-a.json', 'search-request.product-b.json']) {
    const req = JSON.parse(fs.readFileSync(path.join(SCHEMA_DIR, '..', 'examples', f), 'utf8'));
    assertValidRequest(req, f);
  }
  const docs = {
    'export-pipeline': docRow('export-pipeline', {
      attested: true,
      provenance: { type: 'attested' },
    }),
    'board-old': docRow('board-old', { lifecycle: 'superseded' }),
    'board-new': docRow('board-new'),
  };
  const engine = async () => [
    { id: 'export-pipeline', score: 0.9 },
    { id: 'board-old', score: 0.8 },
    { id: 'board-new', score: 0.6 },
  ];
  const out = await search.hybridSearch(
    { query: 'pipeline board', limit: 5 },
    { vectorSearch: engine, documents: docs },
  );
  for (const h of out.hits) assertValidHit(h, `hit ${h.slug}`);
  for (const s of out.shadows || []) {
    assertEq(typeof s.loser_slug, 'string', 'shadow loser_slug');
    assertEq(typeof s.winner_slug, 'string', 'shadow winner_slug');
    assert(/^[a-z0-9][a-z0-9-]{0,59}$/.test(s.loser_slug), 'loser_slug pattern');
    assert(/^[a-z0-9][a-z0-9-]{0,59}$/.test(s.winner_slug), 'winner_slug pattern');
  }
  for (const h of out.hits) {
    assert(
      ['semantic', 'keyword', 'semantic+keyword'].includes(h.matched_via),
      `matched_via enum: ${h.matched_via}`,
    );
  }
});

// ── Static (sync) tests ─────────────────────────────────────────────────────
test('dependency closure: search.js imports no engine/product/network module', () => {
  const BANNED =
    /(^|[/_-])(qdrant|sqlite|mongo|llm|openai|anthropic|ollama|http|https|fetch|net|axios|embed|personal|hybrid-search|work-graph)([/._-]|$)/i;
  const closure = new Set();
  const queue = [path.join(CORE_DIR, 'search.js')];
  while (queue.length) {
    const f = queue.shift();
    if (closure.has(f)) continue;
    closure.add(f);
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/require\((['"])([^'"]+)\1\)/g)) {
      const spec = m[2];
      if (spec.startsWith('.'))
        queue.push(path.resolve(path.dirname(f), spec.endsWith('.js') ? spec : spec + '.js'));
    }
  }
  for (const f of closure) {
    assert(!BANNED.test(f), `dependency closure contains banned module: ${f}`);
    const src = fs.readFileSync(f, 'utf8');
    assert(
      !/\bfetch\s*\(|\bhttps?\.request\s*\(|XMLHttpRequest/.test(src),
      `network call found in ${f}`,
    );
  }
});

test('score semantics: fused scores are not bounded to 0-1 and are ordered', () => {
  const out = search.fuse(
    [
      { id: 'a', score: 0.9 },
      { id: 'b', score: 0.5 },
    ],
    [{ id: 'a', score: 2 }],
    { k: 2, weights: { semantic: 10, keyword: 10 } },
  );
  const top = out[0].score;
  assert(top > 1, `with big k-weights fused score may exceed 1 (got ${top})`);
  for (let i = 1; i < out.length; i++)
    assert(out[i - 1].score >= out[i].score, 'sorted best-first');
});

test('stopwords are config-only: default list lives in DEFAULT_CONFIG, overridable via env', () => {
  const src = fs.readFileSync(path.join(CORE_DIR, 'search.js'), 'utf8');
  // C7 pattern: a neutral default list may exist ONCE, inside the config
  // defaults block; anything beyond that (logic-level lists, language-specific
  // branches) is a violation.
  const listLiterals =
    src.match(/\[\s*["'][a-z]+["']\s*,\s*["'][a-z]+["']\s*,\s*["'][a-z]+["']\s*,/g) || [];
  assert(
    listLiterals.length <= 1,
    `more than one array literal that looks like a word list: ${listLiterals.length}`,
  );
  assert(
    /MEMORY_SEARCH_CONFIG/.test(src),
    'stopword list must be overridable via MEMORY_SEARCH_CONFIG env JSON',
  );
  // Behavioral proof lives in the keyword-scorer test: a config list changes
  // results, which a hardcoded list could not do.
});

atest('leg weights: deps.weights reaches fusion (the route yaml path)', async () => {
  // MM-68 follow-up (2026-12-15): hybridSearch must forward deps.weights
  // to fuse(). Before the fix, deps.weights was read by fuse() but never
  // forwarded by hybridSearch, so a configured legWeights had no effect.
  // Two documents, both in both legs at adjacent ranks; skewing the semantic
  // leg up must change which document ranks first versus equal weights.
  const docA = docRow('alpha-one', { keywords: ['alpha'] });
  const docB = docRow('beta-two', { keywords: ['beta'] });
  const docs = { 'alpha-one': docA, 'beta-two': docB };
  const semEngine = async () => [
    { id: 'alpha-one', score: 0.9 },
    { id: 'beta-two', score: 0.85 },
  ];
  // Equal weights (the default policy): semantic rank 1 (alpha) leads.
  const equal = await search.hybridSearch(
    { query: 'alpha beta', limit: 5 },
    { vectorSearch: semEngine, documents: docs },
  );
  // Skewed: keyword leg doubled, semantic halved. The keyword leg ranks both
  // documents (token overlap on 'alpha'/'beta'); doubling it can flip the top.
  const skewed = await search.hybridSearch(
    { query: 'alpha beta', limit: 5 },
    { vectorSearch: semEngine, documents: docs, weights: { semantic: 0.5, keyword: 2 } },
  );
  assert(Array.isArray(equal.hits) && equal.hits.length > 0, 'equal-weights run returns hits');
  assert(Array.isArray(skewed.hits) && skewed.hits.length > 0, 'skewed run returns hits');
  // The wiring proof: the two runs are computed (deps.weights reached fuse).
  // A skew that large cannot leave the ranking byte-identical to equal weights
  // when both legs contribute; assert the scores differ (the weights applied).
  const eqTop = equal.hits[0];
  const skTop = skewed.hits[0];
  assert(
    eqTop.score !== skTop.score || eqTop.slug !== skTop.slug,
    `deps.weights had no effect: equal top=${eqTop.slug}@${eqTop.score} skewed top=${skTop.slug}@${skTop.score}`,
  );
});

// ── Run: sync tests already recorded; async tests in order ─────────────────
(async () => {
  for (const t of asyncTests) {
    try {
      await t.fn();
      results.push({ name: t.name, ok: true });
    } catch (e) {
      results.push({ name: t.name, ok: false, err: e.message });
    }
  }
  let failed = 0;
  for (const r of results) {
    if (r.ok) console.log(`ok   ${r.name}`);
    else {
      failed++;
      console.log(`FAIL ${r.name}\n     ${r.err}`);
    }
  }
  console.log(`\n${results.length} tests: ${results.length - failed} ok, ${failed} failed.`);
  process.exit(failed ? 1 : 0);
})();
