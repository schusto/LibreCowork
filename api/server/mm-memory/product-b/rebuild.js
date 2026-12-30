'use strict';
// rebuild.js — MM card BE-7 / MM-45: admin-gated, cost-estimated REBUILD.
//
// Semantics: re-run ingestion over a user's PAST conversations under the
// CURRENT effective prompts. "Rebuild" is deliberate: the run ignores the
// per-conversation ingestion pointers (reads the FULL history), but writes
// through the SAME memo/ledger path as the nightly loop:
//   - verdicts memoise in the model layer keyed by (tier + shaped input +
//     prompt hash), so unchanged prompts over unchanged transcripts are
//     cache hits: zero new model calls;
//   - ledger rows keep the deterministic (conversationId, lesson) ids and
//     store.appendRow is idempotent by (userId, id): replayed rows are
//     no-ops, never duplicates;
//   - pointers are re-stamped to the latest ingested message time per
//     conversation (advancePointers), so state stays consistent with a
//     full reprocess.
//
// CHOICE (documented, card BE-7): estimate is a MODE of this one endpoint
// (POST /rebuild with { mode: "estimate" }), not a separate path. Reasons:
// the estimate and the run must share one user-resolution and one
// conversation-scanning code path, or the estimate silently drifts from
// what the run would do; the sibling /backfill/estimate split exists only
// because its run half was never implemented. One endpoint, one scan,
// estimate mode stops before any model call.
//
// MEMO KEY FINDING (card BE-7, correctness audit): the model layer's memo
// key ALREADY includes the effective prompt identity when the caller
// supplies one (core/model.js memoKey: tier + shaped input + promptHash).
// The gap was on the CALLER side: ingest.js proposeLessons (the extraction
// pass) called modelLayer.call('extraction', { input, userId }) with NO
// promptHash, so an extraction-prompt revision changed nothing in the key
// and a rebuilt extraction could silently return the OLD prompt's memoised
// verdict. Fixed here: the rebuild's extraction pass resolves the per-user
// 'memory-extraction' prompt hash per run and passes it (the two BE-2
// passes already did). The fix is backward compatible: the model layer's
// key construction with a promptHash is unchanged for callers that pass
// none.
//
// NO PERSONAL CONTENT (C8): this module contains no prompt text, only
// plumbing; prompt texts live in the prompt store / prompts/*.txt.

// Typical token sizes for the estimate (deterministic constants, same
// discipline as the backfill-estimate route handler: configurable numbers,
// not learned). One extraction call per conversation; the double-loop and
// personal-learning passes each get one call per conversation with a
// substantive user turn.
const TYPICAL_TOKENS = Object.freeze({
  extraction_input: 1200,
  extraction_output: 300,
  pass_input: 800,
  pass_output: 200,
});

/**
 * createRebuild({ store, modelLayer, ingestAdapter, promptStore,
 *                  ingestLoop, passes })
 *
 *   store         — product-b store (appendRow).
 *   modelLayer    — core model layer (meter + memo cache + call).
 *   ingestAdapter — product-b ingest adapter (readConversations, pointers).
 *   promptStore   — prompt store (prompt identity hashes).
 *   ingestLoop    — the ingestion loop; its proposalToRow is the shared
 *                   persistence shaper (same rows the nightly produces).
 *   passes        — optional { agentImprovementPass, personalLearningPass,
 *                   runDistillSubPass } so the rebuild re-runs the SAME
 *                   pass objects the nightly loop runs.
 */
function createRebuild(deps = {}) {
  const { store, modelLayer, ingestAdapter, promptStore, ingestLoop, passes } = deps;
  // The rebuild must produce the SAME graph state as the nightly.
  // linkGrowth/aliasMerge ride in `passes` (the same object the nightly's
  // loop reads its toggles from); the pass factories are optional
  // injections, created lazily below.

  if (!ingestAdapter || typeof ingestAdapter.readConversations !== 'function') {
    throw new Error('rebuild: ingestAdapter with readConversations is required');
  }
  if (!promptStore || typeof promptStore.promptHash !== 'function') {
    throw new Error('rebuild: promptStore with promptHash is required');
  }
  if (!ingestLoop || typeof ingestLoop.proposalToRow !== 'function') {
    throw new Error('rebuild: ingestLoop with proposalToRow is required');
  }

  // Per-user prompt hashes for THIS run/estimate. Resolved per run from the
  // prompt store; never cached across runs (see NO-REBUILD.md).
  async function promptHashesFor(userId) {
    const out = {};
    for (const slot of ['memory-extraction', 'agent-improvement', 'personal-learning']) {
      out[slot] = await promptStore.promptHash(userId, slot);
    }
    return out;
  }

  /**
   * readFullHistory(userId) — the user's PAST conversations, pointers
   * IGNORED (the rebuild reads everything; the nightly gap-covering read is
   * untouched). Same adapter read, usePointers: false.
   */
  async function readFullHistory(userId) {
    if (typeof userId !== 'string' || !userId) throw new Error('rebuild: userId is required');
    return ingestAdapter.readConversations({ userId, usePointers: false });
  }

  /** Group normalized turns by conversationId (insertion order). */
  function groupByConv(turns) {
    const byConv = new Map();
    for (const t of turns) {
      if (!byConv.has(t.conversationId)) byConv.set(t.conversationId, []);
      byConv.get(t.conversationId).push(t);
    }
    return byConv;
  }

  /** The extraction pass's deterministic shaping (ingest.js proposeLessons). */
  function shapeExtraction(convTurns) {
    return convTurns
      .map(
        (t) =>
          `[${t.role === 'user' ? 'User' : 'Agent'}]: ${String(t.content).replace(/\s+/g, ' ').trim()}`,
      )
      .join('\n');
  }

  /**
   * planFor(userId) — the deterministic rebuild plan for one user:
   * conversations, per-pass call counts, memoised-vs-new accounting,
   * token estimate. No model call is made; the memo probe uses the model
   * layer's own key construction (memoKey) against its cache. A cache that
   * cannot be probed degrades to "miss": the estimate then over-counts,
   * never under-counts (honest worst case).
   */
  async function planFor(userId) {
    const turns = await readFullHistory(userId);
    const byConv = groupByConv(turns);
    const hashes = await promptHashesFor(userId);
    const signalFilter = ingestAdapter._signalFilter;
    const { _passSignalFilter: passFilter } = require('./ingest-passes.js');
    const { memoKey } = require('../core/model.js');

    const plan = {
      userId,
      conversations: byConv.size,
      extraction: { calls: 0, memoHits: 0, memoMisses: 0 },
      passes: {
        agentImprovement: { calls: 0, memoHits: 0, memoMisses: 0 },
        personalLearning: { calls: 0, memoHits: 0, memoMisses: 0 },
      },
      estimated_new_calls: 0,
      estimated_tokens: { input: 0, output: 0, total: 0 },
      assumptions: Object.assign({}, TYPICAL_TOKENS),
    };

    async function probe(tier, input, promptHash, bucket, tokens) {
      bucket.calls++;
      let hit = false;
      if (modelLayer && modelLayer.cache && typeof modelLayer.cache.get === 'function') {
        try {
          const shaped =
            typeof modelLayer.shapeInput === 'function' ? modelLayer.shapeInput(input) : input;
          const key = memoKey(tier, shaped, promptHash);
          const v = await modelLayer.cache.get(key);
          hit = !!(v && typeof v === 'object' && v.verdict);
        } catch (_) {
          hit = false;
        }
      }
      if (hit) {
        bucket.memoHits++;
        return;
      }
      bucket.memoMisses++;
      plan.estimated_new_calls++;
      plan.estimated_tokens.input += tokens.input;
      plan.estimated_tokens.output += tokens.output;
      plan.estimated_tokens.total += tokens.input + tokens.output;
    }

    for (const [, convTurns] of byConv) {
      // Extraction pass: the adapter's deterministic signal filter decides.
      if (!signalFilter(convTurns).skip) {
        await probe(
          'extraction',
          shapeExtraction(convTurns),
          hashes['memory-extraction'],
          plan.extraction,
          { input: TYPICAL_TOKENS.extraction_input, output: TYPICAL_TOKENS.extraction_output },
        );
      }
      // The two BE-2 passes: minimal floor (substantive user turn), then one
      // call each. Moment extraction is per-moment in the real pass; the
      // estimate counts the per-pass floor call as the typical case
      // (documented assumption, over- or under-counts by the moment count).
      if (!passFilter(convTurns).skip) {
        const shaped = shapeExtraction(convTurns);
        await probe('moment', shaped, hashes['agent-improvement'], plan.passes.agentImprovement, {
          input: TYPICAL_TOKENS.pass_input,
          output: TYPICAL_TOKENS.pass_output,
        });
        await probe('personal', shaped, hashes['personal-learning'], plan.passes.personalLearning, {
          input: TYPICAL_TOKENS.pass_input,
          output: TYPICAL_TOKENS.pass_output,
        });
      }
    }
    return plan;
  }

  /**
   * estimate({ userId, scope? }) -> estimate payload. Read-only: no model
   * call, no write, no pointer movement. Scope "all" is resolved by the
   * caller into one plan per user (the route sums them).
   */
  async function estimate(opts = {}) {
    const plan = await planFor(opts.userId);
    return {
      mode: 'estimate',
      scope: opts.scope === 'all' ? 'all' : 'user',
      plan,
      requires_confirmation: true,
      note:
        'POST /api/mm-memory/rebuild with { confirm: true } to execute. ' +
        'Memoised conversations (unchanged prompts over unchanged transcripts) cost zero new calls.',
    };
  }

  /**
   * run({ userId, userIds }) -> summary.
   *
   * Deliberate full reprocess: pointers ignored on the read, writes
   * idempotent via store.appendRow, verdicts memoised via the model layer,
   * pointers re-stamped through the adapter's own advancePointers.
   * Extraction runs with the per-user 'memory-extraction' prompt hash in
   * the memo key (BE-7 correctness fix).
   */
  async function run(opts = {}) {
    let users = [];
    if (Array.isArray(opts.userIds) && opts.userIds.length) users = opts.userIds.slice();
    else if (typeof opts.userId === 'string' && opts.userId) users = [opts.userId];
    else throw new Error('rebuild: userId (or userIds) is required');

    const passCfg = passes && typeof passes === 'object' ? passes : {};
    const aiPass = passCfg.agentImprovementPass || null;
    const plPass = passCfg.personalLearningPass || null;
    const distill = passCfg.runDistillSubPass || null;

    const summaries = [];
    for (const uid of [...new Set(users)]) {
      // 1) Full history, pointers ignored.
      const turns = await readFullHistory(uid);
      const hashes = await promptHashesFor(uid);
      const byConv = groupByConv(turns);
      const signalFilter = ingestAdapter._signalFilter;

      const userSummary = {
        userId: uid,
        conversations: byConv.size,
        proposals: 0,
        persisted: 0,
        failedRows: 0,
        pointersReStamped: 0,
      };
      const processed = new Set();

      // 2) Extraction pass with the prompt identity in the memo key:
      //    shaped exactly like ingest.js proposeLessons, then the model
      //    layer (memoised), then the loop's own row shaper + appendRow.
      for (const [convId, convTurns] of byConv) {
        if (signalFilter(convTurns).skip) {
          processed.add(convId);
          continue;
        }
        const firstTs =
          convTurns[0].createdAt instanceof Date
            ? convTurns[0].createdAt
            : new Date(convTurns[0].createdAt);
        const date = firstTs.toISOString().split('T')[0];
        const { verdict } = await modelLayer.call('extraction', {
          input: shapeExtraction(convTurns),
          userId: uid,
          promptHash: hashes['memory-extraction'],
        });
        const proposals =
          verdict && !verdict.disabled && !verdict.skipped && Array.isArray(verdict.proposals)
            ? verdict.proposals
            : [];
        let allOk = true;
        for (const p of proposals) {
          const row = ingestLoop.proposalToRow(typeof p === 'string' ? { lesson: p } : p, {
            source: { conversation_id: convId, date },
            batch_id: `rebuild-${convId}`,
          });
          if (!row) continue;
          userSummary.proposals++;
          try {
            await store.appendRow(uid, row);
            userSummary.persisted++;
          } catch (_e) {
            allOk = false;
            userSummary.failedRows++;
          }
        }
        if (allOk) processed.add(convId);
      }

      // 3) The BE-2 passes over the same FULL-history turns. The loop's
      //    runPass is NOT reused here: it reads gap-covering (pointers) and
      //    would double-persist extraction rows. The pass factories are the
      //    SAME objects the nightly loop runs, with the same persistence
      //    discipline (proposalToRow -> store.appendRow) and the same
      //    distill fold rule (>= 2 agent-improvement lessons).
      for (const [convId, convTurns] of byConv) {
        for (const [passName, pass] of [
          ['agentImprovement', aiPass],
          ['personalLearning', plPass],
        ]) {
          if (!pass) continue;
          try {
            const res = await pass.run({
              userId: uid,
              conversationId: convId,
              turns: convTurns,
              modelLayer,
            });
            let lessons = ((res && res.proposals) || []).map((p) => p.lesson);
            if (passName === 'agentImprovement' && lessons.length >= 2 && distill) {
              const folded = await distill({
                userId: uid,
                lessons,
                modelLayer,
                promptHash: hashes['agent-improvement'],
              });
              if (folded && Array.isArray(folded.lessons)) lessons = folded.lessons;
            }
            const kept = new Set(lessons);
            const firstTs = (convTurns[0] && convTurns[0].createdAt) || new Date();
            const date = (firstTs instanceof Date ? firstTs : new Date(firstTs))
              .toISOString()
              .split('T')[0];
            for (const p of (res && res.proposals) || []) {
              if (!kept.has(p.lesson)) continue; // folded away: not persisted
              const row = ingestLoop.proposalToRow(p, {
                source: { conversation_id: convId, date },
                batch_id: `rebuild-${passName}-${convId}`,
              });
              if (!row) continue;
              userSummary.proposals++;
              try {
                await store.appendRow(uid, row);
                userSummary.persisted++;
              } catch (_e) {
                userSummary.failedRows++;
                processed.delete(convId); // a failed row blocks the pointer re-stamp
              }
            }
          } catch (_e) {
            userSummary.failedRows++;
            processed.delete(convId);
          }
        }
      }

      // 4) Pointers: re-stamp every fully-processed conversation through
      //    the adapter's own advancePointers (same path as the nightly).
      if (processed.size) {
        const processedTurns = turns.filter((t) => processed.has(t.conversationId));
        await ingestAdapter.advancePointers(uid, processedTurns);
        userSummary.pointersReStamped = processed.size;
      }
      summaries.push(userSummary);
    }

    // The graph passes run in the same order and with the same toggle
    // discipline as the nightly (ingest-loop.js): link growth first (it
    // appends the link/cooccur rows), then alias merge (it
    // folds same-subject pages, which the projection then resolves). Both are
    // DEFAULT OFF; a disabled run records the reason and touches nothing. A
    // failure never fails the rebuild: it is recorded in the summary.
    // MM-112: the toggle accepts BOTH forms: boolean true (legacy) and the
    // object block (enabled key inside). Same discipline as ingest-loop.js.
    const linkGrowthEnabled = () => {
      if (passCfg && typeof passCfg.linkGrowth === 'boolean') return passCfg.linkGrowth;
      if (passCfg && passCfg.linkGrowth && typeof passCfg.linkGrowth === 'object')
        return passCfg.linkGrowth.enabled === true;
      return false;
    };
    const aliasMergeEnabled = () => {
      if (passCfg && typeof passCfg.aliasMerge === 'boolean') return passCfg.aliasMerge;
      return false;
    };
    // MM-161d: the entity-merge pass (port of the original's
    // mergeDuplicateEntities). Same toggle discipline as the nightly:
    // boolean true or an object block; DEFAULT OFF.
    const entityMergeEnabled = () => {
      if (passCfg && typeof passCfg.entityMerge === 'boolean') return passCfg.entityMerge;
      if (passCfg && passCfg.entityMerge && typeof passCfg.entityMerge === 'object')
        return passCfg.entityMerge.enabled === true;
      return false;
    };
    const summary = {
      status: 'done',
      mode: 'run',
      users: summaries,
      meter: modelLayer && modelLayer.meter ? modelLayer.meter.snapshot() : null,
      note:
        'Rebuild re-ran ingestion over full history under current effective prompts; ' +
        'memoised conversations cost zero new calls; ledger writes are idempotent.',
    };
    const uniqueUsers = [...new Set(users)];
    if (uniqueUsers.length && linkGrowthEnabled()) {
      summary.linkGrowth = [];
      for (const uid of uniqueUsers) {
        try {
          const { createLinkGrowth } = require('./link-growth.js');
          // MM-90: the judge's prompt-store slot rides through here too.
          // MM-112: the object-block knobs ride through the same block the
          // nightly loop reads (defaults live in link-growth.js).
          const lgTun =
            passCfg && passCfg.linkGrowth && typeof passCfg.linkGrowth === 'object'
              ? passCfg.linkGrowth
              : {};
          const g =
            passCfg.linkGrowthPass ||
            createLinkGrowth({
              store,
              modelLayer,
              promptStore,
              ...(Number.isFinite(lgTun.noiseThreshold)
                ? { noiseThreshold: lgTun.noiseThreshold }
                : {}),
              ...(Number.isFinite(lgTun.overlapMin) ? { overlapMin: lgTun.overlapMin } : {}),
              ...(Number.isFinite(lgTun.overlapMinRatio)
                ? { overlapMinRatio: lgTun.overlapMinRatio }
                : {}),
              ...(Number.isFinite(lgTun.perSlugCap) ? { perSlugCap: lgTun.perSlugCap } : {}),
              ...(Number.isFinite(lgTun.runBudget) ? { runBudget: lgTun.runBudget } : {}),
              ...(Number.isFinite(lgTun.candidateTopK)
                ? { candidateTopK: lgTun.candidateTopK }
                : {}),
              ...(Number.isFinite(lgTun.candidateThreshold)
                ? { candidateThreshold: lgTun.candidateThreshold }
                : {}),
              ...(Number.isFinite(lgTun.maxNewPerPage)
                ? { maxNewPerPage: lgTun.maxNewPerPage }
                : {}),
              ...(Number.isFinite(lgTun.preFilterMinRareTokens)
                ? { preFilterMinRareTokens: lgTun.preFilterMinRareTokens }
                : {}),
              ...(typeof lgTun.judgeEnabled === 'boolean'
                ? { judgeEnabled: lgTun.judgeEnabled }
                : {}),
            });
          const r = await g.runPass({ userId: uid });
          summary.linkGrowth.push({
            userId: uid,
            cooccur: r.cooccur,
            link: r.link,
            errors: r.errors,
          });
        } catch (e) {
          summary.linkGrowth.push({ userId: uid, error: e.message });
        }
      }
    } else if (uniqueUsers.length) {
      summary.linkGrowth = {
        enabled: false,
        reason: 'pass-disabled (default off; enable via memory.mm.ingest.passes.linkGrowth)',
      };
    }
    if (uniqueUsers.length && aliasMergeEnabled()) {
      summary.aliasMerge = [];
      for (const uid of uniqueUsers) {
        try {
          const { createAliasMerge } = require('./alias-merge.js');
          const m = passCfg.aliasMergePass || createAliasMerge({ store });
          const r = await m.runPass({ userId: uid });
          summary.aliasMerge.push({ userId: uid, ...r });
        } catch (e) {
          summary.aliasMerge.push({ userId: uid, error: e.message });
        }
      }
    } else if (uniqueUsers.length) {
      summary.aliasMerge = {
        enabled: false,
        reason: 'pass-disabled (default off; enable via memory.mm.ingest.passes.aliasMerge)',
      };
    }
    // MM-161d: the entity-merge pass over the rebuilt graph (all users).
    // Appends kind:"alias" rows; idempotent replays. Runs BEFORE the
    // republish step below so the touched pages re-project with the merge
    // already in the ledger. A failure never fails the rebuild: recorded
    // in summary.entityMerge.
    if (uniqueUsers.length && entityMergeEnabled()) {
      summary.entityMerge = [];
      for (const uid of uniqueUsers) {
        try {
          const { mergeDuplicateEntities } = require('./merge.js');
          // The rebuild has no loop-level embedder construction; the pass
          // degrades to its visible keyword mode when no embedder is
          // injected (never throws, never fabricates).
          const r = await mergeDuplicateEntities({
            store,
            userId: uid,
            embedder:
              (passCfg && passCfg.entityMerge && typeof passCfg.entityMerge === 'object'
                ? passCfg.entityMerge.embedder
                : null) || null,
          });
          summary.entityMerge.push({
            userId: uid,
            mode: r.mode,
            merged: r.merged,
            skipped: r.skipped,
            errors: r.errors,
          });
        } catch (e) {
          summary.entityMerge.push({ userId: uid, error: e.message });
        }
      }
    } else if (uniqueUsers.length) {
      summary.entityMerge = {
        enabled: false,
        reason: 'pass-disabled (default off; enable via passes.entityMerge)',
      };
    }

    // 5) Republish every page so see_also is DERIVED from the fresh ledger.
    //    The nightly relies on republish-on-resolve; the rebuild writes rows
    //    directly, so it must republish explicitly or the projections stay
    //    stale after a rebuild. Best-effort: a page that fails to republish
    //    is recorded, never fatal.
    if (
      uniqueUsers.length &&
      (linkGrowthEnabled() || aliasMergeEnabled() || entityMergeEnabled())
    ) {
      summary.republished = { ok: 0, failed: [] };
      for (const uid of uniqueUsers) {
        try {
          const pages = await store.listPages(uid, {});
          // MM-87 (BE-15): the rebuild now calls the SAME shared projection
          // (product-b/republish.js republishPage) that the resolve-driven
          // path uses. The hand-rolled see_also derivation and the false
          // parity comment are gone: ONE implementation, so the projections
          // cannot drift (finding M5). The full projection also re-derives
          // facts, domains and the lifecycle stamp from the fresh ledger, and
          // stamps `updated` (MM-41); see_also semantics are unchanged
          // (MM-115 derived-edge whitelist, explicit entries win collisions).
          const { republishPage } = require('./republish.js');
          for (const p of pages) {
            try {
              await republishPage(store, uid, p.slug, null);
              summary.republished.ok++;
            } catch (e) {
              summary.republished.failed.push({ slug: p.slug, error: e.message });
            }
          }
        } catch (e) {
          summary.republished = {
            ok: summary.republished ? summary.republished.ok : 0,
            failed: [{ userId: uid, error: e.message }],
          };
        }
      }
    }

    // MM-179 (Erik ruling on card, 2026-12-27): "This must be part of every
    // ingestion, rebuild or nightly run." Retrospective auto-confirm sweep —
    // ONE implementation shared with the nightly (product-b/autoconfirm.js),
    // so the rules cannot drift between paths. Runs AFTER the full republish
    // (it re-projects its own touched pages); DEFAULT ON like the nightly
    // (opt-out via passes.autoConfirm=false). A failure never fails the
    // rebuild: recorded in summary.autoConfirm.
    const autoConfirmEnabled = () => !passCfg || passCfg.autoConfirm !== false;
    if (uniqueUsers.length && autoConfirmEnabled()) {
      summary.autoConfirm = [];
      for (const uid of uniqueUsers) {
        try {
          const { runAutoConfirmSweep } = require('./autoconfirm.js');
          const r = await runAutoConfirmSweep(store, uid, {
            embedder:
              (passCfg && passCfg.entityMerge && typeof passCfg.entityMerge === 'object'
                ? passCfg.entityMerge.embedder
                : null) || null,
          });
          summary.autoConfirm.push(r);
        } catch (e) {
          summary.autoConfirm.push({ userId: uid, error: e.message });
        }
      }
    } else if (uniqueUsers.length) {
      summary.autoConfirm = { enabled: false, reason: 'pass-disabled (passes.autoConfirm=false)' };
    }

    // MM-92: persist THIS rebuild's meter as a timestamped snapshot
    // (runKind 'rebuild', kept separate from 'nightly' so the nightly
    // projection is never polluted by a rebuild's meter). Append-only, one
    // write per run; a snapshot failure is recorded and swallowed, never
    // fatal to the rebuild.
    if (summary.meter) {
      const { appendCostEvent } = require('./cost-events.js');
      const snap = await appendCostEvent(store, {
        runKind: 'rebuild',
        userId: uniqueUsers.length === 1 ? uniqueUsers[0] : null,
        meter: summary.meter,
      });
      if (!snap.ok) {
        summary.costSnapshotError = snap.error;
      } else {
        summary.costSnapshot = { ts: snap.ts.toISOString() };
      }
    }

    return summary;
  }

  return {
    estimate,
    run,
    planFor,
    listUserIds: () => ingestAdapter.listUserIds(),
    _TYPICAL_TOKENS: TYPICAL_TOKENS,
  };
}

module.exports = { createRebuild, TYPICAL_TOKENS };
