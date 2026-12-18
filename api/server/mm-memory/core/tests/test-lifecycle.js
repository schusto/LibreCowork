#!/usr/bin/env node
'use strict';
// test-lifecycle.js — acceptance tests for core/lifecycle.js (MM card C4).
//
// Every test is derived FROM THE SPEC (docs/design/mm-epic-core.md §1 lifecycle
// rules + attestation discipline; contract v1 mm-contract-v1.md §5.5), NOT from
// the live implementation. The live code (mcp/memory/lib/person.js) is a
// behavioral reference only; nothing here imports it.
//
// Synthetic data only (contract §3.3): synthetic conversations, synthetic
// subjects, no real-world names or places.
//
// Usage: node standalone-memory/core/tests/test-lifecycle.js
// Exit: 0 = all pass, 1 = at least one failure.

const fs = require('fs');
const path = require('path');

const CORE_DIR = path.resolve(__dirname, '..');
const lc = require(path.join(CORE_DIR, 'lifecycle.js'));

// ── Contract validation ─────────────────────────────────────────────────────
// Full draft 2020-12 validation via ajv when it resolves (same probe order as
// ci/validate-contract.js); otherwise structural checks only. No install is
// attempted; the structural leg checks the card's minimum bar: required fields
// per row class, kind enum membership, the disjoint-class invariant, and the
// bi-temporal field shapes.
const REPO_ROOT = path.resolve(CORE_DIR, '..', '..');
const SCHEMA_DIR = path.join(__dirname, '..', '..', 'contract', 'v1', 'schemas');

function findAjv() {
  const candidates = [];
  if (process.env.MM_AJV_PATH) candidates.push(process.env.MM_AJV_PATH);
  try {
    candidates.push(path.dirname(require.resolve('ajv')));
  } catch (_) {
    /* intentional */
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
      /* intentional */
    }
  }
  return null;
}

const ajv = findAjv();
const ledgerSchema = JSON.parse(
  fs.readFileSync(path.join(SCHEMA_DIR, 'ledger-row.schema.json'), 'utf8'),
);
const actionSchema = JSON.parse(
  fs.readFileSync(path.join(SCHEMA_DIR, 'lifecycle-action.schema.json'), 'utf8'),
);
// Compile like ci/validate-contract.js does: strip the $schema meta-key (ajv
// rejects unknown meta-schemas without the meta-schema registered), register
// under the type name so local #/ $refs resolve, compile by key.
function compileAjv(schema, key) {
  const { _$schema, ...rest } = schema;
  ajv.addSchema(rest, key);
  return ajv.getSchema(key);
}
// KNOWN SCHEMA DEFECT (disclosed, not silently patched): ledger-row.schema.json
// puts required ["id","conv","date"] at the TOP level, which applies to BOTH
// oneOf branches — so a bookkeeping row (kind present, no conv/date) can never
// validate, even though the contract doc (§5.1b) defines bookkeeping rows with
// only id+kind. The schema is the normative artifact and C4 is core-only, so
// this test validates bookkeeping rows against the bookkeeping branch directly
// and lesson rows against the full schema. Fix belongs in a contract card
// (move the top-level required into the lessonRow branch or drop it).
const validateStructured = ajv
  ? (() => {
      const vLedger = compileAjv(ledgerSchema, 'ledger-row');
      const vAction = compileAjv(actionSchema, 'lifecycle-action');
      const { $schema: _s, $id: _id, oneOf: _o, required: _r, ...bookkeepingBranch } = ledgerSchema;
      const vBookkeeping = compileAjv(
        { ...bookkeepingBranch, $defs: ledgerSchema.$defs, $ref: '#/$defs/bookkeepingRow' },
        'ledger-row-bookkeeping',
      );
      return (schema, value) => {
        if (schema === ledgerSchema) {
          const fn = value && value.kind !== undefined ? vBookkeeping : vLedger;
          const ok = fn(value);
          return ok ? [] : (fn.errors || []).map((e) => `${e.instancePath}: ${e.message}`);
        }
        if (schema === actionSchema) {
          const ok = vAction(value);
          return ok ? [] : (vAction.errors || []).map((e) => `${e.instancePath}: ${e.message}`);
        }
        throw new Error('unknown schema passed to validateStructured');
      };
    })()
  : null;

const KIND_ENUM = [
  'supersede',
  'cooccur',
  'link',
  'link_reject',
  'fact_reject',
  'fact_forget', // MM-119
  'fact_resurrect', // MM-119
  'link_invalidate',
  'status-decision',
];
const LIFECYCLE_ENUM = ['assumption', 'confirmed', 'tombstone', 'superseded', 'forgotten']; // MM-119
const RFC3339 = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.[0-9]+)?([Zz]|[+-]\d{2}:?\d{2})$/;
const ID_RE = /^[a-f0-9]{6,32}$/;

function structuralErrors(row) {
  const errs = [];
  if (!row || typeof row !== 'object') return ['row is not an object'];
  if (!ID_RE.test(String(row.id || ''))) errs.push(`bad id: ${row.id}`);
  // Class detection per the schema's oneOf: a row is bookkeeping iff it carries
  // "kind", lesson iff it carries "lesson" (the classes are disjoint).
  const isBookkeeping = row.kind !== undefined || !('lesson' in row);
  if (!isBookkeeping) {
    for (const f of ['conv', 'date', 'entity', 'lesson'])
      if (!row[f]) errs.push(`lesson row missing "${f}"`);
    if (row.entity)
      for (const f of ['name', 'type', 'slug', 'scope'])
        if (!row.entity[f]) errs.push(`entity missing "${f}"`);
  } else {
    if (!KIND_ENUM.includes(row.kind)) errs.push(`kind "${row.kind}" not in enum`);
    if ('lesson' in row) errs.push('bookkeeping row must not carry lesson');
  }
  if (row.lifecycle !== undefined && !LIFECYCLE_ENUM.includes(row.lifecycle))
    errs.push(`bad lifecycle "${row.lifecycle}"`);
  for (const f of ['valid_from', 'invalid_at'])
    if (row[f] !== undefined && !RFC3339.test(row[f])) errs.push(`bad ${f}: ${row[f]}`);
  // Only LESSON rows carry lifecycle; bookkeeping rows (kind present) have no
  // lifecycle field, so the tombstone/invalid_at invariant applies to them only.
  if (!isBookkeeping && row.lifecycle === 'tombstone' && !row.invalid_at)
    errs.push('tombstone row without invalid_at');
  return errs;
}

function assertValidRows(rows, label) {
  for (const row of rows) {
    if (validateStructured) {
      const errs = validateStructured(ledgerSchema, row);
      if (errs.length)
        throw new Error(
          `${label}: row ${row.id} fails ajv contract validation:\n  ${errs.join('\n  ')}`,
        );
    }
    const errs = structuralErrors(row);
    if (errs.length)
      throw new Error(
        `${label}: row ${row.id} fails structural contract checks: ${errs.join('; ')}`,
      );
  }
}

function assertValidAction(action, label) {
  if (validateStructured) {
    const errs = validateStructured(actionSchema, action);
    if (errs.length)
      throw new Error(`${label}: action fails ajv contract validation:\n  ${errs.join('\n  ')}`);
  }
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
function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}
function assertEq(actual, expected, msg) {
  if (actual !== expected)
    throw new Error(
      `${msg || 'mismatch'}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
}

// ── Fixtures (synthetic) ────────────────────────────────────────────────────
const ENTITY = {
  name: 'Exampleville Transit Board',
  type: 'task-type',
  slug: 'exampleville-transit-board',
  scope: 'collaboration',
};

function assumptionRow(over = {}) {
  return Object.assign(
    {
      id: 'aabbccddeeff',
      conv: 'conv-001',
      date: '2026-12-01',
      entity: ENTITY,
      lesson: 'the exampleville transit board opens at 06:00',
      lifecycle: 'assumption',
      valid_from: '2026-12-01T09:00:00Z',
      provenance: { type: 'inferred' },
    },
    over,
  );
}
function pageFor(slug, over = {}) {
  return Object.assign(
    {
      slug,
      name: 'Exampleville Transit Board',
      scope: 'collaboration',
      status: 'active',
      facts: [
        {
          text: 'the exampleville transit board opens at 06:00',
          lifecycle: 'assumption',
          valid_from: '2026-12-01T09:00:00Z',
        },
      ],
      sources: 1,
      fact_count: 1,
    },
    over,
  );
}

// ── 1. Two-source rule: assumption -> confirmed ─────────────────────────────
test('confirm: two independent conversations promote an assumption', () => {
  const rows = [assumptionRow()];
  const out = lc.applyAction(
    { id: 'aabbccddeeff', action: 'confirm', attestation: { type: 'user' }, date: '2026-12-08' },
    { rows, seenIn: { aabbccddeeff: ['conv-001', 'conv-002'] } },
  );
  const row = out.rows.find((r) => r.id === 'aabbccddeeff');
  assertEq(row.lifecycle, 'confirmed', 'lifecycle after two-source confirm');
  assertValidRows(out.rows, 'two-source confirm');
});

test('confirm: single source does NOT promote without attestation', () => {
  const rows = [assumptionRow()];
  const out = lc.applyAction(
    { id: 'aabbccddeeff', action: 'confirm', attestation: { type: 'user' }, date: '2026-12-08' },
    { rows, seenIn: { aabbccddeeff: ['conv-001'] } },
  );
  const row = out.rows.find((r) => r.id === 'aabbccddeeff');
  assertEq(row.lifecycle, 'assumption', 'single unattested source must stay an assumption');
  assertValidRows(out.rows, 'single-source no-promote');
});

test('confirm: single source promotes WITH attestation (verbatim quote verified)', () => {
  const rows = [assumptionRow()];
  const out = lc.applyAction(
    {
      id: 'aabbccddeeff',
      action: 'confirm',
      quote: 'the transit board opens at six, every day',
      attestation: { type: 'attested' },
      date: '2026-12-08',
    },
    {
      rows,
      seenIn: { aabbccddeeff: ['conv-001'] },
      verification: { quote_verified: true, verifier: 'verbatim-match' },
    },
  );
  const row = out.rows.find((r) => r.id === 'aabbccddeeff');
  assertEq(row.lifecycle, 'confirmed', 'attested single source promotes');
  assertEq(row.attested, true, 'attested flag set');
  assertEq(row.quote, 'the transit board opens at six, every day', 'verbatim quote carried');
  assertValidRows(out.rows, 'attested promote');
});

test('confirm: unverified quote never promotes (attestation discipline)', () => {
  const rows = [assumptionRow()];
  const out = lc.applyAction(
    {
      id: 'aabbccddeeff',
      action: 'confirm',
      quote: 'the transit board opens at six, every day',
      attestation: { type: 'attested' },
      date: '2026-12-08',
    },
    {
      rows,
      seenIn: { aabbccddeeff: ['conv-001'] },
      verification: { quote_verified: false, verifier: 'none' },
    },
  );
  const row = out.rows.find((r) => r.id === 'aabbccddeeff');
  assertEq(row.lifecycle, 'assumption', 'unproven source is material to summarise, never truth');
  assertValidRows(out.rows, 'unverified no-promote');
});

test('confirm: single source promotes on recurrence (second independent conversation)', () => {
  const rows = [assumptionRow()];
  const out = lc.applyAction(
    {
      id: 'aabbccddeeff',
      action: 'confirm',
      attestation: { type: 'inferred' },
      date: '2026-12-08',
    },
    { rows, seenIn: { aabbccddeeff: ['conv-001', 'conv-007'] } },
  );
  const row = out.rows.find((r) => r.id === 'aabbccddeeff');
  assertEq(
    row.lifecycle,
    'confirmed',
    'recurrence in a second conversation promotes without attestation',
  );
  assertValidRows(out.rows, 'recurrence promote');
});

// ── 2. Two-source helper directly ───────────────────────────────────────────
test('twoSourcePromotion: counts distinct conversations only', () => {
  const r = lc.twoSourcePromotion({
    attested: false,
    quoteVerified: false,
    seenIn: ['c1', 'c1', 'c2'],
  });
  assertEq(r.promote, true, 'two distinct conversations promote');
  assertEq(r.reason, 'two-source', 'reason names the rule');
  const r2 = lc.twoSourcePromotion({ attested: false, quoteVerified: false, seenIn: ['c1', 'c1'] });
  assertEq(r2.promote, false, 'same conversation twice is one source');
  const r3 = lc.twoSourcePromotion({ attested: false, quoteVerified: false, seenIn: ['c1'] });
  assertEq(r3.promote, false, 'one source, no attestation, no promote');
  const r4 = lc.twoSourcePromotion({ attested: true, quoteVerified: true, seenIn: ['c1'] });
  assertEq(r4.promote, true, 'attestation alone promotes');
});

// ── 3. reject -> tombstone ──────────────────────────────────────────────────
test('reject: tombstones the row, stamps invalid_at, keeps reason', () => {
  const rows = [assumptionRow()];
  const out = lc.applyAction(
    {
      id: 'aabbccddeeff',
      action: 'reject',
      reason: 'wrong line, verified against the timetable',
      date: '2026-12-08',
    },
    { rows },
  );
  const row = out.rows.find((r) => r.id === 'aabbccddeeff');
  assertEq(row.lifecycle, 'tombstone', 'row tombstoned');
  assert(RFC3339.test(row.invalid_at), 'invalid_at is RFC 3339');
  assertEq(row.reason, 'wrong line, verified against the timetable', 'reason kept on the row');
  assertValidRows(out.rows, 'reject');
});

test('reject: tombstoned row never resurrects (tombstoneNeverResurrects)', () => {
  const dead = assumptionRow({
    id: 'deadbeef0001',
    lifecycle: 'tombstone',
    invalid_at: '2026-12-05T10:00:00Z',
    reason: 'refuted',
  });
  const restatement = assumptionRow({ id: 'deadbeef0002', conv: 'conv-009' });
  const out = lc.applyAction(
    { id: 'deadbeef0002', action: 'confirm', attestation: { type: 'user' }, date: '2026-12-09' },
    { rows: [dead, restatement], seenIn: { deadbeef0002: ['conv-009'] } },
  );
  const deadAfter = out.rows.find((r) => r.id === 'deadbeef0001');
  assertEq(deadAfter.lifecycle, 'tombstone', 'tombstone stays a tombstone');
  assertEq(deadAfter.invalid_at, '2026-12-05T10:00:00Z', 'invalid_at unchanged (no backfill)');
  // The re-offer gate: the algorithmic door never resurrects a refuted claim.
  const gate = lc.tombstoneNeverResurrects([dead], restatement.lesson);
  assertEq(gate.blocked, true, 're-statement of a refuted claim is blocked');
  assertEq(
    lc.tombstoneNeverResurrects([dead], 'a completely different statement').blocked,
    false,
    'unrelated statement not blocked',
  );
  // A relocation tombstone stops blocking (refile semantics).
  const moved = assumptionRow({
    id: 'deadbeef0003',
    lifecycle: 'tombstone',
    invalid_at: '2026-12-05T10:00:00Z',
    reason: 'moved to: exampleville ferry pier',
  });
  assertEq(
    lc.tombstoneNeverResurrects([moved], restatement.lesson).blocked,
    false,
    'relocation tombstone does not veto',
  );
});

test('reject: a tombstone never corroborates another fact', () => {
  const dead = assumptionRow({
    id: 'deadbeef0004',
    lifecycle: 'tombstone',
    invalid_at: '2026-12-05T10:00:00Z',
  });
  const r = lc.tombstoneNeverResurrects([dead], dead.lesson, { corroboration: true });
  assertEq(r.corroborates, false, 'tombstone is not evidence for anything');
  const live = assumptionRow({ id: 'deadbeef0005' });
  assertEq(
    lc.tombstoneNeverResurrects([live], live.lesson, { corroboration: true }).corroborates,
    true,
    'live row corroborates',
  );
});

// ── 4. correct ──────────────────────────────────────────────────────────────
test('correct: old row tombstoned + new row attested with the user own wording', () => {
  const rows = [assumptionRow()];
  const out = lc.applyAction(
    {
      id: 'aabbccddeeff',
      action: 'correct',
      new_text: 'the exampleville transit board opens at 05:45',
      quote: 'it opens at five forty-five, not six',
      attestation: { type: 'attested' },
      date: '2026-12-08',
    },
    { rows, verification: { quote_verified: true, verifier: 'verbatim-match' } },
  );
  const old = out.rows.find((r) => r.id === 'aabbccddeeff');
  assertEq(old.lifecycle, 'tombstone', 'old row tombstoned');
  assert(RFC3339.test(old.invalid_at), 'old row invalid_at stamped');
  const fresh = out.rows.filter(
    (r) => r.lesson === 'the exampleville transit board opens at 05:45',
  );
  assertEq(fresh.length, 1, 'new row carries the user own wording');
  assertEq(fresh[0].attested, true, 'new row attested');
  assert(fresh[0].id !== old.id, 'new row gets a fresh id (no collision with the tombstone)');
  assertEq(fresh[0].lifecycle, 'confirmed', 'attested correction lands confirmed');
  assertValidRows(out.rows, 'correct');
});

test('correct: without new_text the action is refused', () => {
  let threw = false;
  try {
    lc.applyAction({ id: 'aabbccddeeff', action: 'correct' }, { rows: [assumptionRow()] });
  } catch (_) {
    threw = true;
  }
  assert(threw, 'correct without new_text must throw (contract requires new_text for correct)');
});

// ── 5. supersede ────────────────────────────────────────────────────────────
test('supersede: typed edge, BOTH pages survive, loser hidden-by-default', () => {
  const rows = [assumptionRow()];
  const loser = pageFor('exampleville-transit-board');
  const winner = pageFor('exampleville-transit-hours-v2', {
    name: 'Exampleville Transit Hours v2',
  });
  const out = lc.applyAction(
    {
      id: 'exampleville-transit-board',
      action: 'supersede',
      title: 'Exampleville Transit Hours v2',
      new_text: 'opening hours consolidated onto the v2 board',
      attestation: { type: 'user' },
      date: '2026-12-08',
    },
    { rows, pages: [loser, winner] },
  );
  const edge = out.rows.find((r) => r.kind === 'supersede');
  assert(edge, 'kind:"supersede" row emitted');
  assertEq(edge.old, 'exampleville-transit-board', 'edge old = loser slug');
  assertEq(edge.new, 'exampleville-transit-hours-v2', 'edge new = winner slug');
  assertValidRows(out.rows, 'supersede edge');
  const patched = out.pagePatch || {};
  const loserPatch = (patched.pages || []).find((p) => p.slug === 'exampleville-transit-board');
  const winnerPatch = (patched.pages || []).find((p) => p.slug === 'exampleville-transit-hours-v2');
  assert(loserPatch && winnerPatch, 'both pages present in the pagePatch');
  assertEq(loserPatch.lifecycle, 'superseded', 'loser gains lifecycle superseded');
  assertEq(loserPatch.facts.length, 1, 'loser keeps every fact');
  const supBy = (loserPatch.see_also || []).find((l) => l.type === 'superseded_by');
  assert(supBy && supBy.to === 'exampleville-transit-hours-v2', 'loser carries superseded_by edge');
  const sup = (winnerPatch.see_also || []).find((l) => l.type === 'supersedes');
  assert(sup && sup.to === 'exampleville-transit-board', 'winner carries supersedes edge');
  assertEq(loserPatch.hidden_by_default, true, 'loser hidden by default in retrieval');
  assertEq(lc.supersedeKeepsBoth(loserPatch, winnerPatch), true, 'supersedeKeepsBoth helper');
});

// ── 6. refile ───────────────────────────────────────────────────────────────
test('refile: relocation row keeps history without an eternal veto', () => {
  const rows = [assumptionRow()];
  const out = lc.applyAction(
    { id: 'aabbccddeeff', action: 'refile', title: 'exampleville ferry pier', date: '2026-12-08' },
    { rows },
  );
  const old = out.rows.find((r) => r.id === 'aabbccddeeff');
  assertEq(old.lifecycle, 'tombstone', 'old row tombstoned');
  assert(
    String(old.reason || '').startsWith('moved to:'),
    'relocation marker on the tombstone reason',
  );
  const moved = out.rows.filter((r) => r.id !== 'aabbccddeeff' && r.kind === undefined);
  assertEq(moved.length, 1, 'relocation row emitted');
  assert(RFC3339.test(moved[0].valid_from), 'moved row carries a fresh valid_from');
  assertEq(moved[0].entity.subject, 'exampleville ferry pier', 'landed under the new subject');
  assertEq(moved[0].lesson, old.lesson, 'same lesson text moved');
  assert(moved[0].id !== old.id, 'fresh id (salted, no collision with the tombstone)');
  const gate = lc.tombstoneNeverResurrects([old], moved[0].lesson);
  assertEq(gate.blocked, false, 'relocation tombstone never blocks re-offer');
  // No eternal veto: the same re-offer passes the gate even without the marker.
  const plainReject = lc.applyAction(
    { id: 'aabbccddeeff', action: 'reject', date: '2026-12-08' },
    { rows: [assumptionRow()] },
  );
  const plainTomb = plainReject.rows.find((r) => r.id === 'aabbccddeeff');
  assertEq(
    lc.tombstoneNeverResurrects([plainTomb], moved[0].lesson).blocked,
    true,
    'a plain reject DOES veto (contrast)',
  );
  assertValidRows(out.rows, 'refile');
});

// ── 7. attestationCheck ─────────────────────────────────────────────────────
test('attestationCheck: attested requires a quote and a verified match', () => {
  assertEq(
    lc.attestationCheck(
      { attestation: { type: 'attested' }, quote: 'x' },
      { quote_verified: true, verifier: 'verbatim-match' },
    ).ok,
    true,
    'verified quote attests',
  );
  assertEq(
    lc.attestationCheck(
      { attestation: { type: 'attested' }, quote: 'x' },
      { quote_verified: false, verifier: 'none' },
    ).ok,
    false,
    'unverified quote does not attest',
  );
  assertEq(
    lc.attestationCheck(
      { attestation: { type: 'attested' } },
      { quote_verified: true, verifier: 'verbatim-match' },
    ).ok,
    false,
    'attested without a quote does not attest',
  );
  assertEq(
    lc.attestationCheck({ attestation: { type: 'user' } }, {}).ok,
    true,
    'user provenance needs no quote',
  );
  assertEq(
    lc.attestationCheck({ attestation: { type: 'inferred' } }, {}).ok,
    true,
    'inferred provenance passes (it is never truth anyway)',
  );
});

// ── 8. Contract validation of every output (explicit) ───────────────────────
test('contract: every emitted row validates against ledger-row schema', () => {
  const actions = [
    [
      { id: 'aabbccddeeff', action: 'confirm', attestation: { type: 'user' }, date: '2026-12-08' },
      { rows: [assumptionRow()], seenIn: { aabbccddeeff: ['c1', 'c2'] } },
    ],
    [
      { id: 'aabbccddeeff', action: 'reject', reason: 'no', date: '2026-12-08' },
      { rows: [assumptionRow()] },
    ],
    [
      {
        id: 'aabbccddeeff',
        action: 'correct',
        new_text: 'reworded statement',
        quote: 'q',
        attestation: { type: 'attested' },
        date: '2026-12-08',
      },
      {
        rows: [assumptionRow()],
        verification: { quote_verified: true, verifier: 'verbatim-match' },
      },
    ],
    [
      { id: 'aabbccddeeff', action: 'refile', title: 'other-subject', date: '2026-12-08' },
      { rows: [assumptionRow()] },
    ],
    [
      {
        id: 'exampleville-transit-board',
        action: 'supersede',
        title: 'Exampleville Transit Hours v2',
        new_text: 'x',
        date: '2026-12-08',
      },
      {
        rows: [assumptionRow()],
        pages: [pageFor('exampleville-transit-board'), pageFor('exampleville-transit-hours-v2')],
      },
    ],
  ];
  for (const [action, state] of actions) {
    assertValidAction(action, 'input action');
    const out = lc.applyAction(action, state);
    assertValidRows(out.rows, `action ${action.action}`);
    for (const p of (out.pagePatch && out.pagePatch.pages) || []) {
      for (const f of p.facts || []) {
        if (f.lifecycle !== undefined)
          assert(LIFECYCLE_ENUM.includes(f.lifecycle), `bad fact lifecycle ${f.lifecycle}`);
      }
    }
  }
});

// ── 9. Zero-LLM by construction: dependency closure ─────────────────────────
test('zero-LLM: lifecycle.js dependency closure contains no model/network module', () => {
  const BANNED =
    /(^|[/_-])(model|llm|openai|anthropic|ollama|qdrant|mongo|sqlite|http|https|fetch|net|axios|embed)([/_.-]|$)/i;
  const closure = new Set();
  const queue = [path.join(CORE_DIR, 'lifecycle.js')];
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

// ── MM-119: forget (delete a true-but-unwanted fact, no veto) ───────────────
test('forget: PHYSICALLY DELETES the row, emits a TEXT-FREE fact_forget audit row', () => {
  // MM-119 CHANGE (Erik's ruling 2026-12-17): forget is deletion, not a stamp.
  const rows = [assumptionRow()];
  const out = lc.applyAction(
    { id: 'aabbccddeeff', action: 'forget', reason: 'irrelevant', date: '2026-12-17' },
    { rows },
  );
  const row = out.rows.find((r) => r.id === 'aabbccddeeff');
  assert(row === undefined, 'the row is DELETED from the returned set');
  const audit = out.rows.find((r) => r.kind === 'fact_forget');
  assert(audit, 'a fact_forget audit row is emitted');
  assertEq(audit.fact_id, 'aabbccddeeff', 'audit row names the deleted fact');
  // TEXT-FREE: no lesson, no reason, no quote on the audit row.
  assert(audit.lesson === undefined, 'audit row carries no lesson text');
  assert(audit.reason === undefined, 'the reason NEVER travels into the audit row');
  assert(audit.quote === undefined, 'audit row carries no quote');
  assertValidRows(out.rows, 'forget');
});

test('forget: carries NO veto — tombstoneNeverResurrects does not block a re-statement', () => {
  // The defining property of forget vs reject: a forgotten fact must not veto
  // a similar future finding. The gate only knows tombstones.
  const forgotten = assumptionRow({ id: 'forg0ten0001', lifecycle: 'forgotten' });
  const gate = lc.tombstoneNeverResurrects(
    [forgotten],
    'the exampleville transit board opens at 06:00',
  );
  assertEq(gate.blocked, false, 'a forgotten row never blocks a re-statement');
  // Contrast: a tombstone DOES block.
  const tomb = assumptionRow({
    id: 'tom0stone0001',
    lifecycle: 'tombstone',
    invalid_at: '2026-12-05T10:00:00Z',
  });
  const gate2 = lc.tombstoneNeverResurrects(
    [tomb],
    'the exampleville transit board opens at 06:00',
  );
  assertEq(gate2.blocked, true, 'a tombstone still blocks (reject keeps its veto)');
});

test('forget: the row is gone from the ledger (no filter key needed)', () => {
  const rows = [assumptionRow()];
  const out = lc.applyAction({ id: 'aabbccddeeff', action: 'forget' }, { rows });
  const row = out.rows.find((r) => r.id === 'aabbccddeeff');
  assert(row === undefined, 'the row is physically gone');
});

// ── MM-119: resurrect (lift a tombstone veto, owner action) ─────────────────
test('resurrect: lifts the tombstone, restores lifecycle, emits fact_resurrect audit row', () => {
  const dead = assumptionRow({
    id: 'deadbeef0001',
    lifecycle: 'tombstone',
    invalid_at: '2026-12-05T10:00:00Z',
    reason: 'wrong line',
  });
  const out = lc.applyAction(
    { id: 'deadbeef0001', action: 'resurrect', date: '2026-12-17' },
    { rows: [dead] },
  );
  const row = out.rows.find((r) => r.id === 'deadbeef0001');
  assertEq(
    row.lifecycle,
    'assumption',
    'an unattested tombstone resurrects to assumption (re-enters review)',
  );
  assert(row.invalid_at === undefined, 'invalid_at cleared');
  assert(row.reason === undefined, 'the rejection reason is no longer a live veto');
  assert(RFC3339.test(row.valid_from), 'a fresh valid_from is stamped');
  const audit = out.rows.find((r) => r.kind === 'fact_resurrect');
  assert(audit, 'a fact_resurrect audit row is emitted');
  assertValidRows(out.rows, 'resurrect');
});

test('resurrect: an attested tombstone resurrects to confirmed', () => {
  const dead = assumptionRow({
    id: 'att0resur0001',
    lifecycle: 'tombstone',
    invalid_at: '2026-12-05T10:00:00Z',
    attested: true,
    quote: 'the user own words',
  });
  const out = lc.applyAction({ id: 'att0resur0001', action: 'resurrect' }, { rows: [dead] });
  const row = out.rows.find((r) => r.id === 'att0resur0001');
  assertEq(row.lifecycle, 'confirmed', 'an attested tombstone resurrects to confirmed');
  assertEq(row.attested, true, 'the attestation survives');
});

test('resurrect: a non-tombstoned row is refused (nothing to resurrect)', () => {
  const live = assumptionRow();
  let threw = false;
  try {
    lc.applyAction({ id: 'aabbccddeeff', action: 'resurrect' }, { rows: [live] });
  } catch (_e) {
    threw = true;
  }
  assert(threw, 'resurrect on a live row throws');
});

test('resurrect: the resurrected row is no longer blocked by its own old veto', () => {
  const dead = assumptionRow({
    id: 'deadbeef0002',
    lifecycle: 'tombstone',
    invalid_at: '2026-12-05T10:00:00Z',
  });
  const out = lc.applyAction({ id: 'deadbeef0002', action: 'resurrect' }, { rows: [dead] });
  const row = out.rows.find((r) => r.id === 'deadbeef0002');
  const gate = lc.tombstoneNeverResurrects([row], 'the exampleville transit board opens at 06:00');
  assertEq(gate.blocked, false, 'the resurrected row no longer vetoes its own statement');
});

// ── Report ──────────────────────────────────────────────────────────────────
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
