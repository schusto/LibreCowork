'use strict';
// scheduler.js — the nightly in-container ingestion schedule (handover
// 2026-12, Part B). Locked decision: "nightly inside the container"; NO
// launchd/cron on the host. Mechanism: a small in-process setInterval started
// when the MM module initialises and memory.mm.enabled is true.
//
// Config: memory.mm.ingest.intervalHours (number, default 24). Documented
// choice: intervalHours over a cron expression — one lever, no parser, and
// "nightly" is the only cadence the locked decision names.
// MM-176 note: cadence does not widen the reader window. Each tick reads at
// most memory.mm.ingest.convLimit conversations sorted {updatedAt:-1}; below
// convLimit >= total non-archived conversations the tail of any long history
// stays outside every pass, however many nights run (window semantics live in
// ingest.js readConversations, not here).
//
// MM-138 (nightly relink, docs/design/2026-12-18-mm-129-nightly-relink-
// design.md, Erik ruling 2026-12-18): a SECOND timer for the standalone
// relink pass, driven by memory.mm.relinkIntervalHours — a SEPARATE knob
// (not ingest.intervalHours: different cost profiles, binding ruling).
// The timer is INERT unless the knob is present and positive: the relink
// schedule is opt-in through Erik's yaml, so shipping this code changes no
// behaviour until the knob is set. The two ticks are guarded against
// overlap by an in-process `running` flag (design doc §3 Option A risk
// note): a tick skips (and logs) when the other run holds the guard.
//
// The timer is unref'd: it never holds the process open on its own.

let timer = null;
let relinkTimer = null;

function startIngestionScheduler({ appConfig, runPass, log }) {
  if (timer) return { started: false, reason: 'scheduler already running' };
  const mm = appConfig && appConfig.memory && appConfig.memory.mm;
  if (!mm || mm.enabled !== true)
    return { started: false, reason: 'memory.mm.enabled is not true' };
  const ingestCfg = mm.ingest && typeof mm.ingest === 'object' ? mm.ingest : {};
  if (ingestCfg.enabled === false)
    return { started: false, reason: 'memory.mm.ingest.enabled is false' };

  const raw = ingestCfg.intervalHours;
  const hours = Number.isFinite(raw) && raw > 0 ? raw : 24;

  const tick = async () => {
    const started = Date.now();
    try {
      const result = await runPass({}); // no userId/userIds: every user with conversations
      const msg =
        `[mm-ingest] scheduled pass done in ${Date.now() - started}ms: ` +
        `users=${result.users.length} proposals=${result.proposals} persisted=${result.persisted} ` +
        `failedRows=${result.failedRows} pointers=${result.conversationsProcessed}`;
      if (typeof log === 'function') log(msg);
      else console.log(msg);
    } catch (e) {
      const msg = `[mm-ingest] scheduled pass failed: ${e && e.message}`;
      if (typeof log === 'function') log(msg);
      else console.error(msg);
    }
  };

  timer = setInterval(tick, hours * 3600 * 1000);
  if (typeof timer.unref === 'function') timer.unref();
  return { started: true, intervalHours: hours };
}

/**
 * MM-138: start the relink timer. INERT unless
 * memory.mm.relinkIntervalHours is a finite positive number: with no knob
 * the function records the reason and starts nothing (the shipped default
 * behaviour is unchanged until Erik sets the yaml knob). runPass here is
 * the loop's runLinkPassOnly (the standalone link pass + surgical
 * republish); an optional shared `running` guard object (the same one the
 * ingest timer can be given) prevents the two ticks from overlapping.
 */
function startRelinkScheduler({ appConfig, runPass, log, running } = {}) {
  if (relinkTimer) return { started: false, reason: 'relink scheduler already running' };
  const mm = appConfig && appConfig.memory && appConfig.memory.mm;
  if (!mm || mm.enabled !== true)
    return { started: false, reason: 'memory.mm.enabled is not true' };
  const raw = mm.relinkIntervalHours;
  const hours = Number.isFinite(raw) && raw > 0 ? raw : null;
  if (hours === null)
    return {
      started: false,
      reason:
        'memory.mm.relinkIntervalHours is not set (inert until the yaml knob is applied; ' +
        'the manual surface is mm-admin.js link-run)',
    };

  const guard = running || { current: false };
  const tick = async () => {
    if (guard.current) {
      const msg = '[mm-relink] scheduled pass skipped: another MM run is in flight';
      if (typeof log === 'function') log(msg);
      else console.log(msg);
      return;
    }
    guard.current = true;
    const started = Date.now();
    try {
      const result = await runPass({});
      const lg = Array.isArray(result && result.linkGrowth) ? result.linkGrowth : [];
      const judged = lg.reduce((n, e) => n + ((e && e.link && e.link.judged) || 0), 0);
      const appended = lg.reduce((n, e) => n + ((e && e.link && e.link.appended) || 0), 0);
      const exhausted = lg.some((e) => e && e.link && e.link.budgetExhausted);
      const msg =
        `[mm-relink] scheduled pass done in ${Date.now() - started}ms: ` +
        `users=${lg.length} judged=${judged} appended=${appended} ` +
        `republished=${(result && result.republished && result.republished.ok) || 0}` +
        (exhausted ? ' budgetExhausted=true (resumes next run at the next undecided pair)' : '');
      if (typeof log === 'function') log(msg);
      else console.log(msg);
    } catch (e) {
      const msg = `[mm-relink] scheduled pass failed: ${e && e.message}`;
      if (typeof log === 'function') log(msg);
      else console.error(msg);
    } finally {
      guard.current = false;
    }
  };

  relinkTimer = setInterval(tick, hours * 3600 * 1000);
  if (typeof relinkTimer.unref === 'function') relinkTimer.unref();
  return { started: true, intervalHours: hours };
}

function stopIngestionScheduler() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  if (relinkTimer) {
    clearInterval(relinkTimer);
    relinkTimer = null;
  }
  return { stopped: true };
}

module.exports = { startIngestionScheduler, startRelinkScheduler, stopIngestionScheduler };
