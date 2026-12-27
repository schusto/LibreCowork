#!/usr/bin/env node
'use strict';
// test-mm178-charter-seed.js — MM-178 Route B seeder contract, NO database.
//
// Pins the honesty contract of scripts/mm178-charter-seed.js:
//   SEEDER-NEVER-ATTESTS   buildSeedRow output is lifecycle 'assumption' +
//                          attested:false for ANY survivor input, including a
//                          survivor that itself carries attested:true /
//                          lifecycle:'confirmed' (the archive survivors DO).
//                          Counter-proof: make either field depend on the
//                          input in the seeder -> this assertion goes RED.
//   PROVENANCE-HONEST      provenance.type 'user', name carries the op date.
//   DETERMINISTIC-IDS      md5('charter_seed|'+oldId) — replays dedup via
//                          appendRow's (userId,id) unique index.
//   ENTITY-CLEAN           supersedes stripped, required entity fields kept,
//                           slug-missing refuses.
//   AUDIT-SHAPE            bookkeeping row validates against contract v1
//                          (kind status-decision + fact_id + why + source).
//
// Usage: node api/server/mm-memory/tests/test-mm178-charter-seed.js
// Exit: 0 all pass, 1 any failure.

const assert = require('assert');
const crypto = require('crypto');

const seed = require('../scripts/mm178-charter-seed.js');

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`  ok  ${name}`);
  } catch (e) {
    results.push({ name, ok: false });
    console.error(`  FAIL ${name}: ${e.message}`);
  }
}

// A survivor shaped exactly like the real archive rows (attested truth-carrying
// input - the tempting contamination vector).
const SURVIVOR = {
  id: '8410faeca48f',
  lesson: '**Erik** (24 June 1967). Born in Siegen, Germany.',
  conv: 'seed:charter',
  lifecycle: 'confirmed',
  attested: true,
  attested_from: 'charter (memory-unmutable.md)',
  entity: {
    name: 'Erik',
    type: 'person',
    slug: 'erik-6a42dd',
    scope: 'identity',
    subject: 'Erik Schumann',
    keywords: ['siegen', 'passau'],
    supersedes: ['dead-slug-hash-noise'],
  },
};
const TODAY = '2026-12-27';

test('SEEDER-NEVER-ATTESTS: confirmed+attested survivor still yields assumption+false', () => {
  const r = seed.buildSeedRow(SURVIVOR, TODAY);
  assert.strictEqual(r.lifecycle, 'assumption', 'lifecycle leaked from survivor input');
  assert.strictEqual(r.attested, false, 'attestation leaked from survivor input');
  assert.ok(!('attested_from' in r), 'attested_from must not ride into seeded rows');
});

test('PROVENANCE-HONEST: user-type with dated charter-seed name, no fake quote', () => {
  const r = seed.buildSeedRow(SURVIVOR, TODAY);
  assert.deepStrictEqual(r.provenance, { type: 'user', name: 'charter seed 2026-12-26' });
  assert.ok(!('quote' in r), 'no quote field: nothing verifiable may be implied');
  assert.strictEqual(r.conv, 'seed:mm178');
  assert.strictEqual(r.date, TODAY);
});

test('DETERMINISTIC-IDS: seed/audit ids are stable md5 derivations', () => {
  const expect = crypto.createHash('md5').update('charter_seed|8410faeca48f').digest('hex');
  assert.strictEqual(seed.seedRowId(SURVIVOR.id), expect);
  assert.match(seed.auditRowId(SURVIVOR.id), /^[a-f0-9]{32}$/);
  assert.notStrictEqual(seed.seedRowId(SURVIVOR.id), seed.auditRowId(SURVIVOR.id));
});

test('ENTITY-CLEAN: lineage noise stripped, contract-required fields kept', () => {
  const e = seed.cleanEntity(SURVIVOR.entity);
  assert.ok(!('supersedes' in e), 'archive supersedes rode through');
  assert.strictEqual(e.slug, 'erik-6a42dd');
  assert.strictEqual(e.type, 'person');
  assert.strictEqual(e.name, 'Erik');
  assert.throws(
    () => seed.cleanEntity({ name: 'x', type: 'topic' }),
    /slug/,
    'missing slug must throw',
  );
});

test('AUDIT-SHAPE: bookkeeping row has kind/fact_id/why/source and links the seed', () => {
  const r = seed.buildSeedRow(SURVIVOR, TODAY);
  const a = seed.buildAuditRow(SURVIVOR, r.id, TODAY);
  assert.strictEqual(a.kind, 'status-decision');
  assert.strictEqual(a.fact_id, r.id);
  assert.strictEqual(a.source, 'charter-seed-op');
  assert.ok(a.why.includes('old-mm_ledger 8410faeca48f'), `why: ${a.why}`);
  assert.strictEqual(a.slug, 'erik-6a42dd');
});

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
