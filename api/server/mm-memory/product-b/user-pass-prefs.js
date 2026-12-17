// user-pass-prefs.js — per-user ingestion pass preferences (MM card MM-48).
//
// Collection mm_user_pass_prefs. One doc per user:
//   { userId, passes: { extraction, agentImprovement, personalLearning,
//                       linkJudge }, updatedAt }
//
// DELIBERATE DEVIATION FROM prompt-store.js (MM-38): NO revisions. Prompt
// texts are content with a review trail, so they are append-only. Pass
// toggles are a last-write-wins boolean: a user switching a pass off and on
// again needs no history, so the doc is upserted in place (latest write wins,
// updatedAt stamped). Everything else — userId discipline, driver resolution,
// lazy seeding, testable pure functions — mimics the prompt-store shape.
//
// SEMANTICS (binding, MM-48): the deployment config memory.mm.ingest.passes
// is the ADMIN CEILING. A pass disabled in config cannot be enabled by a
// user; a pass enabled in config is user-choosable. effective(passesCfg,
// userDoc) resolves per pass:
//   - config-disabled (passesCfg[key] === false)  -> ALWAYS false,
//     regardless of what the user doc says;
//   - otherwise -> the user's stored boolean, defaulting to the ceiling
//     when the user has no doc or the doc lacks that key.
// A user with no doc at all gets the ceiling values as effective state
// (lazy seed: nothing is written until the user actually saves a preference).
//
// userId discipline (binding, mirrors product-b/store.js): every public
// method takes userId as its mandatory first argument; any operation without
// a non-empty string userId throws before touching the database.
'use strict';

const COLLECTION = 'mm_user_pass_prefs';
// MM-70: linkJudge joins the three MM-48 pass keys. It is the per-user
// ceiling for the LLM link judge (memory.mm.ingest.passes.linkGrowth.judgeEnabled,
// default true, MM-112). The deterministic linkage inside the link-growth pass
// (cooccur + token overlap) stays background: always on, zero-LLM, no toggle.
// NOTE: the ceiling for this key lives in a NESTED config block (passes.linkGrowth.judgeEnabled),
// not at passes.linkJudge; see judgeCeilingFor().
const PASS_KEYS = Object.freeze([
  'extraction',
  'agentImprovement',
  'personalLearning',
  'linkJudge',
]);

/** MM-70: the linkJudge ceiling is nested: memory.mm.ingest.passes.linkGrowth.judgeEnabled
 *  (object form; the legacy boolean linkGrowth form carries no judgeEnabled and
 *  therefore leaves the judge at its default). Default true, same explicit-false
 *  semantics as the flat keys. Pure. */
function judgeCeilingFor(passesCfg) {
  const cfg = passesCfg && typeof passesCfg === 'object' ? passesCfg : {};
  const lg = cfg.linkGrowth;
  if (lg && typeof lg === 'object' && !Array.isArray(lg)) {
    return lg.judgeEnabled !== false;
  }
  return true;
}

// ── driver resolution (reused from store.js; no npm installs) ───────────────
const { resolveDriverPath } = require('./store.js');

// ── scoping guard (same shape as store.js / prompt-store.js) ────────────────

function requireUserId(userId) {
  if (typeof userId !== 'string' || userId.length === 0) {
    throw new Error(
      'user-pass-prefs: userId is mandatory as the first argument; ' +
        'a query without userId must never reach the database (mm-product-b §4).',
    );
  }
  return userId;
}

// ── pure effective-state functions (exported for tests) ─────────────────────

/** The admin ceiling from the deployment config: memory.mm.ingest.passes.
 *  Same default-true semantics as ingest-loop.js toggle(): only an explicit
 *  false disables a pass. Pure; never reads anything but its argument. */
function ceilingFromConfig(passesCfg) {
  const cfg = passesCfg && typeof passesCfg === 'object' ? passesCfg : {};
  const out = {};
  for (const key of PASS_KEYS) out[key] = cfg[key] !== false;
  out.linkJudge = judgeCeilingFor(cfg);
  return out;
}

/**
 * effective(passesCfg, userDoc) -> { extraction, agentImprovement,
 *   personalLearning, linkJudge }
 * Pure. A config-disabled pass is ALWAYS false, whatever the user doc says;
 * otherwise the user's stored boolean wins, falling back to the ceiling when
 * the user has no doc or the doc lacks that key.
 */
function effective(passesCfg, userDoc) {
  const ceiling = ceilingFromConfig(passesCfg);
  const stored =
    userDoc && userDoc.passes && typeof userDoc.passes === 'object' ? userDoc.passes : null;
  const out = {};
  for (const key of PASS_KEYS) {
    if (!ceiling[key]) {
      out[key] = false;
    } else if (stored && typeof stored[key] === 'boolean') {
      out[key] = stored[key];
    } else {
      out[key] = ceiling[key];
    }
  }
  return out;
}

/**
 * clampToCeiling(passesCfg, desired) -> { passes, clamped }
 * Pure. The PUT write path: booleans only, unknown keys dropped, every
 * config-disabled pass forced to false no matter what was requested.
 * `clamped` names the passes that were forced (for an honest response).
 */
function clampToCeiling(passesCfg, desired) {
  const ceiling = ceilingFromConfig(passesCfg);
  const d = desired && typeof desired === 'object' ? desired : {};
  const passes = {};
  const clamped = [];
  for (const key of PASS_KEYS) {
    if (typeof d[key] === 'boolean') {
      if (d[key] && !ceiling[key]) {
        passes[key] = false;
        clamped.push(key);
      } else {
        passes[key] = d[key];
      }
    } else {
      passes[key] = ceiling[key]; // absent or non-boolean: keep the ceiling
    }
  }
  return { passes, clamped };
}

// ── store factory (prompt-store.js shape, minus revisions) ──────────────────

/**
 * createPassPrefsStore({ mongoClient?, connectionString?, dbName?, config?, now? })
 *   - mongoClient / connectionString / dbName: as prompt-store.js (client
 *     injection for tests, owned connection otherwise).
 *   - config: the memory.mm config section; config.ingest.passes is the
 *     ceiling source. A missing ceiling means "all passes choosable".
 *   - now: () => Date, injectable clock (tests).
 */
function createPassPrefsStore(opts) {
  const options = opts || {};
  const config = options.config || {};
  const dbName = options.dbName;
  if (typeof dbName !== 'string' || dbName.length === 0) {
    throw new Error('user-pass-prefs: dbName is required');
  }
  const now = typeof options.now === 'function' ? options.now : () => new Date();

  const injectedClient = options.mongoClient || null;
  let ownedClient = null;

  function client() {
    if (injectedClient) return injectedClient;
    if (!ownedClient) {
      const { MongoClient } = require(resolveDriverPath());
      ownedClient = new MongoClient(options.connectionString || 'mongodb://127.0.0.1:27017');
    }
    return ownedClient;
  }

  function collection() {
    return client().db(dbName).collection(COLLECTION);
  }

  async function connect() {
    const c = client();
    if (!injectedClient && typeof c.connect === 'function') await c.connect();
    return c;
  }

  async function close() {
    if (ownedClient && typeof ownedClient.close === 'function') {
      await ownedClient.close();
      ownedClient = null;
    }
  }

  /** Create the unique index. Idempotent; call once at startup. */
  async function init() {
    await connect();
    await collection().createIndexes([{ key: { userId: 1 }, name: 'userId_unique', unique: true }]);
  }

  function strip(doc) {
    const out = Object.assign({}, doc);
    delete out._id;
    return out;
  }

  // ── reads ──────────────────────────────────────────────────────────────────

  /** getDoc(userId) — the stored doc or null (lazy: never seeds). */
  async function getDoc(userId) {
    requireUserId(userId);
    const doc = await collection().findOne({ userId });
    return doc ? strip(doc) : null;
  }

  /**
   * getEffective(userId) -> { ceiling, user }
   * The GET surface: ceiling from the config, user = effective booleans.
   * A user with no doc gets the ceiling values (lazy seed, nothing written).
   */
  async function getEffective(userId) {
    requireUserId(userId);
    const doc = await getDoc(userId);
    return {
      ceiling: ceilingFromConfig(config.ingest && config.ingest.passes),
      user: effective(config.ingest && config.ingest.passes, doc),
    };
  }

  // ── write ──────────────────────────────────────────────────────────────────

  /**
   * setPasses(userId, desired) — the ONLY write path. Last-write-wins
   * upsert (no revisions, see header). Attempts to enable a config-disabled
   * pass are clamped to the ceiling, never stored as true. Returns
   * { doc, clamped } where clamped names the forced-off passes.
   */
  async function setPasses(userId, desired) {
    requireUserId(userId);
    const { passes, clamped } = clampToCeiling(config.ingest && config.ingest.passes, desired);
    const doc = { userId, passes, updatedAt: now().toISOString() };
    await collection().updateOne({ userId }, { $set: doc }, { upsert: true });
    const stored = await getDoc(userId);
    return { doc: stored, clamped };
  }

  /**
   * wrapPass(pass, userId) — the ingest-loop hook. Wraps a pass factory so
   * its run() executes ONLY when the effective state allows it for that
   * user; a disabled pass returns a skipped result with a reason code
   * (same shape as the passes' own signal-filter skips).
   */
  function wrapPass(pass, _userId) {
    if (!pass || typeof pass.run !== 'function') {
      throw new Error('user-pass-prefs: wrapPass requires a pass with a run() method');
    }
    return {
      async run(ctx) {
        const o = ctx || {};
        const doc = await getDoc(o.userId);
        const eff = effective(config.ingest && config.ingest.passes, doc);
        const key = o.passKey;
        if (!key || eff[key] !== true) {
          return {
            proposals: [],
            reasons: [{ phase: 'preflight', reason: `pass-disabled (${key})` }],
            skipped: true,
          };
        }
        return pass.run(o);
      },
    };
  }

  return {
    dbName,
    COLLECTION,
    connect,
    close,
    init,
    getDoc,
    getEffective,
    setPasses,
    wrapPass,
  };
}

module.exports = {
  createPassPrefsStore,
  COLLECTION,
  PASS_KEYS,
  // Pure functions, exported for tests:
  ceilingFromConfig,
  effective,
  clampToCeiling,
  judgeCeilingFor,
};
