'use strict';
// model.js — MM core card C5: the pluggable model layer.
//
// Spec sources (normative): docs/design/mm-epic-core.md §5 (cost and model
// layer: memoisation keyed by input hash, tier config extractionModel/
// pairCheckModel/rewriteModel, cost meter) and §2 constraint 5 (every LLM call
// in core code goes through this layer, including a ZERO-LLM mode);
// docs/design/mm-product-b-memory-pr.md §7 (token-cost discipline).
//
// Design:
//   - The core defines the CALL CONTRACT only: { tier, model, input, key }.
//     Products inject the actual transport (LibreChat injects its
//     container-internal model client; Product A injects a local-inference
//     client or none). The core never imports a concrete model client.
//   - ZERO-LLM MODE is the DEFAULT: with no transport configured every call
//     path returns a deterministic "disabled" verdict. Extraction produces no
//     proposals; the store is only populated by explicit writes.
//   - Memoisation: every verdict is keyed by a hash over (tier + shaped
//     input). The cache store sits behind an interface { get, set }; default
//     is an in-memory Map, products may inject a persistent store. Re-runs
//     and rebuilds cost nothing.
//   - Tier config: extractionModel / pairCheckModel / rewriteModel model ids
//     come from config (env JSON MEMORY_MODEL_TIERS, per core convention) or
//     the createModelLayer options. No model names are hardcoded here.
//   - Cost meter: calls per run, tokens per phase (extraction/pair-check/
//     rewrite), per userId when supplied. meter.snapshot() -> structured
//     counts; meter.resetRun() clears the run.
//   - Deterministic input shaping before hashing: the stripCharterEchoes
//     pattern generalized. A shaping function (config/caller-supplied or the
//     neutral default) normalizes the input; a deterministic filter skips
//     inputs too short to contain lessons. The HASH is over the shaped input.
//
// Conventions follow core/lifecycle.js: stdlib-only requires, config via env
// JSON (MEMORY_MODEL_TIERS), degrade-not-throw on bad config. No network, no
// product imports.

const crypto = require('crypto');

// ── Config (env JSON, neutral defaults, degrade-not-throw) ──────────────────
// Tier -> config key. A tier with no configured model id cannot be called:
// the layer degrades to a disabled verdict rather than guessing a model.
// MM-39 (BE-2) adds the four ingestion-pass tiers: the double-loop's three
// sub-passes (moment/distill/baseline, semantics ported from the live
// work-graph pipeline) and the personal-learning pass. Each tier needs its
// own configured model id, exactly like the original three; a pass with no
// model id configured degrades to a disabled verdict, never to a guess.
// MM-90 adds the link tier: the link-growth LLM judge (MM-65, gated by
// MM_LINK_LLM_PASS). The route already wires linkJudgeModel through
// memory.mm.tiers (MM-89); this key is what makes the tier callable at all.
// MM-104 adds the combined tier: one call returning BOTH sections
// ({"extraction": [...], "personal": [...]}, MM-103 D1). Same degradation
// rule: no configured combinedModel => disabled verdict, never a guess, and
// NO fallback to the separate passes (D4).
const TIER_KEYS = Object.freeze({
  extraction: 'extractionModel',
  'pair-check': 'pairCheckModel',
  rewrite: 'rewriteModel',
  moment: 'momentModel',
  distill: 'distillModel',
  baseline: 'baselineModel',
  personal: 'personalModel',
  link: 'linkJudgeModel',
  combined: 'combinedModel', // MM-104: the combined extraction+personal call
  // MM-142: the topic-naming sub-pass of agent-improvement. Same degradation
  // rule: no configured topicModel => disabled verdict => the pass falls back
  // to the old 'agent-improvement' bucket name (never a guess, never fatal).
  topic: 'topicModel',
  // MM-145: the recurrence judge (audited auto-confirm of near-duplicate
  // statements). Same degradation rule: no configured recurrenceModel =>
  // disabled verdict => the cluster is NOT confirmed (never a guess).
  recurrence: 'recurrenceModel',
});

function loadTierConfig() {
  const raw = process.env.MEMORY_MODEL_TIERS;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('not an object');
    return parsed;
  } catch (_) {
    return {}; // malformed config degrades, never throws
  }
}

/** The tier config as the layer sees it (env JSON MEMORY_MODEL_TIERS). */
function MEMORY_MODEL_TIERS() {
  return loadTierConfig();
}

// ── Default deterministic input shaping ──────────────────────────────────────
/**
 * Neutral default shaping: collapse runs of whitespace and trim. Deterministic
 * and product-neutral; products may supply their own (the stripCharterEchoes
 * pattern generalized) via the `shape` option.
 */
function defaultShape(input) {
  return String(input == null ? '' : input)
    .replace(/\s+/g, ' ')
    .trim();
}

// Deterministic signal filter: inputs shorter than this carry too little signal
// to contain lessons; they are skipped without any model call.
const DEFAULT_MIN_SHAPED_LENGTH = 40;

// ── Memoisation key ──────────────────────────────────────────────────────────
// Hash over (tier + shaped input [+ prompt hash]). The tier is in the key so
// the same input on a different tier is a different memo entry (different
// model, different verdict space). An OPTIONAL prompt hash (MM-38: the
// per-user prompt store's effective-text hash) joins the key the same way:
// unchanged prompt => same key => cache hit; changed prompt => miss.
// BACKWARD COMPATIBLE: with no promptHash the digest input is byte-identical
// to the pre-MM-38 key construction, so existing keys (and existing tests)
// are unchanged.
function memoKey(tier, shaped, promptHash) {
  const hasPrompt = typeof promptHash === 'string' && promptHash.length > 0;
  const material = hasPrompt
    ? `${tier}\u0000${shaped}\u0000${promptHash}`
    : `${tier}\u0000${shaped}`;
  return crypto.createHash('sha256').update(material).digest('hex').slice(0, 32);
}

// ── Default cache store (in-memory Map behind the { get, set } interface) ────
function memoryCache() {
  const map = new Map();
  return {
    async get(key) {
      return map.has(key) ? map.get(key) : null;
    },
    async set(key, value) {
      map.set(key, value);
    },
  };
}

// ── Cost meter ───────────────────────────────────────────────────────────────
function createMeter() {
  let llmCalls = 0,
    disabledCalls = 0,
    skippedCalls = 0,
    cacheHits = 0;
  const byPhase = new Map(); // tier -> { calls, inputTokens, outputTokens }
  const byUser = new Map(); // userId -> { calls, inputTokens, outputTokens }

  function bucket(map, key) {
    if (!map.has(key)) map.set(key, { calls: 0, inputTokens: 0, outputTokens: 0 });
    return map.get(key);
  }
  function record(phase, usage, userId) {
    llmCalls++;
    const b = bucket(byPhase, phase);
    b.calls++;
    const u = usage && typeof usage === 'object' ? usage : {};
    const it = Number(u.input_tokens) || 0;
    const ot = Number(u.output_tokens) || 0;
    b.inputTokens += it;
    b.outputTokens += ot;
    if (userId != null && userId !== '') {
      const ub = bucket(byUser, String(userId));
      ub.calls++;
      ub.inputTokens += it;
      ub.outputTokens += ot;
    }
  }
  function snapshot() {
    const phase = {},
      user = {};
    for (const [k, v] of byPhase) phase[k] = { ...v };
    for (const [k, v] of byUser) user[k] = { ...v };
    return { llmCalls, disabledCalls, skippedCalls, cacheHits, byPhase: phase, byUser: user };
  }
  function resetRun() {
    // Fresh bucket maps: a post-reset snapshot reports empty byPhase/byUser
    // (products read byPhase[tier] defensively; a missing phase means zero).
    llmCalls = 0;
    disabledCalls = 0;
    skippedCalls = 0;
    cacheHits = 0;
    byPhase.clear();
    byUser.clear();
  }
  return {
    record,
    snapshot,
    resetRun,
    _counters: {
      disabled: () => {
        disabledCalls++;
      },
      skipped: () => {
        skippedCalls++;
      },
      hit: () => {
        cacheHits++;
      },
    },
  };
}

// ── The model layer ──────────────────────────────────────────────────────────
/**
 * createModelLayer(options) -> layer
 *
 * options:
 *   transport  { call(req) -> Promise<{ verdict, usage }> }  OPTIONAL.
 *              The product-injected model client. req = { tier, model, input,
 *              key }. Absent => ZERO-LLM MODE (the default): every call path
 *              returns a deterministic disabled verdict, zero LLM calls.
 *   tiers      { extractionModel, pairCheckModel, rewriteModel }  OPTIONAL.
 *              Model ids per tier; falls back to env JSON MEMORY_MODEL_TIERS.
 *   cache      { get(key), set(key, value) }  OPTIONAL. Verdict memo store;
 *              default is an in-memory Map. Inject a persistent store to make
 *              re-runs and rebuilds cost nothing across processes.
 *   shape      (input) => string  OPTIONAL. Deterministic input shaping
 *              before hashing; default collapses whitespace runs.
 *   minShapedLength  number  OPTIONAL. Deterministic filter: shaped inputs
 *              shorter than this are skipped without a model call.
 *
 * layer.call(tier, { input, userId, promptHash?, promptText? }) -> Promise<{ verdict, cached, key }>
 *   promptHash/promptText (MM-38, OPTIONAL): the prompt identity joins the
 *   memo key. promptHash is used as given; promptText is hashed (sha256).
 *   Absent => the key is byte-identical to the pre-MM-38 construction.
 *   verdict: transport's verdict, or the deterministic
 *   { verdict: "disabled", disabled: true, proposals: [] } / skipped shape.
 *   A transport rejection degrades to a disabled verdict (degrade-not-throw):
 *   a failed model must never abort a run, but it is counted, never hidden.
 *
 * layer.shapeInput(input) -> shaped string (the shaping hook, exposed).
 * layer.meter -> { snapshot(), resetRun() } cost meter.
 */
function createModelLayer(layerOptions = {}) {
  const opts = layerOptions && typeof layerOptions === 'object' ? layerOptions : {};
  const transport =
    opts.transport && typeof opts.transport.call === 'function' ? opts.transport : null;
  const tiers =
    opts.tiers && typeof opts.tiers === 'object' && !Array.isArray(opts.tiers)
      ? opts.tiers
      : loadTierConfig();
  const cache =
    opts.cache && typeof opts.cache.get === 'function' && typeof opts.cache.set === 'function'
      ? opts.cache
      : memoryCache();
  const shape = typeof opts.shape === 'function' ? opts.shape : defaultShape;
  const minLen = Number.isFinite(opts.minShapedLength)
    ? opts.minShapedLength
    : DEFAULT_MIN_SHAPED_LENGTH;
  const meter = createMeter();

  const DISABLED = () => ({
    verdict: 'disabled',
    disabled: true,
    reason: 'no model transport configured (zero-LLM mode)',
    proposals: [],
  });
  const SKIPPED = () => ({
    verdict: 'skipped',
    skipped: true,
    reason: `shaped input shorter than ${minLen} chars (deterministic signal filter)`,
    proposals: [],
  });

  async function call(tier, req = {}) {
    const input = req && req.input;
    const userId = req && req.userId;
    const shaped = shape(input);
    // Optional prompt identity (MM-38): a promptHash joins the memo key, or a
    // promptText is hashed here (sha256 hex, same as the prompt store's
    // promptHash()). Absent => the key is exactly the pre-MM-38 construction.
    let promptHash =
      req && typeof req.promptHash === 'string' && req.promptHash ? req.promptHash : null;
    if (!promptHash && req && typeof req.promptText === 'string' && req.promptText.length > 0) {
      promptHash = crypto.createHash('sha256').update(req.promptText).digest('hex');
    }

    // Deterministic filter: too little signal to be worth a call.
    if (shaped.length < minLen) {
      meter._counters.skipped();
      return { verdict: SKIPPED(), cached: false, key: null };
    }

    const model = tiers[TIER_KEYS[tier]];
    // No transport, or no model id configured for this tier: zero-LLM path.
    if (!transport || typeof model !== 'string' || !model) {
      meter._counters.disabled();
      return { verdict: DISABLED(), cached: false, key: null };
    }

    const key = memoKey(tier, shaped, promptHash);

    // Memoisation: verdicts are keyed by (tier + shaped input [+ prompt hash]).
    // MM-104 (D8): the combined tier's retry probe bypasses the cache READ
    // too: serving the first failure from the memo would make the one
    // immediate retry a no-op hit.
    const probeRead = req.__mm104RetryProbe === true;
    let hit = null;
    if (!probeRead) {
      try {
        hit = await cache.get(key);
      } catch (_) {
        hit = null;
      } // cache failure degrades to a miss
    }
    if (hit && typeof hit === 'object' && hit.verdict) {
      meter._counters.hit();
      return { verdict: hit.verdict, cached: true, key };
    }

    let result;
    try {
      // MM-104: OPTIONAL prebuilt messages (the combined call site supplies
      // them from combined-prompt.js). Absent => the request is byte-identical
      // to the pre-MM-104 construction.
      // MM-161f: mm161fContext (the existing-entity prompt section) rides
      // OUTSIDE the memo key: the key is (tier + shaped input + promptHash);
      // the context only affects calls that are NOT memo hits. The transport
      // appends it to the user message at the wire level.
      const mm161fContext =
        req && typeof req.mm161fContext === 'string' && req.mm161fContext ? req.mm161fContext : '';
      result = await transport.call(
        Array.isArray(req.messages) && req.messages.length
          ? { tier, model, input: shaped, key, messages: req.messages, mm161fContext }
          : { tier, model, input: shaped, key, mm161fContext },
      );
    } catch (_) {
      // A transport failure must not abort the run: degrade to a disabled
      // verdict. The meter shows the attempt, never a silent success.
      meter._counters.disabled();
      return {
        verdict: { ...DISABLED(), reason: 'transport call failed (degraded, not thrown)' },
        cached: false,
        key,
      };
    }

    const verdict =
      result && typeof result === 'object' && result.verdict ? result.verdict : DISABLED();
    // MM-128: a transport-returned disabled verdict counts into the SAME
    // disabledCalls counter as the pre-call disabled paths, never into
    // llmCalls (no LLM work happened: the transport disabled the call).
    // The verdict line (meter snapshot -> mm-admin computeVerdict) must not
    // under-report disabled work.
    if (verdict && verdict.disabled === true) {
      meter._counters.disabled();
    } else {
      meter.record(tier, result && result.usage, userId);
    }
    // MM-104 (D8): a disabled verdict produced by the COMBINED tier's retry
    // probe is NOT cached. The retry already spent the one immediate attempt
    // D8 allows; caching the degraded verdict would make the next nightly's
    // first call a memo hit, and the pointer mechanism (the spaced retry)
    // would never re-attempt at combined price. Every other verdict, and
    // every other tier's disabled verdict, caches exactly as before.
    const skipCache = verdict && verdict.disabled === true && req.__mm104RetryProbe === true;
    if (!skipCache) {
      try {
        await cache.set(key, { verdict });
      } catch (_) {
        /* cache failure degrades, never throws */
      }
    }
    return { verdict, cached: false, key };
  }

  // shapeInput runs ONLY the configured hook, never composed with the default
  // shaping: composition would defeat a caller-supplied normalizer.
  return { call, shapeInput: (input) => shape(input), meter, zeroLLM: !transport };
}

module.exports = { createModelLayer, defaultShape, MEMORY_MODEL_TIERS, memoKey, TIER_KEYS };
