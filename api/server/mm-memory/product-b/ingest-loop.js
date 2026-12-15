'use strict';
// ingest-loop.js — the ingestion loop (handover 2026-12, Part B):
//   readConversations -> proposeLessons -> persist (store.appendRow) -> pointers.
//
// Persistence rules (handover §3B.3-4):
//   - Proposals become lesson rows with lifecycle "assumption" and
//     attested:false. Nothing is ever auto-confirmed; the review UI is the
//     gate. (The ledger-row contract carries no verification_status field;
//     lifecycle=assumption + attested=false IS the unverified state, and
//     resolve_assumption flips it.)
//   - Row ids are deterministic hashes of (conversationId, lowercased
//     lesson): re-running ingestion is idempotent via appendRow's
//     (userId,id) uniqueness.
//   - Pointers advance ONLY for conversations whose batches were fully
//     processed (all rows persisted, or zero rows / explicit skip). A failed
//     appendRow leaves that conversation's pointer untouched: the next run
//     re-reads it and covers the gap.
//   - Per-user isolation: every read and write carries userId.
//
// MM-39 (BE-2): the double-loop (agent-improvement) and personal-learning
// passes run here alongside the extraction pass, behind per-pass toggles
// (memory.mm.ingest.passes.{extraction,agentImprovement,personalLearning},
// booleans, default true each; config is injected like coexistence.js's,
// `config` at construction). A disabled pass is skipped with reason code
// 'pass-disabled' in the run summary: zero model calls, zero cost. The
// extraction pass's behavior is UNCHANGED: with no config, no promptStore
// and no passes option, the loop runs exactly the extraction pass as before.
//
// New-pass persistence discipline (identical to extraction): proposals go
// through the SAME proposalToRow + store.appendRow path (lifecycle=assumption,
// attested=false, verbatim quote, deterministic row id per (conversationId,
// lesson)). A conversation counts as fully processed only when EVERY enabled
// pass over it succeeded (no failed row, no pass error); pointers advance
// under that same rule, per user.
//
// MM-58: the extraction call carries the per-user 'memory-extraction' prompt
// hash in the memo key, same discipline as the BE-2 passes: editing the
// extraction prompt (prompt-store appendRevision) rotates the key and
// invalidates cached extraction verdicts. Resolved per user from the injected
// promptStore; with no promptStore injected (pre-MM-39 wiring) the call
// carries no promptHash and the key is byte-identical to before.
//
// MM-48: per-user ingestion pass preferences. The deployment config stays
// the ADMIN CEILING; a user may opt out (or in) per pass on top of it. The
// loop consults the effective state (ceiling AND user pref) per user via the
// optional `passPrefs` option: an object with getEffective(userId), or a
// plain { userId -> {extraction, agentImprovement, personalLearning} } map.
// Absent (the default): pass enablement is exactly the MM-39 config toggle,
// behaviour unchanged. Minimal-diff choice (documented): the resolver is
// wrapped in per-pass proxies at the top of each user iteration, so every
// downstream enablement check reads the SAME passEnabled[passName] flags it
// always did; no control flow below the per-user loop changed.
//
// DISTILL FOLDING (design decision, MM-39): the distill sub-pass folds only
// when a conversation produced >= 2 agent-improvement lessons (the live
// distill runs over accumulated pages; per-conversation folding below two
// lessons has nothing to merge). runDistillSubPass is all-or-nothing: a
// refused or failed fold keeps every lesson.

const crypto = require('crypto');
// MM-65 (BE-12): the nightly link-growth pass (cooccur + token-overlap links).
const { createLinkGrowth } = require('./link-growth.js');

const KIND_TO_ENTITY_TYPE = {
  fact: 'fact',
  preference: 'preference',
  correction: 'correction',
  project: 'project',
};
const SCOPES = new Set(['collaboration', 'person', 'context']);

function slugify(text) {
  const s = String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return s || 'lesson';
}

function rowId(convId, lesson) {
  return crypto.createHash('sha256').update(`${convId}\u0000${String(lesson).toLowerCase()}`).digest('hex').slice(0, 16);
}

/** Map one contract proposal (post-mapProposal) to a ledger lessonRow. */
function proposalToRow(proposal, batch) {
  const lesson = String((proposal && proposal.lesson) || '').trim();
  if (!lesson) return null;
  const convId = (batch && batch.source && batch.source.conversation_id) || 'unknown';
  const hint = (proposal.entity_hint && typeof proposal.entity_hint === 'object') ? proposal.entity_hint : {};
  const scopeRaw = hint.scope || proposal.scope;
  const entity = {
    name: String(hint.name || slugify(lesson).slice(0, 30) || 'lesson'),
    type: KIND_TO_ENTITY_TYPE[proposal.kind] || (typeof hint.type === 'string' ? hint.type : 'fact'),
    slug: `${slugify(hint.name || lesson)}-${rowId(batch && batch.batch_id, lesson).slice(0, 6)}`.slice(0, 60),
    scope: SCOPES.has(scopeRaw) ? scopeRaw : 'collaboration',
  };
  if (typeof hint.subject === 'string' && hint.subject) entity.subject = hint.subject;

  const row = {
    id: rowId(convId, lesson),
    conv: convId,
    date: (batch && batch.source && batch.source.date) || new Date().toISOString().split('T')[0],
    entity,
    lesson,
    lifecycle: 'assumption',
    attested: false,
    provenance: { type: 'inferred' },
  };
  if (proposal.quote) row.quote = proposal.quote;
  // mapProposal already downgrades attested->inferred; keep any other typed
  // provenance (e.g. "user") but never "attested" at ingestion.
  if (proposal.provenance && proposal.provenance.type && proposal.provenance.type !== 'attested') {
    row.provenance = { type: proposal.provenance.type };
  }
  return row;
}

function createIngestionLoop({ store, modelLayer, ingestAdapter, config, promptStore, passes, passPrefs } = {}) {
  if (!store || typeof store.appendRow !== 'function') throw new Error('ingest-loop: store with appendRow is required');
  if (!ingestAdapter) throw new Error('ingest-loop: ingestAdapter is required');

  // MM-39 (BE-2): per-pass toggles from module config (memory.mm.ingest.passes).
  // Booleans, default true each: a missing config or missing key enables the
  // pass. `passes` (option) overrides the config for tests.
  const mmCfg = (config && config.memory && config.memory.mm) || {};
  const passesCfg = (mmCfg.ingest && typeof mmCfg.ingest.passes === 'object' && mmCfg.ingest.passes) || {};
  const toggle = (key) => {
    if (passes && typeof passes[key] === 'boolean') return passes[key];
    return passesCfg[key] !== false;
  };

  // MM-39 (BE-2): the two new pass factories, injected for tests; required
  // together with promptStore when a new pass is enabled (the loop cannot
  // construct them without a prompt store, and never silently degrades).
  const agentImprovementPass = (passes && passes.agentImprovementPass) || null;
  const personalLearningPass = (passes && passes.personalLearningPass) || null;
  const distillRunner = (passes && passes.runDistillSubPass) || null;

  // MM-65 (BE-12): the link-growth pass runs after the per-user conversation
  // passes, once per runPass. Deterministic (zero-LLM by default; the LLM
  // half is gated by MM_LINK_LLM_PASS). A growth failure never fails the
  // ingestion run: it is recorded in summary.linkGrowth and swallowed.
  // Toggle: memory.mm.ingest.passes.linkGrowth (or passes.linkGrowth),
  // DEFAULT OFF — the existing nightly behaviour is unchanged until the
  // deployment opts in (same discipline as the MM-39 pass toggles, but
  // inverted default: an un-wired new pass must not silently change runs).
  const linkGrowthPass = (passes && passes.linkGrowthPass) || null;
  const linkGrowthEnabled = () => {
    if (passes && typeof passes.linkGrowth === 'boolean') return passes.linkGrowth;
    return passesCfg.linkGrowth === true;
  };
  // MM-90: the LLM judge reads its prompt from the 'link-judge' prompt-store
  // slot, so the loop passes its prompt store through. Without one the judge
  // degrades VISIBLY (summary.link.degraded), never silently.
  const ensureLinkGrowth = () => linkGrowthPass || createLinkGrowth({ store, modelLayer, promptStore });

  // MM-67 (BE-13): the nightly alias/subject-cluster merge sub-pass (the
  // person-alias pattern). Deterministic (zero-LLM: exact normalized subject
  // match + low source count). Toggle: memory.mm.ingest.passes.aliasMerge
  // (or passes.aliasMerge), DEFAULT OFF - same discipline as linkGrowth: an
  // un-attended new writer must not silently change runs. A failure never
  // fails the ingestion run: it is recorded in summary.aliasMerge.
  const aliasMergePass = (passes && passes.aliasMergePass) || null;
  const aliasMergeEnabled = () => {
    if (passes && typeof passes.aliasMerge === 'boolean') return passes.aliasMerge;
    return passesCfg.aliasMerge === true;
  };
  const ensureAliasMerge = () => {
    if (aliasMergePass) return aliasMergePass;
    const { createAliasMerge } = require('./alias-merge.js');
    return createAliasMerge({ store });
  };

  // MM-48: per-user pass preferences. `passPrefs` is optional; without it
  // the loop behaves exactly as before (config ceiling only). With it, the
  // effective state (ceiling AND user pref) is resolved per user at the top
  // of that user's iteration and applied through per-pass proxies, so the
  // existing passEnabled checks below stay the single enablement point.
  function prefsResolverFor(uid) {
    if (!passPrefs) return null;
    if (typeof passPrefs.getEffective === 'function') return passPrefs;
    if (passPrefs && typeof passPrefs === 'object') return { getEffective: async () => passPrefs[uid] || null };
    return null;
  }

  /**
   * runPass({ userId?, userIds? }) -> summary
   *   userIds given  -> exactly those users (manual trigger, tests).
   *   userId given   -> that one user (POST /ingest/run for the caller).
   *   neither        -> every user with conversations (the nightly schedule).
   */
  async function runPass(opts = {}) {
    let users = [];
    if (Array.isArray(opts.userIds) && opts.userIds.length) {
      users = opts.userIds.slice();
    } else if (typeof opts.userId === 'string' && opts.userId) {
      users = [opts.userId];
    } else if (typeof ingestAdapter.listUserIds === 'function') {
      users = await ingestAdapter.listUserIds();
    }

    // MM-89: the summary's meter is THIS RUN's meter. Reset at the start of
    // every runPass so the reported byPhase/disabledCalls reflect the passes
    // that ran now, not the process lifetime (the memo cache is untouched:
    // replays stay free, they just report cacheHits for this run).
    if (modelLayer && modelLayer.meter && typeof modelLayer.meter.resetRun === 'function') {
      modelLayer.meter.resetRun();
    }

    const summary = {
      users: [], proposals: 0, persisted: 0, failedRows: 0,
      conversationsProcessed: 0, reasons: [], errors: [],
      passes: {},
    };

    // MM-39 (BE-2): pass enablement for this run (toggles + injection check).
    // A new pass that is enabled but un-injected degrades to disabled with an
    // explicit reason: the run stays honest, extraction is never affected.
    const passEnabled = {
      extraction: toggle('extraction'),
      agentImprovement: toggle('agentImprovement') && !!agentImprovementPass && !!promptStore,
      personalLearning: toggle('personalLearning') && !!personalLearningPass && !!promptStore,
    };
    if (!passEnabled.agentImprovement) {
      summary.passes.agentImprovement = { enabled: false, reason: toggle('agentImprovement') ? 'not-wired (no pass/promptStore injected)' : 'pass-disabled' };
    }
    if (!passEnabled.personalLearning) {
      summary.passes.personalLearning = { enabled: false, reason: toggle('personalLearning') ? 'not-wired (no pass/promptStore injected)' : 'pass-disabled' };
    }

    for (const uid of [...new Set(users)]) {
      const userResult = { userId: uid, conversations: 0, proposals: 0, persisted: 0, failedRows: 0, pointersAdvanced: 0 };
      // MM-48: resolve this user's effective pass state (ceiling AND user
      // pref). No passPrefs (the default): passEnabled stays as computed
      // above, behaviour unchanged.
      let userPassEnabled = passEnabled;
      const prefs = prefsResolverFor(uid);
      if (prefs) {
        let eff = null;
        try {
          const r = await prefs.getEffective(uid);
          eff = r && (r.user || r);
        } catch (e) {
          summary.errors.push({ userId: uid, error: `pass-prefs lookup failed: ${e.message}` });
        }
        if (eff && typeof eff === 'object') {
          userPassEnabled = {
            extraction: passEnabled.extraction && eff.extraction !== false,
            agentImprovement: passEnabled.agentImprovement && eff.agentImprovement !== false,
            personalLearning: passEnabled.personalLearning && eff.personalLearning !== false,
          };
        }
      }
      // MM-58: the extraction prompt identity for this user's memo key.
      // No promptStore injected (pre-MM-39 wiring): undefined => the key is
      // the pre-MM-58 construction, behaviour unchanged.
      let extractionPromptHash;
      if (promptStore) {
        try {
          extractionPromptHash = await promptStore.promptHash(uid, 'memory-extraction');
        } catch (e) {
          summary.errors.push({ userId: uid, error: `memory-extraction promptHash lookup failed: ${e.message}` });
        }
      }
      try {
        const turns = await ingestAdapter.readConversations({ userId: uid, usePointers: true });
        const results = await ingestAdapter.proposeLessons({ modelLayer, userId: uid, conversations: turns, promptHash: extractionPromptHash });

        // proposeLessons DROPS deterministically-filtered conversations from
        // its results entirely (no batch, no reason). Re-apply the same filter
        // here so the summary carries an honest skip reason for every
        // conversation that was read but not processed.
        const covered = new Set();
        for (const { batch } of results) {
          const cid = batch.source && batch.source.conversation_id;
          if (cid) covered.add(cid);
        }
        const byConv = new Map();
        for (const t of turns) {
          if (!byConv.has(t.conversationId)) byConv.set(t.conversationId, []);
          byConv.get(t.conversationId).push(t);
        }
        for (const [cid, convTurns] of byConv) {
          if (covered.has(cid)) continue;
          const f = ingestAdapter._signalFilter(convTurns);
          if (f && f.skip) summary.reasons.push({ userId: uid, conv: cid, reason: f.reason });
        }

        const processedConvs = new Set();
        if (userPassEnabled.extraction) {
          for (const { batch, reason } of results) {
            const convId = batch.source && batch.source.conversation_id;
            if (reason && (!batch.proposals || batch.proposals.length === 0)) {
              // Deterministic skip or zero-LLM: processed, no cost, pointer may advance.
              summary.reasons.push({ userId: uid, conv: convId, reason });
              if (convId) processedConvs.add(convId);
              userResult.conversations++;
              continue;
            }
            let allOk = true;
            for (const p of batch.proposals || []) {
              const row = proposalToRow(p, batch);
              if (!row) continue;
              userResult.proposals++; summary.proposals++;
              try {
                await store.appendRow(uid, row);
                userResult.persisted++; summary.persisted++;
              } catch (e) {
                allOk = false;
                userResult.failedRows++; summary.failedRows++;
                summary.errors.push({ userId: uid, conv: convId, error: e.message });
              }
            }
            if (convId && allOk) processedConvs.add(convId);
            userResult.conversations++;
          }

        }

        // ── MM-39 (BE-2): the two new passes over the SAME conversations ──
        // Same persistence path as extraction (proposalToRow + appendRow),
        // same pointer discipline: a conversation is fully processed only
        // when every enabled pass over it succeeded.
        if (userPassEnabled.agentImprovement || userPassEnabled.personalLearning) {
          for (const [cid, convTurns] of byConv) {
            for (const passName of ['agentImprovement', 'personalLearning']) {
              if (!userPassEnabled[passName]) continue; // recorded once in summary.passes above
              const pass = passName === 'agentImprovement' ? agentImprovementPass : personalLearningPass;
              try {
                const res = await pass.run({ userId: uid, conversationId: cid, turns: convTurns, modelLayer });
                for (const r of (res && res.reasons) || []) {
                  summary.reasons.push({ userId: uid, conv: cid, pass: passName, phase: r.phase, reason: r.reason });
                }
                let lessons = ((res && res.proposals) || []).map((p) => p.lesson);
                // Distill fold (design decision): fold only when the
                // conversation produced >= 2 agent-improvement lessons.
                if (passName === 'agentImprovement' && lessons.length >= 2 && distillRunner) {
                  // MM-89: the distill fold is keyed on the agent-improvement
                  // prompt identity (same slot the moment tier memoises on):
                  // the fold verdict rotates when that prompt is revised.
                  let ph;
                  try { ph = await promptStore.promptHash(uid, 'agent-improvement'); }
                  catch (_) { ph = undefined; } // no identity: the pre-MM-89 key construction
                  const folded = await distillRunner({ userId: uid, lessons, modelLayer, promptHash: ph });
                  if (folded && Array.isArray(folded.lessons)) {
                    summary.reasons.push({ userId: uid, conv: cid, pass: passName, phase: 'distill', reason: folded.reason || 'distill-done' });
                    lessons = folded.lessons;
                  }
                }
                const kept = new Set(lessons);
                let allOk = true;
                const firstTs = (convTurns[0] && convTurns[0].createdAt) || new Date();
                const date = (firstTs instanceof Date ? firstTs : new Date(firstTs)).toISOString().split('T')[0];
                for (const p of (res && res.proposals) || []) {
                  if (!kept.has(p.lesson)) continue; // folded away: not persisted
                  const row = proposalToRow(p, { source: { conversation_id: cid, date }, batch_id: `${passName}-${cid}` });
                  if (!row) continue;
                  userResult.proposals++; summary.proposals++;
                  try {
                    await store.appendRow(uid, row);
                    userResult.persisted++; summary.persisted++;
                  } catch (e) {
                    allOk = false;
                    userResult.failedRows++; summary.failedRows++;
                    summary.errors.push({ userId: uid, conv: cid, pass: passName, error: e.message });
                  }
                }
                if (allOk) processedConvs.add(cid);
                else processedConvs.delete(cid);
              } catch (e) {
                processedConvs.delete(cid);
                summary.errors.push({ userId: uid, conv: cid, pass: passName, error: e.message });
              }
            }
          }
        }

        // Pointers: ONLY fully-processed conversations.
        if (processedConvs.size) {
          const processedTurns = turns.filter((t) => processedConvs.has(t.conversationId));
          await ingestAdapter.advancePointers(uid, processedTurns);
          userResult.pointersAdvanced = processedConvs.size;
          summary.conversationsProcessed += processedConvs.size;
        }
      } catch (e) {
        summary.errors.push({ userId: uid, error: e.message });
      }
      summary.users.push(userResult);
    }

    // MM-65 (BE-12): the nightly link-growth pass (all requested users).
    // Append-only ledger writes through store.appendRow; idempotent replays.
    // Default off: disabled runs record the reason and touch nothing.
    if (users.length && linkGrowthEnabled()) {
      summary.linkGrowth = [];
      for (const uid of [...new Set(users)]) {
        try {
          const g = await ensureLinkGrowth();
          const r = await g.runPass({ userId: uid });
          summary.linkGrowth.push({ userId: uid, cooccur: r.cooccur, link: r.link, errors: r.errors });
        } catch (e) {
          summary.linkGrowth.push({ userId: uid, error: e.message });
        }
      }
    } else if (users.length) {
      summary.linkGrowth = { enabled: false, reason: 'pass-disabled (default off; enable via memory.mm.ingest.passes.linkGrowth)' };
    }

    // MM-67 (BE-13): the nightly alias-merge sub-pass (all requested users).
    // Append-only ledger writes through store.appendRow; idempotent replays.
    // Default off: disabled runs record the reason and touch nothing.
    if (users.length && aliasMergeEnabled()) {
      summary.aliasMerge = [];
      for (const uid of [...new Set(users)]) {
        try {
          const am = await ensureAliasMerge();
          const r = await am.runPass({ userId: uid });
          summary.aliasMerge.push({ userId: uid, proposed: r.proposed, merged: r.merged, skipped: r.skipped, errors: r.errors });
        } catch (e) {
          summary.aliasMerge.push({ userId: uid, error: e.message });
        }
      }
    } else if (users.length) {
      summary.aliasMerge = { enabled: false, reason: 'pass-disabled (default off; enable via memory.mm.ingest.passes.aliasMerge)' };
    }

    if (modelLayer && modelLayer.meter) summary.meter = modelLayer.meter.snapshot();

    // MM-92: persist THIS RUN's meter as a timestamped snapshot (the same
    // per-run numbers summary.meter reports; MM-89 reset semantics make them
    // this-run-only). Append-only, one write per run, never hot-path. A
    // snapshot write failure is recorded in the summary and swallowed: cost
    // visibility is observability and must never fail the run.
    if (summary.meter) {
      const { appendCostEvent } = require('./cost-events.js');
      const snap = await appendCostEvent(store, {
        runKind: 'nightly',
        userId: users.length === 1 ? users[0] : null, // multi-user run: null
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

  return { runPass, proposalToRow };
}

module.exports = { createIngestionLoop, proposalToRow, rowId, slugify };
