#!/usr/bin/env node
'use strict';
// test-model.js — acceptance tests for core/model.js (MM card C5).
//
// Every test is derived FROM THE SPEC (docs/design/mm-epic-core.md §5 cost and
// model layer + §2.5 zero-LLM constraint; docs/design/mm-product-b-memory-pr.md
// §7 token-cost discipline), NOT from the live implementation. The live code
// (mcp/memory/lib/model.js) is a behavioral reference only; nothing here
// imports it and no test performs a real network call.
//
// Synthetic data only: synthetic conversation text, synthetic model ids
// ("fake-small"/"fake-large" are test doubles' names, never core config).
//
// Usage: node standalone-memory/core/tests/test-model.js
// Exit: 0 = all pass, 1 = at least one failure.

const fs = require('fs');
const path = require('path');

const CORE_DIR = path.resolve(__dirname, '..');
const MODEL_PATH = path.join(CORE_DIR, 'model.js');

// ── Tiny harness (same shape as test-lifecycle.js) ───────────────────────────
const results = [];
function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}
function eq(a, b, msg) {
  assert(a === b, `${msg || 'eq'}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}
function deepEq(a, b, msg) {
  assert(
    JSON.stringify(a) === JSON.stringify(b),
    `${msg || 'deepEq'}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`,
  );
}
async function atest(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (e) {
    results.push({ name, ok: false, err: e.message });
  }
}

// ── Module loading: a missing or broken module must FAIL tests, not crash ────
let mm = null;
let loadErr = null;
try {
  mm = require(MODEL_PATH);
} catch (e) {
  loadErr = e.message;
}
function need() {
  if (loadErr) throw new Error(`model.js not loadable: ${loadErr}`);
  for (const fn of ['createModelLayer', 'defaultShape', 'MEMORY_MODEL_TIERS']) {
    assert(
      typeof mm[fn] === 'function' || typeof mm[fn] === 'object',
      `model.js must export ${fn}`,
    );
  }
}

// ── Test doubles ─────────────────────────────────────────────────────────────
function fakeTransport() {
  const calls = [];
  return {
    calls,
    async call(req) {
      calls.push(req);
      return {
        verdict: { verdict: 'ok', proposals: [{ kind: 'lesson', text: `p${calls.length}` }] },
        usage: { input_tokens: 10, output_tokens: 5 },
      };
    },
  };
}
function countingCache() {
  const map = new Map();
  return {
    map,
    gets: 0,
    sets: 0,
    async get(k) {
      this.gets++;
      return map.has(k) ? map.get(k) : null;
    },
    async set(k, v) {
      this.sets++;
      map.set(k, v);
    },
  };
}
const SYNTH_A = 'Synthetic conversation alpha: the user corrected the agent twice about tone.';
const SYNTH_B = 'Synthetic conversation beta: a different discussion about deployments.';

(async () => {
  // ── 1. Zero-LLM is the unconfigured default ─────────────────────────────────
  await atest(
    'zero-LLM default: no transport -> disabled verdicts, no throw, zero LLM calls',
    async () => {
      need();
      const layer = mm.createModelLayer({});
      const r1 = await layer.call('extraction', { input: SYNTH_A });
      const r2 = await layer.call('pair-check', { input: SYNTH_B });
      const r3 = await layer.call('rewrite', { input: SYNTH_A });
      for (const r of [r1, r2, r3]) {
        assert(r && r.verdict && r.verdict.disabled === true, 'verdict must be marked disabled');
        assert(r.verdict.verdict === 'disabled', 'verdict.verdict must be "disabled"');
      }
      deepEq(r1.verdict.proposals, [], 'disabled extraction produces no proposals');
      const snap = layer.meter.snapshot();
      eq(snap.llmCalls, 0, 'meter counts zero LLM calls');
      eq(snap.disabledCalls, 3, 'meter counts the disabled calls');
    },
  );

  // ── 1b. MM-128: transport-level disabled verdict counts in disabledCalls ────
  await atest(
    'MM-128: transport-level disabled verdict counted in disabledCalls, not llmCalls',
    async () => {
      need();
      const disabledTransport = {
        async call() {
          // The transport itself disables the call (degrade-not-throw shape).
          return {
            verdict: {
              verdict: 'disabled',
              disabled: true,
              reason: 'endpoint disabled',
              proposals: [],
            },
          };
        },
      };
      const layer = mm.createModelLayer({
        tiers: { extractionModel: 'fake-small' },
        transport: disabledTransport,
      });
      const r = await layer.call('extraction', { input: SYNTH_A });
      assert(r && r.verdict && r.verdict.disabled === true, 'disabled verdict returned');
      const snap = layer.meter.snapshot();
      eq(
        snap.disabledCalls,
        1,
        'verdict line counts the transport-level disabled call in disabledCalls',
      );
      eq(snap.llmCalls, 0, 'no LLM work happened: llmCalls stays zero');
      eq(
        (snap.byPhase.extraction && snap.byPhase.extraction.calls) || 0,
        0,
        'disabled transport verdict records no phase call bucket',
      );
    },
  );

  // ── 2. Transport injection: right tier, verdict returned ─────────────────────
  await atest(
    'transport injection: transport called with the configured tier; its verdict returned',
    async () => {
      need();
      const t = fakeTransport();
      const layer = mm.createModelLayer({
        tiers: { extractionModel: 'fake-small', rewriteModel: 'fake-large' },
        transport: t,
      });
      const r = await layer.call('extraction', { input: SYNTH_A });
      eq(t.calls.length, 1, 'transport called exactly once');
      eq(t.calls[0].tier, 'extraction', 'request carries the tier');
      eq(t.calls[0].model, 'fake-small', 'request carries the config-supplied model id');
      eq(r.verdict.verdict, 'ok', 'transport verdict returned');
      deepEq(r.verdict.proposals, [{ kind: 'lesson', text: 'p1' }], 'verdict payload intact');
      eq(layer.meter.snapshot().llmCalls, 1, 'meter counts one LLM call');
    },
  );

  // ── 3. Memoisation: same shaped input -> one call; different input -> again ──
  await atest(
    'memoisation: same input twice -> one transport call; cache hit returns identical verdict',
    async () => {
      need();
      const t = fakeTransport();
      const cache = countingCache();
      const layer = mm.createModelLayer({
        tiers: { extractionModel: 'fake-small' },
        transport: t,
        cache,
      });
      const r1 = await layer.call('extraction', { input: SYNTH_A });
      const r2 = await layer.call('extraction', { input: SYNTH_A });
      eq(t.calls.length, 1, 'same shaped input -> transport called once');
      deepEq(r2.verdict, r1.verdict, 'cache hit returns the identical verdict');
      eq(cache.gets, 2, 'injected cache store receives get');
      eq(cache.sets, 1, 'injected cache store receives set once');
      const r3 = await layer.call('extraction', { input: SYNTH_B });
      eq(t.calls.length, 2, 'different input -> transport called again');
      assert(r3.verdict.proposals[0].text === 'p2', 'second call produced a fresh verdict');
    },
  );

  // ── 4. Memoisation key includes tier ─────────────────────────────────────────
  await atest(
    'memoisation key includes tier: same input, different tier -> two calls',
    async () => {
      need();
      const t = fakeTransport();
      const layer = mm.createModelLayer({
        tiers: { extractionModel: 'fake-small', rewriteModel: 'fake-large' },
        transport: t,
      });
      await layer.call('extraction', { input: SYNTH_A });
      await layer.call('rewrite', { input: SYNTH_A });
      eq(t.calls.length, 2, 'same input on two tiers -> two transport calls');
      eq(t.calls[0].tier, 'extraction', 'first call tier');
      eq(t.calls[1].tier, 'rewrite', 'second call tier');
      eq(t.calls[1].model, 'fake-large', 'second call uses the rewrite tier model');
    },
  );

  // ── 5. Input shaping changes the hash ────────────────────────────────────────
  await atest(
    'input shaping: whitespace-only difference normalizes to ONE call; raw difference does not',
    async () => {
      need();
      const t = fakeTransport();
      const layer = mm.createModelLayer({ tiers: { extractionModel: 'fake-small' }, transport: t });
      // default shaping collapses runs of whitespace: these differ only in that.
      const W1 = 'synthetic conversation gamma one   two\tthree four five six seven eight';
      const W2 = 'synthetic conversation gamma one two three four five six seven eight';
      await layer.call('extraction', { input: W1 });
      await layer.call('extraction', { input: W2 });
      eq(t.calls.length, 1, 'shaping normalizes whitespace -> one call');
      // genuinely different content -> a second call
      await layer.call('extraction', {
        input: 'synthetic conversation gamma one two three four five six seven nine',
      });
      eq(t.calls.length, 2, 'different content -> second call');
      // a caller-supplied shaping function must also be honoured (config-supplied hook)
      const layer2 = mm.createModelLayer({
        tiers: { extractionModel: 'fake-small' },
        transport: fakeTransport(),
        shape: (s) => s.trim().toLowerCase(),
      });
      const shaped = await layer2.shapeInput('  MIXED   Case  ');
      eq(
        shaped,
        'mixed   case',
        'config-supplied shaping hook replaces the default (no residual whitespace collapse)',
      );
    },
  );

  // ── 6. Deterministic filter: too-short input is skipped, no transport call ───
  await atest(
    'input shaping: deterministic filter skips inputs too short to contain lessons',
    async () => {
      need();
      const t = fakeTransport();
      const layer = mm.createModelLayer({ tiers: { extractionModel: 'fake-small' }, transport: t });
      const r = await layer.call('extraction', { input: 'ok' });
      eq(t.calls.length, 0, 'too-short input never reaches the transport');
      assert(r.verdict.skipped === true, 'verdict is marked skipped');
      eq(layer.meter.snapshot().skippedCalls, 1, 'meter counts the skipped call');
    },
  );

  // ── 7. Cost meter: per phase and per userId; resetRun clears ─────────────────
  await atest(
    'cost meter: counts calls per phase, tokens per phase, per userId; resetRun clears',
    async () => {
      need();
      const t = {
        calls: [],
        async call(req) {
          t.calls.push(req);
          const n = t.calls.length;
          return {
            verdict: { verdict: 'ok', n },
            usage: { input_tokens: 10 * n, output_tokens: 5 * n },
          };
        },
      };
      const layer = mm.createModelLayer({
        tiers: {
          extractionModel: 'fake-small',
          pairCheckModel: 'fake-small',
          rewriteModel: 'fake-large',
        },
        transport: t,
      });
      await layer.call('extraction', { input: SYNTH_A, userId: 'u1' });
      await layer.call('pair-check', { input: SYNTH_B, userId: 'u1' });
      await layer.call('rewrite', { input: SYNTH_A, userId: 'u2' });
      await layer.call('extraction', { input: SYNTH_B, userId: 'u2' });
      const snap = layer.meter.snapshot();
      eq(snap.llmCalls, 4, 'four LLM calls counted');
      eq(snap.byPhase.extraction.calls, 2, 'extraction: 2 calls');
      eq(
        snap.byPhase.extraction.inputTokens,
        10 + 40,
        'extraction input tokens (call1=10, call4=40)',
      );
      eq(snap.byPhase.extraction.outputTokens, 5 + 20, 'extraction output tokens');
      eq(snap.byPhase['pair-check'].calls, 1, 'pair-check: 1 call');
      eq(snap.byPhase['pair-check'].inputTokens, 20, 'pair-check input tokens (call2=20)');
      eq(snap.byPhase.rewrite.calls, 1, 'rewrite: 1 call');
      eq(snap.byPhase.rewrite.inputTokens, 30, 'rewrite input tokens (call3=30)');
      eq(snap.byUser.u1.calls, 2, 'u1: 2 calls');
      eq(snap.byUser.u2.calls, 2, 'u2: 2 calls');
      eq(snap.byUser.u2.inputTokens, 30 + 40, 'u2 input tokens (rewrite=30, extraction=40)');
      layer.meter.resetRun();
      const after = layer.meter.snapshot();
      eq(after.llmCalls, 0, 'resetRun clears llmCalls');
      eq(
        after.byPhase.extraction ? after.byPhase.extraction.calls : 0,
        0,
        'resetRun clears phase counts',
      );
      eq(Object.keys(after.byUser).length, 0, 'resetRun clears per-user counts');
    },
  );

  // ── 8. No hardcoded model names in the module source ─────────────────────────
  await atest('neutrality: no model-id-looking literal in model.js source (config only)', () => {
    need();
    const src = fs.readFileSync(MODEL_PATH, 'utf8');
    const code = src
      .split('\n')
      .filter((l) => !l.trim().startsWith('//'))
      .join('\n');
    const BAD = [
      'qwen',
      'llama',
      'gpt-',
      'claude',
      'mistral',
      'phi-',
      'gemini',
      'deepseek',
      'command-r',
      'hermes',
      'mlx',
      'lmstudio',
      'lm-studio',
      'mlx-proxy',
      'mlx_proxy',
    ];
    const lower = code.toLowerCase();
    for (const b of BAD) {
      assert(
        !lower.includes(b),
        `module source contains model-ish literal "${b}" (must come from config only)`,
      );
    }
  });

  // ── 9. No network: dependency closure of model.js ────────────────────────────
  await atest('no network: model.js dependency closure contains no http/fetch/net module', () => {
    need();
    // "model" is intentionally NOT banned here: model.js is the model layer.
    // Banned: any concrete model client or network module.
    const BANNED =
      /(^|[/_-])(openai|anthropic|ollama|axios|node-fetch|got|undici|https?|net|tls|dns|dgram|websocket|ws)([/_.-]|$)/i;
    const closure = new Set();
    const queue = [MODEL_PATH];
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

  // ── 10. Injected persistent cache store receives get/set ─────────────────────
  await atest('injected persistent cache store: receives get/set across a run', async () => {
    need();
    const t = fakeTransport();
    const cache = countingCache();
    const layer = mm.createModelLayer({
      tiers: { extractionModel: 'fake-small' },
      transport: t,
      cache,
    });
    await layer.call('extraction', { input: SYNTH_A });
    await layer.call('extraction', { input: SYNTH_A });
    await layer.call('extraction', { input: SYNTH_B });
    assert(cache.gets >= 3, `cache store received get calls (got ${cache.gets})`);
    eq(cache.sets, 2, 'cache store received exactly two set calls (two distinct inputs)');
    eq(t.calls.length, 2, 'transport called only for cache misses');
  });

  // ── 11. Malformed config degrades to zero-LLM, never throws ──────────────────
  await atest('degrade-not-throw: malformed tier config degrades to zero-LLM', async () => {
    need();
    const layer = mm.createModelLayer({ tiers: 'not-an-object', transport: fakeTransport() });
    const r = await layer.call('extraction', { input: SYNTH_A });
    assert(r.verdict.disabled === true, 'malformed config degrades to disabled verdict');
  });

  // ── 12. Env-JSON config path (core convention) ───────────────────────────────
  await atest('config via env JSON: MEMORY_MODEL_TIERS supplies tier model ids', async () => {
    need();
    const prev = process.env.MEMORY_MODEL_TIERS;
    try {
      process.env.MEMORY_MODEL_TIERS = JSON.stringify({
        extractionModel: 'env-small',
        rewriteModel: 'env-large',
      });
      const t = fakeTransport();
      const layer = mm.createModelLayer({ transport: t }); // no explicit tiers -> env
      await layer.call('extraction', { input: SYNTH_A });
      await layer.call('rewrite', { input: SYNTH_A });
      eq(t.calls[0].model, 'env-small', 'extraction tier from env config');
      eq(t.calls[1].model, 'env-large', 'rewrite tier from env config');
      const tiers = mm.MEMORY_MODEL_TIERS();
      eq(tiers.extractionModel, 'env-small', 'MEMORY_MODEL_TIERS() reads the env JSON');
    } finally {
      if (prev === undefined) delete process.env.MEMORY_MODEL_TIERS;
      else process.env.MEMORY_MODEL_TIERS = prev;
    }
  });

  // ── 13. MM-38 memo key: promptHash joins the key (additive tests) ────────────
  await atest(
    'prompt hash in memo key: same promptHash -> cache hit; different promptHash -> miss; absent -> old behaviour',
    async () => {
      need();
      // (a) same promptHash => same key => transport called once
      const t1 = fakeTransport();
      const layer1 = mm.createModelLayer({
        tiers: { extractionModel: 'fake-small' },
        transport: t1,
      });
      const a1 = await layer1.call('extraction', { input: SYNTH_A, promptHash: 'aaaa1111' });
      const a2 = await layer1.call('extraction', { input: SYNTH_A, promptHash: 'aaaa1111' });
      eq(t1.calls.length, 1, 'same promptHash -> transport called once');
      eq(a2.cached, true, 'second call is a cache hit');
      eq(a1.key, a2.key, 'identical keys for identical promptHash');
      // (b) different promptHash => miss => transport called again
      const t2 = fakeTransport();
      const layer2 = mm.createModelLayer({
        tiers: { extractionModel: 'fake-small' },
        transport: t2,
      });
      const b1 = await layer2.call('extraction', { input: SYNTH_A, promptHash: 'aaaa1111' });
      const b2 = await layer2.call('extraction', { input: SYNTH_A, promptHash: 'bbbb2222' });
      eq(t2.calls.length, 2, 'different promptHash -> transport called again');
      eq(b2.cached, false, 'changed promptHash is a miss');
      assert(b1.key !== b2.key, 'keys differ when the promptHash differs');
      // (c) promptText is hashed the same way as promptHash (same key)
      const crypto = require('crypto');
      const text = 'Synthetic prompt text for hashing.';
      const expected = crypto.createHash('sha256').update(text).digest('hex');
      const t3 = fakeTransport();
      const layer3 = mm.createModelLayer({
        tiers: { extractionModel: 'fake-small' },
        transport: t3,
      });
      const c1 = await layer3.call('extraction', { input: SYNTH_A, promptText: text });
      const c2 = await layer3.call('extraction', { input: SYNTH_A, promptHash: expected });
      eq(t3.calls.length, 1, 'promptText and its hash produce the SAME memo key');
      eq(c1.key, c2.key, 'promptText key === promptHash key');
      // (d) absent promptHash => byte-identical to the pre-MM-38 key construction
      const t4 = fakeTransport();
      const layer4 = mm.createModelLayer({
        tiers: { extractionModel: 'fake-small' },
        transport: t4,
      });
      const d1 = await layer4.call('extraction', { input: SYNTH_A });
      const legacy = mm.memoKey
        ? crypto
            .createHash('sha256')
            .update(`extraction\u0000${mm.defaultShape(SYNTH_A)}`)
            .digest('hex')
            .slice(0, 32)
        : null;
      if (legacy)
        eq(d1.key, legacy, 'absent promptHash yields the legacy key (backward compatible)');
      const d2 = await layer4.call('extraction', { input: SYNTH_A, promptHash: '' });
      eq(t4.calls.length, 1, 'empty promptHash is treated as absent (legacy behaviour)');
      eq(d2.key, d1.key, 'empty promptHash yields the same key as absent');
    },
  );

  // ── Report ───────────────────────────────────────────────────────────────────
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
