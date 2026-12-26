'use strict';
// merge-arbitration.js — MM-175 S4, carrier of owner ruling M-R3 (expanded
// 2026-12-26: "Implement merge arbitration order, as well"). Two mechanisms
// write kind:'alias' rows:
//   mergeDuplicateEntities (product-b/merge.js)     EVIDENCE-based: page
//     identity >= 0.90 AND a lesson pair >= 0.70 (embedding mode; keyword
//     mode = strict token-overlap fallback, visible in summary.mode).
//   createAliasMerge       (product-b/alias-merge.js) HEURISTIC: normalized
//     subject equality + low source counts.
// Before this module their only arbitration was nightly wire ORDER (alias
// FIRST — the weaker trigger proposing before the stronger), plus incidental
// safety: both writers share the aliasRowId('alias', lo, hi) id formula and
// the lexicographic resolver direction, so a racing proposal for the same
// unordered pair dedupes at store.appendRow — but the stored 'why' came from
// whichever ran first, i.e. the WEAKER evidence stamped the record, and the
// heuristic could pre-decide pairs the evidence mechanism would have judged
// with full cosine math. This module makes precedence explicit, ordered, and
// attributable.
//
// ARBITRATION CONTRACT (the ruling, encoded):
//   1. ORDER: entityMerge (evidence) runs FIRST; aliasMerge (heuristic) runs
//      SECOND against FRESH state (both passes list rows/pages at run start;
//      the recorder below mirrors pass 1's appends into pass 2's reads).
//      Consequence: every pair the strong mechanism decides carries the
//      strong 'why'; the heuristic's own negative-memory filter then refuses
//      to re-propose those pairs.
//   2. ATTRIBUTION: summary.pairs maps every newly appended alias row to
//      { pair, proposer: 'entity'|'alias', id, why } read off the row's 'why'
//      marker. Unknown markers attribute to 'unknown-this-run', never silent.
//   3. CAPTURE-THEN-FLUSH: BOTH modes run the passes against an in-memory
//      recording wrapper (zero direct mutation during decision); dryRun stops
//      there, apply flushes the recorded rows to the live store in ruled
//      order. Content-derived ids make the flush replay-safe (appendRow
//      dedupes on (userId, id)).
//   4. NIGHTLY PARITY: ingest-loop now wires entity BEFORE alias (same
//      ruling); both passes stay DEFAULT OFF, so no unattended behavior
//      changes. This module is the operator surface either way.
//
// Pure orchestration: no new write primitives, no db access of its own. The
// recording wrapper exposes exactly the three surfaces both writers use
// (listRows/listPages/appendRow); neither writer touches pages directly.

function isRecordingStore(store) {
  return Boolean(store && store.__mmArbitrationRecorder === true);
}

/** Wrap a store so appendRow RECORDS instead of writing; listRows mirrors the
 *  recorded appends so later passes consume exactly what earlier passes WOULD
 *  have written. Replay-safe: a repeat of a recorded id returns the existing
 *  record without duplicating it (mirrors store.appendRow dedupe semantics). */
function createCapturingStore(store) {
  const appended = [];
  const byId = new Map();
  return {
    __mmArbitrationRecorder: true,
    appended,
    async listRows(...args) {
      const base = await store.listRows(...args);
      return [...base, ...appended];
    },
    async listPages(...args) {
      return store.listPages(...args);
    },
    async appendRow(userId, row) {
      if (row && row.id && byId.has(row.id)) return byId.get(row.id); // replay
      const doc = Object.assign({}, row);
      appended.push(doc);
      if (row && row.id) byId.set(row.id, doc);
      return doc;
    },
  };
}

/** Origin marker read off the row's own 'why' (the audit trail IS the
 *  attribution; no extra bookkeeping rows). Markers come from merge.js and
 *  alias-merge.js respectively. */
function proposerOf(row) {
  const why = String((row && row.why) || '');
  if (/duplicate collaboration page/.test(why)) return 'entity';
  if (/same subject/.test(why)) return 'alias';
  return 'unknown-this-run';
}

/**
 * runArbitratedMerge({ userId, store, entityDeps?, aliasDeps?, dryRun? })
 *  -> { dryRun, entity: <merge.js summary>, alias: <alias-merge summary>,
 *       pairs: [{pair, proposer, id, why}], flushed: [ids], notes: [] }
 * entityDeps: { runner? , embedder? } — runner overrides the real pass
 * (tests); embedder feeds mergeDuplicateEntities (absent => keyword mode,
 * conservative and VISIBLE via entity.summary.mode).
 * aliasDeps: { runner? }.
 */
async function runArbitratedMerge(opts = {}) {
  const o = opts;
  const dryRun = o.dryRun === true;
  const notes = [];
  if (!o.userId) throw new Error('merge-arbitration: userId is required');
  if (!o.store) throw new Error('merge-arbitration: a store is required');

  const rec = createCapturingStore(o.store);
  // Test seam ONLY: lets orchestration tests inject runners that drive the
  // exact recorder instance this run created (order/mirror/attribution probes
  // without reaching through private closures). Production callers never read
  // it; both real passes receive `rec` as their store directly.
  module.exports.__lastRecorderForTests = rec;

  // Pass 1 — the strong evidence mechanism (ruled first).
  const mergeMod = require(require('path').resolve(__dirname, 'merge.js'));
  const entityDeps = o.entityDeps || {};
  const entityRunner =
    entityDeps.runner ||
    (() => ({
      runPass: (a) =>
        mergeMod.mergeDuplicateEntities({
          store: rec,
          userId: a.userId,
          embedder: entityDeps.embedder,
        }),
    }))();
  const entitySummary = await entityRunner.runPass({ userId: o.userId });

  // Pass 2 — the subject heuristic, against FRESH state: its listRows sees
  // pass 1's recorded appends (negative memory consumes them).
  const aliasMod = require(require('path').resolve(__dirname, 'alias-merge.js'));
  const aliasRunner =
    (o.aliasDeps && o.aliasDeps.runner) || aliasMod.createAliasMerge({ store: rec });
  const aliasSummary = await aliasRunner.runPass({ userId: o.userId });

  const pairs = [];
  for (const row of rec.appended) {
    if (!row || row.kind !== 'alias') continue;
    pairs.push({
      pair: [row.old, row.new].sort().join('|'),
      proposer: proposerOf(row),
      id: row.id,
      why: row.why,
    });
  }

  const flushed = [];
  if (!dryRun) {
    for (const row of rec.appended) {
      await o.store.appendRow(o.userId, row);
      flushed.push(row.id);
    }
    notes.push(`flushed ${flushed.length} recorded rows to the live store in ruled order`);
  } else {
    notes.push('dry-run: zero writes; decisions replay byte-exactly (content-derived ids)');
  }

  return { dryRun, entity: entitySummary, alias: aliasSummary, pairs, flushed, notes };
}

module.exports = { runArbitratedMerge, createCapturingStore, isRecordingStore, proposerOf };
