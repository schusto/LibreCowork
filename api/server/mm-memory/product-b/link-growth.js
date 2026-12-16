'use strict';
// link-growth.js — MM-65 (card BE-12): the work-graph link layer, growth half.
//
// The nightly growth pass. Two deterministic passes plus one gated LLM pass:
//
//   1. COOCCUR (always on, zero-LLM): two pages whose lesson rows were born in
//      the SAME conversation are related by provenance. Ported pattern from
//      mcp/memory/lib/work-graph.js cooccurRowsFrom: rows {kind:'cooccur',
//      id:md5('cooccur|'+a+'|'+b+'|'+conv), a, b, conv, n}, a<b sorted.
//      Idempotent: the id is deterministic, so a replay appends nothing new
//      (store.appendRow dedupes on (userId, id); this pass also pre-filters
//      existing ids so `appended` counts honestly).
//
//   2. TOKEN-OVERLAP LINK (always on, zero-LLM): page pairs sharing enough
//      significant tokens get a kind:'link' row with the deterministic id
//      md5('link|'+min+'|'+max) and why='token-overlap: <shared tokens>'.
//      MM-99: the threshold is now TWO conditions, both required: >= 3
//      distinct shared significant tokens AND shared/min(|A|,|B|) >= 0.3.
//      The old single >= 2 rule flooded the ledger on the live corpus (677
//      slugs => 40,031 links in one run, ~59 per slug: noise). Absolute 3
//      alone still links short signatures on incidental vocabulary; the
//      relative floor kills those. On top: a per-slug cap keeps only the
//      top-K candidates per slug by overlap strength (ties broken by pair
//      key, so the choice is deterministic), and a run-level budget caps
//      appends per run. Every drop is counted in the summary (replaySkipped /
//      capped / budgetSkipped); nothing is silent. Rows that already exist
//      are excluded before the cap, so a replay reproduces the first run's
//      selection instead of re-flooding on already-linked pairs. NEVER re-proposes a link_reject
//      pair and never re-emits an existing link (append-only: the row id is
//      stable, so a replay is a no-op anyway, but the pass filters
//      explicitly). The deterministic id scheme is unchanged, so deleted
//      noise rows stay deleted under replay.
//
//   3. LLM pass (MM_LINK_LLM_PASS=1, DEFAULT OFF): judges the borderline pairs
//      the deterministic pass did NOT emit (exactly one shared significant
//      token). When the toggle is unset or != '1', this pass is structurally
//      inert: no model call, ever. MM-90: the judge runs through the core
//      model layer's call('link', ...) contract (tier key linkJudgeModel,
//      wired by MM-89) with the prompt-store slot 'link-judge'; the
//      zero-LLM default holds: no linkJudgeModel configured => the layer
//      returns a disabled verdict and the pass records WHY (MM-89 lesson:
//      degradation is visible in the summary, never silent).
//
// Writes go through store.appendRow — the same append-only ledger discipline
// as ingest-loop (contract v1 validated at the store boundary).

// MM-108: _buildSeeAlso was never used in this file and does not exist in
// core/see-also.js (it exports buildSeeAlso, no underscore). Removed.
const { pairKey, cooccurId, linkId, linkRejectId } = require('../core/see-also.js');
const { tokenize } = require('../core/search.js');

// MM-99: minimum distinct shared significant tokens for the deterministic
// link pass, AND the minimum shared/min(|A|,|B|) ratio. Both must hold.
const TOKEN_OVERLAP_MIN = 3;
const TOKEN_OVERLAP_MIN_RATIO = 0.3;
// MM-99: keep at most this many candidate links per slug (top-K by overlap
// strength) and at most this many link rows appended per run.
const LINKS_PER_SLUG_CAP = 8;
const LINK_RUN_BUDGET = 500;
// MM-108: corpus-frequency (IDF-style) noise filter. A token whose document
// frequency exceeds noiseThreshold * slugCount carries no pair signal: it
// occurs in so many signatures that sharing it proves nothing. The default
// lives HERE and only here (the option below mirrors overlapMin's pattern);
// config wiring: memory.mm.ingest.passes.linkGrowth.noiseThreshold.
const NOISE_THRESHOLD = 0.02;

function llmPassEnabled() {
  return process.env.MM_LINK_LLM_PASS === '1';
}

// Extract the judge's raw text from a model-layer verdict: a string-proposals
// verdict (the shape transport stubs return) or verdict.text, else null.
// Same pattern as ingest-passes.js verdictText.
function verdictText(verdict) {
  if (!verdict) return null;
  if (
    Array.isArray(verdict.proposals) &&
    verdict.proposals.length &&
    typeof verdict.proposals[0] === 'string'
  ) {
    return verdict.proposals[0];
  }
  return typeof verdict.text === 'string' ? verdict.text : null;
}

function createLinkGrowth({
  store,
  modelLayer,
  promptStore,
  overlapMin,
  overlapMinRatio,
  perSlugCap,
  runBudget,
  noiseThreshold,
} = {}) {
  if (!store || typeof store.appendRow !== 'function' || typeof store.listRows !== 'function') {
    throw new Error('link-growth: a store with appendRow/listRows is required');
  }
  // MM-99: tunables, defaults are the module constants above.
  const minShared = Number.isFinite(overlapMin) ? overlapMin : TOKEN_OVERLAP_MIN;
  const minRatio = Number.isFinite(overlapMinRatio) ? overlapMinRatio : TOKEN_OVERLAP_MIN_RATIO;
  const slugCap = Number.isFinite(perSlugCap) ? perSlugCap : LINKS_PER_SLUG_CAP;
  const budget = Number.isFinite(runBudget) ? runBudget : LINK_RUN_BUDGET;
  // MM-108: tunable, default is the module constant above (ONE definition).
  const noiseT = Number.isFinite(noiseThreshold) ? noiseThreshold : NOISE_THRESHOLD;
  // MM-90: the judge's prompt comes from the prompt-store slot 'link-judge'
  // (the same per-user discipline as the ingestion passes). Without a store
  // the judge is not constructed: the LLM pass records a visible degradation
  // instead of guessing a prompt (MM-89 lesson).
  const judgePromptStore =
    promptStore &&
    typeof promptStore.getEffectiveText === 'function' &&
    typeof promptStore.promptHash === 'function'
      ? promptStore
      : null;

  /**
   * runPass({ userId }) -> { cooccur: {proposed, appended}, link: {proposed, appended, llm}, errors }
   * Idempotent: re-running produces the same row ids and appends zero new rows.
   */
  async function runPass(args) {
    const a = args || {};
    if (typeof a.userId !== 'string' || !a.userId) {
      throw new Error('link-growth: runPass requires a non-empty userId');
    }
    const userId = a.userId;
    const summary = {
      cooccur: { proposed: 0, appended: 0 },
      link: {
        proposed: 0,
        appended: 0,
        capped: 0,
        budgetSkipped: 0,
        replaySkipped: 0,
        noisyTokens: 0,
        llm: false,
        degraded: null,
      },
      // MM-110: touched-slug derivation. Every slug named by a row appended
      // THIS run (cooccur, link, link_reject), so the nightly loop can
      // surgically re-project exactly the pages this pass touched instead of
      // waiting for the next rebuild. Deduped by the caller.
      slugs: [],
      errors: [],
    };
    // MM-110: record one touched slug (deduped here; the caller dedupes
    // across passes too).
    const touchSlug = (slug) => {
      if (typeof slug === 'string' && slug && !summary.slugs.includes(slug)) {
        summary.slugs.push(slug);
      }
    };

    const [allRows, pages] = await Promise.all([
      store.listRows(userId, {}),
      store.listPages(userId, {}),
    ]);
    const lessonRows = allRows.filter(
      (r) => r && r.kind === undefined && r.entity && r.entity.slug && r.conv && r.lesson,
    );
    const existingIds = new Set(allRows.map((r) => r && r.id).filter(Boolean));
    const existingLinks = new Set(
      allRows
        .filter((r) => r && r.kind === 'link')
        .map((r) => pairKey(r.a, r.b))
        .filter(Boolean),
    );
    // MM-99: the current per-slug link degree, so the cap constrains the
    // TOTAL degree of a slug across runs, not just one run's selection.
    const degree = new Map();
    for (const r of allRows) {
      if (!r || r.kind !== 'link') continue;
      degree.set(r.a, (degree.get(r.a) || 0) + 1);
      degree.set(r.b, (degree.get(r.b) || 0) + 1);
    }
    const rejected = new Set(
      allRows
        .filter((r) => r && r.kind === 'link_reject')
        .map((r) => pairKey(r.a, r.b))
        .filter(Boolean),
    );

    // ── 1. cooccur pass ─────────────────────────────────────────────────────
    const byConv = new Map();
    for (const r of lessonRows) {
      let set = byConv.get(r.conv);
      if (!set) {
        set = new Set();
        byConv.set(r.conv, set);
      }
      set.add(r.entity.slug);
    }
    const wantCooccur = [];
    for (const [conv, slugSet] of byConv) {
      const slugs = [...slugSet].sort();
      for (let i = 0; i < slugs.length; i++) {
        for (let j = i + 1; j < slugs.length; j++) {
          const x = slugs[i],
            y = slugs[j];
          wantCooccur.push({
            id: cooccurId(x, y, conv),
            kind: 'cooccur',
            a: x,
            b: y,
            conv,
            n: 1,
          });
        }
      }
    }
    wantCooccur.sort((p, q) => p.id.localeCompare(q.id));
    summary.cooccur.proposed = wantCooccur.length;
    for (const row of wantCooccur) {
      if (existingIds.has(row.id)) continue; // replay: the row already exists
      try {
        await store.appendRow(userId, row);
        existingIds.add(row.id);
        summary.cooccur.appended++;
        // MM-110: both endpoints of an appended cooccur row are touched.
        touchSlug(row.a);
        touchSlug(row.b);
      } catch (e) {
        summary.errors.push({ pass: 'cooccur', id: row.id, error: e.message });
      }
    }

    // ── 2. token-overlap link pass ──────────────────────────────────────────
    // Signature per slug: tokens over the page name/subject plus the lesson
    // rows' keywords and lesson text (rows exist before pages do).
    const sigBySlug = new Map(); // slug -> { tokens: Set, name }
    const addToSig = (slug, name, text) => {
      let sig = sigBySlug.get(slug);
      if (!sig) {
        sig = { tokens: new Set(), name: name || slug };
        sigBySlug.set(slug, sig);
      }
      for (const t of tokenize(text)) sig.tokens.add(t);
    };
    for (const p of pages || []) {
      if (!p || !p.slug) continue;
      addToSig(p.slug, p.name, [p.name, p.subject].filter(Boolean).join(' '));
      for (const f of p.facts || []) addToSig(p.slug, p.name, f && f.text);
    }
    for (const r of lessonRows) {
      const e = r.entity || {};
      addToSig(
        e.slug,
        e.name,
        [e.name, e.subject, (e.keywords || []).join(' '), r.lesson].filter(Boolean).join(' '),
      );
    }

    const slugs = [...sigBySlug.keys()].sort();
    // MM-108: document frequency per token over the signature corpus. A
    // token is NOISY when it occurs in more than noiseT * slugCount slugs:
    // boilerplate vocabulary that survives in nearly every signature. The
    // count of noisy tokens is reported in the summary (never silent).
    const docFreq = new Map();
    for (const sig of sigBySlug.values()) {
      for (const t of sig.tokens) docFreq.set(t, (docFreq.get(t) || 0) + 1);
    }
    const noisy = new Set();
    for (const [t, n] of docFreq) {
      if (n > noiseT * sigBySlug.size) noisy.add(t);
    }
    summary.link.noisyTokens = noisy.size;

    const candidates = [];
    const borderline = []; // pairs with exactly one shared token (LLM-pass candidates)
    for (let i = 0; i < slugs.length; i++) {
      for (let j = i + 1; j < slugs.length; j++) {
        const x = slugs[i],
          y = slugs[j];
        const key = pairKey(x, y);
        if (!key || rejected.has(key) || existingLinks.has(key)) continue; // negative memory / already decided
        const tx = sigBySlug.get(x).tokens,
          ty = sigBySlug.get(y).tokens;
        // MM-108: shared counts only NON-NOISY tokens. Everything below
        // (minShared gate, ratio, why, sort strength, borderline) sees the
        // rare-token intersection only.
        const shared = [...tx].filter((t) => ty.has(t) && !noisy.has(t)).sort();
        // MM-99: absolute AND relative floor. The ratio kills short
        // signatures that share incidental vocabulary with everything.
        const ratio = shared.length / Math.min(tx.size, ty.size);
        if (shared.length >= minShared && ratio >= minRatio) {
          candidates.push({
            shared,
            ratio,
            x,
            y,
            row: {
              id: linkId(x, y),
              kind: 'link',
              a: x,
              b: y,
              an: sigBySlug.get(x).name,
              bn: sigBySlug.get(y).name,
              why: `token-overlap: ${shared.join(' ')}`,
              date: new Date().toISOString().slice(0, 10),
            },
          });
        } else if (shared.length === 1 && llmPassEnabled()) {
          // MM-90: the borderline set is collected whenever the toggle is on;
          // whether the judge can actually run is decided below, so the
          // degraded reason can report the pair count honestly.
          borderline.push({ a: x, b: y, shared });
        }
      }
    }
    // MM-99: strongest-first selection. Strength = shared count, then ratio,
    // then pair key so the deterministic order never depends on iteration.
    candidates.sort(
      (p, q) =>
        q.shared.length - p.shared.length ||
        q.ratio - p.ratio ||
        pairKey(p.x, p.y).localeCompare(pairKey(q.x, q.y)),
    );

    // Per-slug top-K cap: a slug keeps its strongest candidates only, so no
    // page accumulates dozens of weak see-also edges.
    // A link is bidirectional, so it consumes one slot on BOTH sides: a pair
    // survives only while both slugs still have cap room. Candidates are
    // strongest-first, so each slug keeps its top-K by overlap strength.
    const perSlug = new Map();
    const wantLinks = [];
    for (const c of candidates) {
      // MM-99: replay-stable cap. Candidates whose row already exists are
      // excluded BEFORE the cap consumes slots, so a replay reproduces the
      // original selection exactly (the cap is computed over the same set
      // the first run saw) instead of re-flooding on already-linked pairs.
      if (existingIds.has(c.row.id)) {
        summary.link.replaySkipped++;
        continue;
      }
      // The cap is over TOTAL degree: existing links plus this run's picks.
      const nx = (degree.get(c.x) || 0) + (perSlug.get(c.x) || 0);
      const ny = (degree.get(c.y) || 0) + (perSlug.get(c.y) || 0);
      if (nx >= slugCap || ny >= slugCap) {
        summary.link.capped++;
        continue;
      }
      perSlug.set(c.x, (perSlug.get(c.x) || 0) + 1);
      perSlug.set(c.y, (perSlug.get(c.y) || 0) + 1);
      wantLinks.push(c.row);
    }
    wantLinks.sort((p, q) => p.id.localeCompare(q.id));
    summary.link.proposed = wantLinks.length;
    for (const row of wantLinks) {
      if (existingIds.has(row.id)) continue; // replay: the row already exists
      // MM-99: hard run-level budget. Drops are counted, never silent.
      if (summary.link.appended >= budget) {
        summary.link.budgetSkipped++;
        continue;
      }
      try {
        await store.appendRow(userId, row);
        existingIds.add(row.id);
        summary.link.appended++;
        // MM-110: both endpoints of an appended link row are touched.
        touchSlug(row.a);
        touchSlug(row.b);
      } catch (e) {
        summary.errors.push({ pass: 'link', id: row.id, error: e.message });
      }
    }

    // ── 3. LLM pass (gated, default off) ────────────────────────────────────
    // Structurally inert unless MM_LINK_LLM_PASS=1 AND a modelLayer is
    // injected. When active it judges the borderline pairs and records the
    // verdicts as link / link_reject rows (same deterministic ids).
    if (llmPassEnabled() && borderline.length) {
      // MM-90: the judge needs a model layer with call() AND a prompt store
      // for the 'link-judge' slot. Either missing is a VISIBLE degradation
      // (summary.link.degraded), never a silent no-op (MM-89 lesson).
      if (!modelLayer || typeof modelLayer.call !== 'function' || !judgePromptStore) {
        summary.link.degraded = {
          pairs: borderline.length,
          reason:
            !modelLayer || typeof modelLayer.call !== 'function'
              ? 'MM_LINK_LLM_PASS=1 but no modelLayer.call injected; pass degraded to off'
              : 'MM_LINK_LLM_PASS=1 but no promptStore with getEffectiveText/promptHash injected; pass degraded to off',
        };
      } else {
        summary.link.llm = true;
        try {
          const promptText = await judgePromptStore.getEffectiveText(userId, 'link-judge');
          const promptHash = await judgePromptStore.promptHash(userId, 'link-judge');
          const input = `${promptText}\n\nPAIRS\n${JSON.stringify(borderline.map((p) => ({ a: p.a, b: p.b, shared: p.shared })))}`;
          const { verdict } = await modelLayer.call('link', { input, userId, promptHash });
          if (verdict && verdict.disabled) {
            // Genuinely disabled (e.g. no linkJudgeModel configured): the
            // reason travels into the summary, the pass proposes nothing.
            summary.link.degraded = {
              pairs: borderline.length,
              reason: verdict.reason || 'zero-llm (no linkJudgeModel configured)',
            };
          }
          const raw = verdictText(verdict);
          let verdicts = [];
          try {
            verdicts = JSON.parse(
              String(raw).match(/\[[\s\S]*\]/) ? String(raw).match(/\[[\s\S]*\]/)[0] : '[]',
            );
          } catch (_) {
            verdicts = [];
          }
          for (const v of Array.isArray(verdicts) ? verdicts : []) {
            const key = pairKey(v && v.a, v && v.b);
            if (!key || rejected.has(key) || existingLinks.has(key)) continue;
            const row =
              v.approve === true
                ? {
                    id: linkId(v.a, v.b),
                    kind: 'link',
                    a: v.a,
                    b: v.b,
                    an: v.a,
                    bn: v.b,
                    why: `llm: ${v.why || 'related pages'}`,
                    date: new Date().toISOString().slice(0, 10),
                  }
                : {
                    id: linkRejectId(v.a, v.b),
                    kind: 'link_reject',
                    a: v.a,
                    b: v.b,
                    date: new Date().toISOString().slice(0, 10),
                    reason: v.why || 'llm: not related',
                  };
            if (existingIds.has(row.id)) continue;
            try {
              await store.appendRow(userId, row);
              existingIds.add(row.id);
              if (row.kind === 'link') summary.link.appended++;
              // MM-110: a link_reject is negative memory, but the pair is
              // still touched (the projection must drop any stale edge).
              touchSlug(row.a);
              touchSlug(row.b);
            } catch (e) {
              summary.errors.push({ pass: 'llm', id: row.id, error: e.message });
            }
          }
        } catch (e) {
          summary.errors.push({ pass: 'llm', error: e.message });
        }
      }
    }

    return summary;
  }

  return { runPass };
}

module.exports = {
  createLinkGrowth,
  TOKEN_OVERLAP_MIN,
  TOKEN_OVERLAP_MIN_RATIO,
  LINKS_PER_SLUG_CAP,
  LINK_RUN_BUDGET,
  NOISE_THRESHOLD,
};
