// coexistence.js — the coexistence switch + upstream-memory write freeze
// (MM card B4, docs/design/mm-product-b-memory-pr.md §3, mm-overview.md §2
// decision 10, §4 M1(f)).
//
// LOCKED SEMANTICS: MM code exists alongside upstream memory; the switch
// turns it on; enabling MM FREEZES upstream memory writes (upstream stays
// READABLE, no drift, no contradiction). Silent coexistence of two active
// memory systems is the forbidden state.
//
// DESIGN DECISION — the switch is PROCESS-GLOBAL, not per-user. Enabling MM
// freezes upstream writes for the whole deployment; a per-user freeze would
// leave two active memory systems for every other user, which is exactly the
// forbidden state. The state shape carries no userId, and the audit log has
// no userId dimension. (Stated here and tested in tests/test-coexistence.js.)
//
// This module is a WRAPPER/GUARD: the B8 transplant interposes it at the live
// write sites (see FREEZE-SEMANTICS.md for the discovered entry points).
// Nothing in mcp/memory/ is modified by this card.
'use strict';

const LOG_COLLECTION = 'mm_coexistence_log';

// Write methods a Mongo-collection-shaped object can carry. The guard copies
// exactly these and wraps them; reads are never wrapped.
const WRITE_METHODS = [
  'insertOne',
  'insertMany',
  'updateOne',
  'updateMany',
  'deleteOne',
  'deleteMany',
  'replaceOne',
  'bulkWrite',
];

// Read methods pass through untouched (upstream stays readable).
const _READ_METHODS = ['findOne', 'find', 'countDocuments', 'estimatedDocumentCount', 'aggregate'];

function mmActiveError(site, frozenAt) {
  const err = new Error(
    `MM_ACTIVE: upstream memory writes are frozen (${site || 'upstream'}); ` +
      `MM store is the source of truth since ${new Date(frozenAt).toISOString()}. ` +
      `Upstream reads remain allowed.`,
  );
  err.code = 'MM_ACTIVE';
  err.frozenAt = frozenAt;
  return err;
}

function dualWriteError(hits) {
  const detail = hits
    .map((h) => `${h.site || 'unknown site'} @ ${new Date(h.at).toISOString()}`)
    .join('; ');
  const err = new Error(
    `MM_ACTIVE: dual-write detected — two active memory systems is the ` +
      `forbidden state. Upstream write activity newer than the freeze: ${detail}.`,
  );
  err.code = 'MM_ACTIVE';
  return err;
}

/**
 * createCoexistenceSwitch({ mmStore, dbRef?, mongoClient?, dbName?, config? })
 *
 *   mmStore      — product-b store (createStore); required.
 *   dbRef        — the Mongo Db the audit log lives in, normally
 *                  client.db(mmStore.dbName). Required unless
 *                  mongoClient + dbName are given. No silent fallback.
 *   config:
 *     mmEnabled        — boolean, librechat.yaml-style flag (injectable).
 *                        Default FALSE: the safe default is MM off, upstream
 *                        active.
 *     upstreamWriteProbe — async () => [{ at: Date, site?: string }]. Injectable
 *                        probe used by assertNoDualWrite() to detect upstream
 *                        write activity newer than frozenAt.
 *     now              — () => Date, injectable clock (tests).
 *     by               — default actor recorded in the audit log.
 */
function createCoexistenceSwitch(opts) {
  const options = opts || {};
  const config = options.config || {};

  // mmStore is required unless the caller only needs the freeze primitives
  // (assertNotFrozen/wrapUpstreamWriter/assertNoDualWrite) without the audit
  // log; the startup dual-write check runs before any store connection exists.
  if (!options.mmStore && !options.allowNoStore) {
    throw new Error('coexistence: mmStore is required');
  }

  const now = config.now || (() => new Date());
  let writeProbe = config.upstreamWriteProbe || null;

  // ── state ────────────────────────────────────────────────────────────────
  // Global by design (see header). mmEnabled starts from config; the FIRST
  // enable stamps frozenAt, which is then MONOTONIC: a temporary disable and
  // re-enable never erases the freeze history.
  let mmEnabled = config.mmEnabled === true;
  let frozenAt = mmEnabled ? now() : null;
  let _logReady = false;

  // MM-85: outcome of the LAST assertNoDualWrite() probe, surfaced read-only
  // via readCoexistenceState().dualWrite. Honest by construction: checked
  // stays false when the probe could not run (no probe configured, or the
  // probe errored — fail-open), so absence of a detection is never presented
  // as proof of no dual-write.
  let lastDualWriteCheck = {
    checked: false,
    detected: false,
    note: 'no check has run yet',
  };

  // mm_coexistence_log lives in the MM store's database. The store's
  // collection() hatch is deliberately restricted to the two MM collections,
  // so the switch is given a db handle at construction: dbRef (a Mongo Db
  // object, e.g. client.db(store.dbName)) or mongoClient + dbName. There is
  // no silent fallback: writing the audit trail somewhere the caller did not
  // name would be exactly the kind of surprise this module exists to prevent.
  let auditDb = null;
  if (options.allowNoStore && !options.dbRef && !options.mongoClient) {
    // no audit log in this mode; recordFlip would throw — callers must not flip
  } else if (options.dbRef) {
    auditDb = options.dbRef;
  } else if (options.mongoClient && options.dbName) {
    auditDb = options.mongoClient.db(options.dbName);
  } else if (!options.allowNoStore) {
    throw new Error(
      'coexistence: the audit log needs an explicit db handle — ' +
        'pass dbRef (client.db(store.dbName)) or mongoClient + dbName',
    );
  }

  function auditCollection() {
    return auditDb.collection(LOG_COLLECTION);
  }

  async function recordFlip(next, meta) {
    const entry = { at: now(), mmEnabled: next };
    if (meta && meta.by) entry.by = String(meta.by);
    const col = auditCollection();
    await col.insertOne(entry);
    _logReady = true;
    return entry;
  }

  // ── public surface ───────────────────────────────────────────────────────

  /**
   * setMmEnabled(next, { by? }) — flip the switch. Flipping to true stamps
   * frozenAt (first freeze wins); flipping to false keeps frozenAt in the
   * state (history preserved) but re-arms upstream writes. Every flip is
   * recorded in mm_coexistence_log { at, mmEnabled, by? }.
   */
  async function setMmEnabled(next, meta) {
    const value = next === true;
    mmEnabled = value;
    if (value && !frozenAt) frozenAt = now();
    await recordFlip(value, meta);
    return readCoexistenceState();
  }

  /**
   * readCoexistenceState({ userId? }?) — userId is accepted and IGNORED:
   * the state is global. Returns { mmEnabled, frozenAt?, upstreamReadable,
   * dualWrite }. frozenAt is reported even while disabled (monotonic
   * history). dualWrite is the last assertNoDualWrite() outcome
   * { checked, detected, checkedAt?, note? } (MM-85); read-only, no effect
   * on the guards.
   */
  async function readCoexistenceState(_query) {
    const state = { mmEnabled, upstreamReadable: true, dualWrite: { ...lastDualWriteCheck } };
    if (frozenAt) state.frozenAt = frozenAt;
    return state;
  }

  /** True when upstream writes must be rejected right now. */
  function isFrozen() {
    return mmEnabled;
  }

  function assertNotFrozen(site) {
    if (mmEnabled) throw mmActiveError(site, frozenAt);
  }

  /**
   * wrapUpstreamWriter(fn, { site? }) — function-level guard. The switch
   * state is checked at CALL time, not wrap time: the flag can flip mid-run.
   * While frozen, every call throws MM_ACTIVE before fn is invoked.
   */
  function wrapUpstreamWriter(fn, meta) {
    if (typeof fn !== 'function')
      throw new Error('coexistence: wrapUpstreamWriter needs a function');
    const site = (meta && meta.site) || 'upstream-write';
    return async function guardedUpstreamWrite(...args) {
      assertNotFrozen(site);
      return fn.apply(this, args);
    };
  }

  /**
   * wrapUpstreamReader(fn) — reads are never frozen; wrapped for symmetry
   * and so call sites read uniformly. Always passes through.
   */
  function wrapUpstreamReader(fn) {
    if (typeof fn !== 'function')
      throw new Error('coexistence: wrapUpstreamReader needs a function');
    return async function guardedUpstreamRead(...args) {
      return fn.apply(this, args);
    };
  }

  /**
   * guardMongoCollectionWrite(collection, { collectionName?, site?, guard? }) —
   * collection-level guard for live write paths that hold a Mongo collection
   * handle. Returns a copy whose WRITE methods are guarded (call-time check)
   * and whose READ methods pass through. The original collection object is
   * never mutated.
   *
   * `guard` (optional): an explicit predicate (collectionName) => boolean.
   * When given, only collections it returns true for are guarded; others
   * pass through untouched. Default: every collection handed to this helper
   * is guarded (the caller decides which collections are upstream memory —
   * the helper never guesses by name).
   */
  function guardMongoCollectionWrite(collection, meta) {
    if (!collection || typeof collection !== 'object') {
      throw new Error('coexistence: guardMongoCollectionWrite needs a collection object');
    }
    const name = (meta && meta.collectionName) || collection.collectionName || 'unknown';
    const site = (meta && meta.site) || `mongo:${name}`;
    const guard = meta && typeof meta.guard === 'function' ? meta.guard : null;
    if (guard && !guard(name)) return collection; // not an upstream write target
    // Driver collections expose their methods on the PROTOTYPE, not as own
    // properties — enumerate the prototype chain, not Object.keys().
    const guarded = Object.create(null);
    const seen = new Set();
    let proto = collection;
    while (proto && proto !== Object.prototype) {
      for (const key of Object.getOwnPropertyNames(proto)) {
        if (seen.has(key) || key === 'constructor') continue;
        seen.add(key);
        let value;
        try {
          value = collection[key];
        } catch (_) {
          continue;
        } // driver getters
        if (typeof value !== 'function') {
          guarded[key] = value;
          continue;
        }
        if (WRITE_METHODS.includes(key)) {
          guarded[key] = async function guardedCollectionWrite(...args) {
            assertNotFrozen(site);
            return value.apply(collection, args);
          };
        } else {
          guarded[key] = value.bind(collection); // reads and everything else
        }
      }
      proto = Object.getPrototypeOf(proto);
    }
    return guarded;
  }

  /**
   * assertNoDualWrite() — called by the B8 transplant at startup. While MM is
   * active, the injectable write probe reports upstream write activity
   * timestamps; anything NEWER than frozenAt means two systems wrote after
   * the freeze: throw. With MM off there is nothing frozen, so it passes.
   *
   * MM-85: every outcome is recorded in lastDualWriteCheck and surfaced via
   * readCoexistenceState().dualWrite. The probe is FAIL-OPEN: no probe
   * configured, or any probe error, records checked=false with a plain note
   * and does NOT throw — absence of a detection is not proof of no
   * dual-write, and a probe failure must not block startup.
   */
  async function assertNoDualWrite() {
    if (!mmEnabled) return { ok: true, frozen: false };
    const checkedAt = now();
    if (!writeProbe) {
      lastDualWriteCheck = {
        checked: false,
        detected: false,
        checkedAt,
        note: 'probe unavailable: no upstream write probe configured (no upstream URI)',
      };
      return { ok: true, frozen: true, frozenAt, failOpen: true };
    }
    let reported;
    try {
      reported = (await writeProbe()) || [];
    } catch (e) {
      lastDualWriteCheck = {
        checked: false,
        detected: false,
        checkedAt,
        note: `probe error: ${(e && e.message) || String(e)}`,
      };
      return { ok: true, frozen: true, frozenAt, failOpen: true };
    }
    const hits = [];
    for (const h of reported) {
      if (h && h.at && new Date(h.at).getTime() > new Date(frozenAt).getTime()) hits.push(h);
    }
    if (hits.length) {
      lastDualWriteCheck = { checked: true, detected: true, checkedAt };
      throw dualWriteError(hits);
    }
    lastDualWriteCheck = { checked: true, detected: false, checkedAt };
    return { ok: true, frozen: true, frozenAt };
  }

  /** Inject/replace the write probe after construction (tests, wiring). */
  function setWriteProbe(fn) {
    writeProbe = typeof fn === 'function' ? fn : null;
  }

  /** Audit-log history (read side of the flip trail). */
  async function listFlipLog() {
    return auditCollection().find({}).sort({ at: 1 }).toArray();
  }

  return {
    setMmEnabled,
    readCoexistenceState,
    isFrozen,
    assertNotFrozen,
    wrapUpstreamWriter,
    wrapUpstreamReader,
    guardMongoCollectionWrite,
    assertNoDualWrite,
    setWriteProbe,
    listFlipLog,
    LOG_COLLECTION,
  };
}

module.exports = { createCoexistenceSwitch, LOG_COLLECTION };
