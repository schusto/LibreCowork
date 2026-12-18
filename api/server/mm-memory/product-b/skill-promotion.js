'use strict';
// skill-promotion.js — MM-131: draft SKILL.md candidates from mature task-type
// pages. Faithful port of mcp/memory/lib/skill-promotion.js (Phase 6 of the
// old consolidation pipeline, READ ONLY reference).
//
// This never writes into any skills/ tree. Drafts only: <outDir>/<slug>/
// SKILL.md with a DRAFT header for manual review. Promotion into a real
// skill is a human act (review, edit, move).
//
// Old -> MM mapping (every difference from the reference is commented here):
//   - entity type "task-type"      -> page.type === 'task-type' (fallback:
//     ledger rows carrying entity.type === 'task-type' when the page
//     projection has no type field).
//   - page.sources                 -> page.sources (the page projection's
//     REQUIRED integer field; direct mapping, no translation).
//   - page.retrospective[]         -> LIVE facts on the projection. MM facts
//     are not tagged "retrospective"; the live-fact count (lifecycle not
//     tombstone/superseded/forgotten) is the honest proxy for the old
//     retrospective-item count.
//   - .skill-promotion-state.json  -> the mm_skill_promotion_state collection
//     (one doc per { userId, slug }, unique index created idempotently in
//     the pass). Checkpoint semantics identical: drafted + skipped consume
//     the checkpoint; invalid draft and LLM error do NOT (retry next run).
//   - skills/_candidates/<slug>    -> <outDir>/<slug>/SKILL.md (outDir is a
//     run option, default <cwd>/skill-candidates). The full draft text is
//     ALSO returned in the summary so an admin can read it from CLI stdout
//     without docker cp.
//   - postJSON(chat/completions)   -> modelLayer.call('link', ...) — the
//     same tier link-growth's pairCheck uses (the link tier is the raw-text
//     tier: system = promptText, user = input verbatim, verdict.text is the
//     raw model answer). DEVIATION: the MM model layer does not carry
//     max_tokens/temperature per call (the transport body is fixed), so the
//     reference's max_tokens 2500 / temperature 0.2 cannot be set through
//     this layer; the call shape (system prompt, user message, raw text
//     back) is otherwise the same. Documented, not silently dropped.
//   - DRY_RUN                      -> runPass({ dryRun: true }): no writes,
//     no state changes, the summary still reports what WOULD happen.

const fs = require('fs');
const path = require('path');

// Proven reference defaults (mcp/memory/lib/skill-promotion.js config).
const DEFAULT_KNOBS = Object.freeze({
  minSources: 4, // reference SKILL_PROMOTION_MIN_SOURCES
  minRetrospective: 2, // reference SKILL_PROMOTION_MIN_RETROSPECTIVE
  minSourcesDelta: 2, // reference SKILL_PROMOTION_MIN_SOURCES_DELTA
  dryRun: false, // reference cfg.DRY_RUN
});

// Mapping: old -> MM. state file -> state collection.
const STATE_COLLECTION = 'mm_skill_promotion_state';

// Fact lifecycles that mean the fact is NOT live (old system had no fact
// lifecycle; the old retrospective list only ever held live items).
const DEAD_FACT_LIFECYCLES = new Set(['tombstone', 'superseded', 'forgotten']);

/**
 * looksLikeValidSkill(text) — verbatim port of the reference guard. True when
 * the text starts with a "---" frontmatter block containing name/description/
 * version. Guards against the LLM returning prose, a truncated response, or
 * a malformed fence.
 */
function looksLikeValidSkill(text) {
  if (!text || !text.trim().startsWith('---')) return false;
  const closeIdx = text.indexOf('\n---', 3);
  if (closeIdx === -1) return false;
  const frontmatter = text.slice(3, closeIdx);
  return (
    /name:\s*\S/.test(frontmatter) &&
    /description:/.test(frontmatter) &&
    /version:\s*\d/.test(frontmatter)
  );
}

/**
 * pageBrief — page-projection rendering for the user message. The reference
 * sends the whole wiki page; MM mirrors link-growth's pageBrief discipline
 * (name/subject + facts, links stripped) but keeps ALL live facts (the
 * maturity bar already guarantees a bounded count; the reference sent the
 * full retrospective section too) and caps at 6000 chars.
 */
function pageBrief(page) {
  const p = page || {};
  const facts = (p.facts || [])
    .filter((f) => f && typeof f.text === 'string' && !DEAD_FACT_LIFECYCLES.has(f.lifecycle))
    .map((f) => f.text);
  const stripLinks = (t) => String(t).replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  return [
    `Name: ${p.name || p.slug || ''}`,
    p.type ? `Type: ${p.type}` : '',
    p.subject ? `Subject: ${stripLinks(p.subject)}` : '',
    `Sources: ${Number.isFinite(p.sources) ? p.sources : 0}`,
    ...facts.map((t) => `- ${stripLinks(t)}`),
  ]
    .filter(Boolean)
    .join('\n')
    .slice(0, 6000);
}

/**
 * findCandidates(store, userId, knobs, state) — the reference findCandidates
 * port. Scans the user's pages for task-type pages that clear the maturity
 * bar and have not been (re)drafted since their last meaningful growth in
 * sources. Returns { candidates: [{ slug, page, sources, factCount }],
 * taskTypePages }.
 *
 * Type detection: page.type === 'task-type' wins; when the projection has no
 * type field, a page qualifies when any of its ledger rows carries
 * entity.type === 'task-type' (documented fallback, one listRows call for
 * the whole pass).
 */
async function findCandidates(store, userId, knobs, state, rowsBySlug) {
  const k = knobs || DEFAULT_KNOBS;
  const pages = await store.listPages(userId, {});
  // Fallback type source: ledger rows' entity.type, only needed when some
  // page lacks a type field.
  let rowTypeBySlug = null;
  const needsRowFallback = (pages || []).some((p) => p && p.slug && !p.type);
  if (needsRowFallback && typeof store.listRows === 'function') {
    rowTypeBySlug = rowsBySlug || new Map();
  }
  const candidates = [];
  let taskTypePages = 0;
  for (const page of pages || []) {
    if (!page || !page.slug) continue;
    const type = page.type || (rowTypeBySlug && rowTypeBySlug.get(page.slug)) || null;
    if (type !== 'task-type') continue;
    taskTypePages++;
    // Mapping: old page.sources -> MM page.sources (required integer).
    const sources = Number.isFinite(page.sources) ? page.sources : 0;
    if (sources < k.minSources) continue;
    // Mapping: old retrospective items -> MM live facts (honest proxy).
    const factCount = (page.facts || []).filter(
      (f) => f && typeof f.text === 'string' && !DEAD_FACT_LIFECYCLES.has(f.lifecycle),
    ).length;
    if (factCount < k.minRetrospective) continue;
    // Mapping: state file -> state collection. A previously-drafted page is
    // not redrafted until sources grew by minSourcesDelta since the
    // checkpoint (reference semantics, verbatim).
    const lastCheckpoint = (state && state[page.slug] && state[page.slug].lastCheckedSources) || 0;
    if (sources - lastCheckpoint < k.minSourcesDelta) continue;
    candidates.push({ slug: page.slug, page, sources, factCount });
  }
  candidates.sort((a, b) => a.slug.localeCompare(b.slug)); // deterministic order
  return { candidates, taskTypePages };
}

/**
 * createSkillPromotion({ store, modelLayer, promptStore, knobs }) ->
 *   { runPass }
 *
 * knobs: partial override of DEFAULT_KNOBS (construction). Config wiring:
 * memory.mm.skillPromotion (the object other MM knobs read from, e.g.
 * link-growth reads memory.mm.ingest.passes.linkGrowth); mm-admin resolves
 * it from the yaml and passes it here. runPass({ dryRun }) wins over the
 * construction knob (same explicit-boolean discipline as link-growth).
 */
function createSkillPromotion({ store, modelLayer, promptStore, knobs } = {}) {
  if (!store || typeof store.listPages !== 'function') {
    throw new Error('skill-promotion: a store with listPages is required');
  }
  const k = Object.assign({}, DEFAULT_KNOBS, knobs && typeof knobs === 'object' ? knobs : null);
  // The prompt store must expose the same two methods link-growth requires
  // (MM-90 discipline): without one the pass records a visible degradation,
  // never a silent success.
  const ps =
    promptStore &&
    typeof promptStore.getEffectiveText === 'function' &&
    typeof promptStore.promptHash === 'function'
      ? promptStore
      : null;
  const hasModel = !!(modelLayer && typeof modelLayer.call === 'function');

  // Mapping: state file -> state collection. Idempotent unique index on
  // (userId, slug); created once per pass construction path (cheap, and
  // createIndexes on an existing index is a no-op).
  async function stateCol() {
    const db = store.db();
    const col = db.collection(STATE_COLLECTION);
    await col.createIndexes([{ key: { userId: 1, slug: 1 }, unique: true }]);
    return col;
  }

  async function loadState(userId) {
    const col = await stateCol();
    const docs = await col.find({ userId }).toArray();
    const state = {};
    for (const d of docs) {
      if (!d || !d.slug) continue;
      state[d.slug] = {
        lastCheckedSources: Number.isFinite(d.lastCheckedSources) ? d.lastCheckedSources : 0,
        status: d.status,
        checkedAt: d.checkedAt,
        ...(d.draftPath ? { draftPath: d.draftPath } : {}),
        ...(d.draftedAt ? { draftedAt: d.draftedAt } : {}),
      };
    }
    return state;
  }

  // Mapping: saveState(file) -> upsert per changed slug. The reference saved
  // once at the end; MM persists each checkpoint as it is decided (the
  // link-growth "verdict persists immediately" discipline: a cut run loses
  // no checkpoint). dryRun never reaches here.
  async function saveCheckpoint(userId, slug, checkpoint) {
    const col = await stateCol();
    await col.updateOne(
      { userId, slug },
      { $set: Object.assign({ userId, slug }, checkpoint) },
      { upsert: true },
    );
  }

  // Ledger-row entity.type lookup for the no-type-on-page fallback.
  async function rowTypesBySlug(userId) {
    const map = new Map();
    if (typeof store.listRows !== 'function') return map;
    const rows = await store.listRows(userId, {});
    for (const r of rows || []) {
      const e = r && r.entity;
      if (e && typeof e.slug === 'string' && typeof e.type === 'string') {
        map.set(e.slug, e.type);
      }
    }
    return map;
  }

  /**
   * runPass({ userId, dryRun?, outDir? }) -> summary
   *   { userId, drafted, declined, invalid, errors, degraded?, candidates:
   *     [{ slug, sources, factCount, outcome: drafted|skipped|invalid|error,
   *        draftPath?, text? }], outDir, wallClockMs }
   *
   * outcome semantics (reference, verbatim):
   *   drafted  — valid SKILL.md written under outDir, checkpoint updated;
   *   skipped  — model answered "SKIP: <reason>", checkpoint updated with
   *              status "skipped" (consumed, no re-draft until delta);
   *   invalid  — draft failed looksLikeValidSkill: NO checkpoint update,
   *              retried next run;
   *   error    — the model call threw: NO checkpoint update, retried next run.
   * dryRun: no writes, no state changes; the summary reports what WOULD
   * happen (candidates with outcome drafted and the text they would get).
   */
  async function runPass(args) {
    const a = args || {};
    if (typeof a.userId !== 'string' || !a.userId) {
      throw new Error('skill-promotion: runPass requires a non-empty userId');
    }
    const userId = a.userId;
    const dryRun = typeof a.dryRun === 'boolean' ? a.dryRun : k.dryRun === true;
    // Mapping: skills/_candidates -> outDir (option wins; module default).
    const outDir =
      typeof a.outDir === 'string' && a.outDir
        ? a.outDir
        : path.join(process.cwd(), 'skill-candidates');
    const runStart = Date.now();
    const summary = {
      userId,
      drafted: 0,
      declined: 0,
      invalid: 0,
      errors: 0,
      candidates: [],
      outDir,
      wallClockMs: 0,
    };

    // MM-89/link-growth discipline: a missing prompt store or model layer is
    // a VISIBLE degradation, never a silent success.
    if (!ps || !hasModel) {
      summary.degraded = {
        reason: !ps
          ? 'no promptStore with getEffectiveText/promptHash injected; pass degraded to off'
          : 'no modelLayer.call injected; pass degraded to off',
      };
      summary.wallClockMs = Date.now() - runStart;
      return summary;
    }

    // The prompt is loaded ONCE per run (the reference loaded it once too).
    let promptText = null;
    let promptHash = null;
    try {
      [promptText, promptHash] = await Promise.all([
        ps.getEffectiveText(userId, 'skill-promotion'),
        ps.promptHash(userId, 'skill-promotion'),
      ]);
    } catch (e) {
      summary.degraded = { reason: `prompt store failed: ${e.message}` };
      summary.wallClockMs = Date.now() - runStart;
      return summary;
    }
    if (typeof promptText !== 'string' || !promptText.trim()) {
      // An empty slot is a degradation, not a pass that happens to find
      // nothing (the empty-prompt-is-never-acceptable rule).
      summary.degraded = { reason: 'prompt slot skill-promotion is empty' };
      summary.wallClockMs = Date.now() - runStart;
      return summary;
    }

    const state = await loadState(userId);
    const rowTypes = await rowTypesBySlug(userId);
    const { candidates } = await findCandidates(store, userId, k, state, rowTypes);

    for (const cand of candidates) {
      const entry = { slug: cand.slug, sources: cand.sources, factCount: cand.factCount };
      let raw;
      try {
        // Mapping: postJSON(chat/completions) -> modelLayer.call('link', ...)
        // (the exact method link-growth's pairCheck uses). The link tier
        // returns the raw text in verdict.text (MM-113). DEVIATION: no
        // max_tokens/temperature pass-through exists in the MM model layer
        // (documented in the header).
        const input = `Page slug: ${cand.slug}\n\n${pageBrief(cand.page)}`;
        const { verdict } = await modelLayer.call('link', {
          input,
          userId,
          promptHash,
          promptText,
        });
        if (verdict && verdict.disabled) {
          // A disabled verdict is an LLM-side failure: log, continue, NO
          // state change (reference outcome (a)).
          throw new Error(verdict.reason || 'model layer disabled the call');
        }
        raw =
          verdict && typeof verdict.text === 'string' // eslint-disable-line no-nested-ternary
            ? verdict.text
            : Array.isArray(verdict && verdict.proposals) &&
                typeof verdict.proposals[0] === 'string'
              ? verdict.proposals[0]
              : '';
        raw = String(raw)
          .replace(/<think>[\s\S]*?<\/think>/g, '')
          .trim();
      } catch (e) {
        // Reference outcome (a): LLM error -> log, continue, NO checkpoint.
        summary.errors++;
        entry.outcome = 'error';
        entry.error = e.message;
        summary.candidates.push(entry);
        continue;
      }

      if (raw.startsWith('SKIP:')) {
        // Reference outcome (b): the model declined. Checkpoint IS updated
        // with status "skipped" (consumed).
        summary.declined++;
        entry.outcome = 'skipped';
        entry.reason = raw.slice(5).trim();
        summary.candidates.push(entry);
        if (!dryRun) {
          await saveCheckpoint(userId, cand.slug, {
            lastCheckedSources: cand.sources,
            status: 'skipped',
            checkedAt: new Date().toISOString(),
          });
        }
        continue;
      }

      if (!looksLikeValidSkill(raw)) {
        // Reference outcome (c): invalid draft -> log, NO checkpoint update
        // (retry with the same sources count next run).
        summary.invalid++;
        entry.outcome = 'invalid';
        summary.candidates.push(entry);
        continue;
      }

      // Reference outcome (d): valid draft.
      const dir = path.join(outDir, cand.slug);
      const filePath = path.join(dir, 'SKILL.md');
      // Mapping: the DRAFT header, adapted ("MM page projection" replaces
      // "work-graph entity"; retrospective count -> live-fact count).
      const header = [
        `<!-- DRAFT — generated ${new Date().toISOString().split('T')[0]} from MM page projection "${cand.slug}"`,
        `     (${cand.sources} sources, ${cand.factCount} live fact(s)).`,
        '     Review before moving into skills/. Delete this comment once reviewed. -->',
        '',
      ].join('\n');
      const text = header + raw + '\n';
      if (!dryRun) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(filePath, text, 'utf8');
        await saveCheckpoint(userId, cand.slug, {
          lastCheckedSources: cand.sources,
          status: 'drafted',
          draftPath: filePath,
          draftedAt: new Date().toISOString(),
        });
      }
      summary.drafted++;
      entry.outcome = 'drafted';
      entry.draftPath = filePath;
      // The full draft text rides in the summary so an admin can retrieve
      // content from CLI stdout without docker cp.
      entry.text = text;
      summary.candidates.push(entry);
    }

    summary.wallClockMs = Date.now() - runStart;
    return summary;
  }

  return { runPass };
}

module.exports = {
  createSkillPromotion,
  findCandidates,
  looksLikeValidSkill,
  pageBrief,
  DEFAULT_KNOBS,
  STATE_COLLECTION,
};
