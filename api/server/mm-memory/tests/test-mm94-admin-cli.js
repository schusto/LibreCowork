#!/usr/bin/env node
'use strict';
// test-mm94-admin-cli.js — MM-94: the admin ops CLI (scripts/mm-admin.js).
//
// Standalone suite, same style as test-mm92-cost-visibility.js: assert-based,
// exit 0/1. NO mongo needed: this suite pins the two pure contracts the CLI
// is built on:
//   (a) resolveConfig — yaml wins when readable and carrying memory.mm;
//       missing file or missing memory.mm falls back to env (source 'env')
//       WITHOUT throwing, and the warning is observable (returned warnings
//       array; resolveConfig also prints it to stderr).
//   (b) computeVerdict — the shape the docker-exec proof reads:
//       { llmCalls, disabledCalls, phases, tiersLive } from a synthetic
//       runPass summary. This pins the SHAPE, not the mongo path.
//
// DATA SAFETY (binding): synthetic data only; temp yaml files in os.tmpdir,
// removed in teardown. No mongo, no writes to any database.
//
// Usage: node api/server/mm-memory/tests/test-mm94-admin-cli.js
// Exit: 0 = all pass, 1 = at least one failure.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const cli = require('../scripts/mm-admin.js');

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
      // Async test: resolve before the exit block reads results.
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

const tmpFiles = [];
function tmpYaml(content) {
  const p = path.join(os.tmpdir(), `mm94-admin-test-${Date.now()}-${tmpFiles.length}.yaml`);
  fs.writeFileSync(p, content, 'utf8');
  tmpFiles.push(p);
  return p;
}

// ── (a) resolveConfig ────────────────────────────────────────────────────────

test('resolveConfig: valid yaml with memory.mm -> source yaml, mm passed through', () => {
  const p = tmpYaml(
    [
      'version: 1.0.2',
      'memory:',
      '  mm:',
      '    enabled: true',
      '    dbName: mm_custom_test',
      '    ingest:',
      '      intervalHours: 24',
      '',
    ].join('\n'),
  );
  const cfg = cli.resolveConfig({ configPath: p });
  assert.strictEqual(cfg.source, 'yaml');
  assert.strictEqual(cfg.mm.dbName, 'mm_custom_test');
  assert.strictEqual(cfg.mm.enabled, true);
  assert.strictEqual(cfg.mm.ingest.intervalHours, 24);
  // appConfig is the whole parsed yaml, not just memory.mm
  assert.strictEqual(cfg.appConfig.version, '1.0.2');
  assert(Array.isArray(cfg.warnings) && cfg.warnings.length === 0, 'no warnings for a valid yaml');
});

test('resolveConfig: missing file -> source env, no throw, warning observable', () => {
  const missing = path.join(os.tmpdir(), 'mm94-definitely-missing-file.yaml');
  const cfg = cli.resolveConfig({ configPath: missing });
  assert.strictEqual(cfg.source, 'env');
  assert(cfg.mm && typeof cfg.mm === 'object', 'env fallback still returns an mm object');
  assert(Array.isArray(cfg.warnings) && cfg.warnings.length > 0, 'warning must be observable');
  assert(/WARNING/.test(cfg.warnings.join('\n')), 'warning text is loud');
});

test('resolveConfig: yaml without memory.mm -> source env, warning observable', () => {
  const p = tmpYaml('version: 1.0.2\nendpoints:\n  custom: []\n');
  const cfg = cli.resolveConfig({ configPath: p });
  assert.strictEqual(cfg.source, 'env');
  assert(
    Array.isArray(cfg.warnings) && cfg.warnings.some((w) => /memory\.mm/.test(w)),
    'warning names the missing memory.mm block',
  );
  // appConfig is still surfaced (the yaml parsed fine; only mm is absent)
  assert.strictEqual(cfg.appConfig.version, '1.0.2');
});

// ── (b) computeVerdict shape contract ────────────────────────────────────────

test('computeVerdict: synthetic live-tiers summary -> tiersLive true, phases listed', () => {
  const summary = {
    users: 1,
    meter: {
      llmCalls: 3,
      disabledCalls: 0,
      byPhase: {
        extraction: { calls: 2, inputTokens: 200, outputTokens: 80 },
        moment: { calls: 1, inputTokens: 100, outputTokens: 40 },
      },
    },
  };
  const v = cli.computeVerdict(summary);
  assert.deepStrictEqual(v, {
    llmCalls: 3,
    disabledCalls: 0,
    phases: ['extraction', 'moment'],
    tiersLive: true,
  });
});

test('computeVerdict: disabled calls -> tiersLive false, counts honest', () => {
  const summary = {
    meter: {
      llmCalls: 1,
      disabledCalls: 4,
      byPhase: { extraction: { calls: 1 }, distill: { calls: 0 } },
    },
  };
  const v = cli.computeVerdict(summary);
  assert.strictEqual(v.llmCalls, 1);
  assert.strictEqual(v.disabledCalls, 4);
  assert.deepStrictEqual(v.phases, ['extraction', 'distill']);
  assert.strictEqual(v.tiersLive, false);
});

test('computeVerdict: missing meter degrades to zeros, never throws', () => {
  const v = cli.computeVerdict({});
  assert.deepStrictEqual(v, { llmCalls: 0, disabledCalls: 0, phases: [], tiersLive: true });
});

// ── (c) --timeout resolution + progress logging proxy (MM-94 follow-up) ──────

test('resolveHardStopMs: --timeout 45000 wins; garbage falls back to 300000', () => {
  // The resolved hard-stop value main() installs; pure, no timers involved.
  assert.strictEqual(cli.resolveHardStopMs({ timeout: '45000' }), 45000);
  assert.strictEqual(cli.resolveHardStopMs({ timeout: 45000 }), 45000);
  assert.strictEqual(cli.resolveHardStopMs({ timeout: '1800000' }), 1800000);
  // No flag => the current default.
  assert.strictEqual(cli.resolveHardStopMs({}), 300000);
  assert.strictEqual(cli.resolveHardStopMs(), 300000);
  // Garbage degrades to the default, never throws, never a zero/negative timer.
  assert.strictEqual(cli.resolveHardStopMs({ timeout: 'abc' }), 300000);
  assert.strictEqual(cli.resolveHardStopMs({ timeout: '0' }), 300000);
  assert.strictEqual(cli.resolveHardStopMs({ timeout: '-5' }), 300000);
  assert.strictEqual(cli.resolveHardStopMs({ timeout: '1.5' }), 300000);
});

test('withProgressLogging: proxy passes the result through, counts calls, keeps layer props', async () => {
  // Fake transport-shaped layer: call() returns { verdict, cached, key }.
  const sentinel = { verdict: { verdict: 'ok', proposals: [] }, cached: false, key: 'k1' };
  let seenThis = null;
  const meter = { snapshot: () => ({}) };
  const base = {
    meter,
    zeroLLM: false,
    shapeInput: (x) => String(x),
    async call(_tier, _req) {
      seenThis = this;
      return sentinel;
    },
  };
  const { modelLayer, stats } = cli.withProgressLogging(base);
  // Transparent: other properties pass through untouched (by reference);
  // only `call` is replaced (the spread copies, the proxy overrides).
  assert.strictEqual(modelLayer.meter, meter);
  assert.strictEqual(modelLayer.zeroLLM, false);
  assert.strictEqual(modelLayer.shapeInput, base.shapeInput);
  assert.notStrictEqual(modelLayer.call, base.call);
  const result = await modelLayer.call('extraction', { input: 'hello there', userId: 'u1' });
  // Same return value, `this` bound to the original layer.
  assert.strictEqual(result, sentinel);
  assert.strictEqual(seenThis, base);
  assert.strictEqual(stats.callCount, 1);
  await modelLayer.call('moment', { input: 'x' });
  assert.strictEqual(stats.callCount, 2);
  // Degrades gracefully on a layer with no call at all.
  const degraded = cli.withProgressLogging({ zeroLLM: true });
  assert.strictEqual(degraded.modelLayer.zeroLLM, true);
  assert.strictEqual(degraded.stats.callCount, 0);
});

// ── teardown + exit ──────────────────────────────────────────────────────────

for (const f of tmpFiles) {
  try {
    fs.unlinkSync(f);
  } catch (_) {
    /* best effort */
  }
}

Promise.all(pending).then(() => {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
});
