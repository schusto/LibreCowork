// mmFreeze.js — the process-global MM freeze check shared by the integration
// points (agent chat flow, /api/memories routes). C1/C2 of the 2026-12-13
// code review: the freeze must fire wherever an upstream memory write happens,
// not only on the user-managed CRUD routes.
//
// Design: a process-global flag set at server startup (index.js) from the
// loaded app config, plus a per-request re-check from req.config so a config
// reload is honoured without a restart. The flag is NOT per-user: enabling MM
// freezes upstream writes for the whole deployment (coexistence.js header).
'use strict';

let mmEnabledProcessGlobal = false;
let _loggerWarned = false;

function log(...args) {
  try {
    // Prefer the host logger when present; console is the fallback so this
    // module never hard-fails in a bare test context.
    const { logger } = require('@librechat/data-schemas');
    logger.info(...args);
  } catch (_e) {
    console.log(...args);
  }
}

/** Called once at server startup (index.js) with the loaded app config. */
function setMmFreezeFromConfig(appConfig) {
  const mm = appConfig && appConfig.memory && appConfig.memory.mm;
  mmEnabledProcessGlobal = !!(mm && mm.enabled === true);
  log(
    `[mm-freeze] upstream memory writes ${mmEnabledProcessGlobal ? 'FROZEN (MM_ACTIVE)' : 'active (MM off)'}`,
  );
}

function isMmFreezeActive() {
  return mmEnabledProcessGlobal;
}

/** Test seam: force the flag without a config load. */
function setMmFreezeForTests(value) {
  mmEnabledProcessGlobal = value === true;
}

/**
 * wrapUpstreamMemoryWrite(fn, req, site) — wraps an upstream memory write
 * function (db.setMemory / db.deleteMemory shape). While the MM freeze is
 * active, every call rejects with an MM_ACTIVE error before fn is invoked.
 * Reads are never wrapped: upstream memory stays readable (coexistence
 * doctrine). With MM off this is a pass-through (one boolean check).
 */
function wrapUpstreamMemoryWrite(fn, req, site) {
  if (typeof fn !== 'function') return fn;
  return async function mmFrozenUpstreamWrite(...args) {
    const reqMm = req && req.config && req.config.memory && req.config.memory.mm;
    const frozen = mmEnabledProcessGlobal || !!(reqMm && reqMm.enabled === true);
    if (frozen) {
      const err = new Error(
        `MM_ACTIVE: upstream memory writes are frozen while the MM memory module is enabled (${site || 'upstream'}); ` +
          'the MM store is the source of truth. Upstream reads remain allowed.',
      );
      err.code = 'MM_ACTIVE';
      throw err;
    }
    return fn(...args);
  };
}

module.exports = {
  setMmFreezeFromConfig,
  isMmFreezeActive,
  setMmFreezeForTests,
  wrapUpstreamMemoryWrite,
};
