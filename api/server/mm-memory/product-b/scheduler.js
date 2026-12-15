'use strict';
// scheduler.js — the nightly in-container ingestion schedule (handover
// 2026-12, Part B). Locked decision: "nightly inside the container"; NO
// launchd/cron on the host. Mechanism: a small in-process setInterval started
// when the MM module initialises and memory.mm.enabled is true.
//
// Config: memory.mm.ingest.intervalHours (number, default 24). Documented
// choice: intervalHours over a cron expression — one lever, no parser, and
// "nightly" is the only cadence the locked decision names.
//
// The timer is unref'd: it never holds the process open on its own.

let timer = null;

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

function stopIngestionScheduler() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  return { stopped: true };
}

module.exports = { startIngestionScheduler, stopIngestionScheduler };
