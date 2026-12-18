'use strict';
// link-growth.js — MM-65 (card BE-12): the work-graph link layer, growth half.
// MM-112: the LLM pair judgment is the DEFAULT decision path. The proven
// algorithm from mcp/memory/lib/work-graph.js (READ ONLY reference) is ported
// here: semantic candidate generation (MM-68 embedding infrastructure), a
// deterministic pre-filter (the MM-108 token-overlap pass), PER-PAIR LLM
// judgment (the reference pairCheck, work-graph.js line 1961) and verdict
// memory (the reference linkKnowledge, work-graph.js line 1430).
//
// The nightly growth pass:
//
//   1. COOCCUR (always on, zero-LLM): two pages whose lesson rows were born in
//      the SAME conversation are related by provenance. Ported pattern from
//      mcp/memory/lib/work-graph.js cooccurRowsFrom: rows {kind:'cooccur',
//      id:md5('cooccur|'+a+'|'+b+'|'+conv), a, b, conv, n}, a<b sorted.
//      Idempotent: the id is deterministic, so a replay appends nothing new
//      (store.appendRow dedupes on (userId, id); this pass also pre-filters
//      existing ids so `appended` counts honestly).
//
//   2. CANDIDATE GENERATION — the union of two sources:
//      a. SEMANTIC: for each slug, the top-K similar slugs by embedding cosine
//         via the MM-68 infrastructure (product-b/embeddings.js
//         createSemanticLeg / core/vector-search.js, collection mm_embeddings).
//         Proven constants from the reference (RELINK_TOP_K / RELINK_THRESHOLD):
//         topK=6, threshold=0.6 (vectorSearch.query has no threshold param, so
//         returned scores are filtered here: score >= candidateThreshold).
//         The semantic leg is built INSIDE the pass from store.db() + config
//         (zero route changes). REQUIRES embeddings ON
//         (memory.mm.embeddings.enabled === true). When embeddings are off the
//         pass DEGRADES VISIBLY: summary.link.degraded carries the reason, the
//         deterministic pre-filter still runs, the judge only decides
//         pre-filter candidates. Never a silent success.
//      b. DETERMINISTIC PRE-FILTER: the MM-99/MM-108 token-overlap pass (IDF
//         noise filter kept as-is) generates candidate pairs; a pair proceeds
//         to the judge only when it shares >= preFilterMinRareTokens (default
//         2) rare (non-noise) tokens OR it is a semantic candidate.
//
//   3. LLM PAIR JUDGMENT (DEFAULT ON, judgeEnabled): PER-PAIR, one model call
//      per undecided candidate pair — the reference pairCheck shape, ported
//      faithfully: input "PAGE A\n<brief>\n\nPAGE B\n<brief>\n\nPROPOSED
//      REASON: <why>", the prompt from the prompt-store slot 'link-judge'
//      (its default text is the exact reference work-graph-pair-prompt.md),
//      verdict JSON {"follow": boolean, "why": string}. A verdict is accepted
//      only when follow === true AND why.length >= 8 after trim; why is
//      trimmed to the first 18 whitespace tokens (reference: 200-token
//      replies were eaten by the reasoning block; MM caps at 18 tokens /
//      120 chars). The call goes through the MM model layer:
//      modelLayer.call('link', { input, userId, promptHash }) (tier key
//      linkJudgeModel, MM-89/MM-90). Accepted -> kind:'link' row
//      {id: linkId(a,b), kind, a, b, an, bn, why, date}; rejected ->
//      kind:'link_reject' row {id: linkRejectId(a,b), kind, a, b, date,
//      reason}. The env gate MM_LINK_LLM_PASS is REMOVED: judgeEnabled
//      (default true) replaces it. A disabled verdict from the model layer
//      (no linkJudgeModel configured) or a missing modelLayer/promptStore is
//      a VISIBLE degradation in summary.link.degraded (MM-89 lesson).
//
//   4. VERDICT MEMORY (linkKnowledge port): link/link_reject/link_invalidate
//      rows fold into Map pairKey -> accept|reject. Date-stamp tie-break rank
//      link=2 > reject=1 > invalidate=0, newest wins, ties favor accept. Pairs
//      whose winning verdict is invalidate are REMOVED (undecided again).
//      Decided pairs are NEVER re-asked unless force. NOTE: MM writes no
//      kind:'link_invalidate' rows today (no fact-refutation writer exists);
//      the reader handles them for projection parity and future-proofing.
//
//   5. CAPS (proven reference values): maxNewPerPage=3 (RELINK_MAX_NEW) new
//      ACCEPTED links per page per run; runBudget=40 judge calls per run
//      (LINK_CHECK_BUDGET). The budget is counted per DECIDED (non-skip) pair
//      and reported honestly in the summary (appended + budgetSkipped
//      accounted).
//
//   6. PROJECTION: NO second projection. Accepted rows project to see_also
//      through the existing MM-110 path: ingest-loop.js collects
//      summary.slugs from this pass and calls republishPageSeeAlso. The pass
//      reports every touched slug in summary.slugs (contract unchanged).
//
//   MM-137 (parity fix, work-graph.js:2023): the old relinkAllEntities skips
//      pages whose lifecycle is "superseded" during candidate generation.
//      MM ports the skip at the row level: a slug whose ledger rows are ALL
//      superseded (no live row left) proposes no new pairs and is excluded
//      from the candidate universe; a page with ANY live row still does.
//      Reported honestly in summary.link.supersededSkipped.
//   MM-138 (nightly relink, docs/design/2026-12-18-mm-129-nightly-relink-
//      design.md §4): a pass-local wall-clock budgetMs (default PLACEHOLDER
//      BUDGET_MS_PLACEHOLDER_MS until the first run records wall-clock) is
//      checked BETWEEN pairs (the MM-109 pattern, ingest-loop.js:606-611):
//      the run stops cleanly with link.budgetExhausted true and an honest
//      pairsRemaining count. Resumability needs no cursor: every verdict
//      persists immediately, so a cut run resumes at the next undecided pair
//      (verdict memory). Per-run wall-clock and avg seconds per judged call
//      are recorded (summary.link.wallClockMs / avgSecPerCall): the
//      measurement that settles the 2.5s vs 47s latency question (MM-124 §3).
//
// Writes go through store.appendRow — the same append-only ledger discipline
// as ingest-loop (contract v1 validated at the store boundary).

const { pairKey, cooccurId, linkId, linkRejectId } = require('../core/see-also.js');
const { tokenize } = require('../core/search.js');

// MM-99: minimum distinct shared significant tokens for the deterministic
// pre-filter, AND the minimum shared/min(|A|,|B|) ratio. Both must hold.
// (Kept as pre-filter internals; MM-112: the pre-filter now GATES judge
// candidacy, it no longer writes link rows by itself.)
const TOKEN_OVERLAP_MIN = 3;
const TOKEN_OVERLAP_MIN_RATIO = 0.3;
// MM-99: keep at most this many candidate links per slug (top-K by overlap
// strength) and at most this many link rows appended per run. MM-112:
// the operative cap is the judge budget runBudget (default LINK_CHECK_BUDGET).
const LINKS_PER_SLUG_CAP = 8;
const LINK_RUN_BUDGET = 500;
// MM-108: corpus-frequency (IDF-style) noise filter. A token whose document
// frequency exceeds noiseThreshold * slugCount carries no pair signal: it
// occurs in so many signatures that sharing it proves nothing. The default
// lives HERE and only here (the option below mirrors overlapMin's pattern);
// config wiring: memory.mm.ingest.passes.linkGrowth.noiseThreshold.
const NOISE_THRESHOLD = 0.02;

// MM-112: the proven reference constants (mcp/memory/lib/work-graph.js).
const RELINK_TOP_K = 6; // reference RELINK_TOP_K: semantic candidates per slug
const RELINK_THRESHOLD = 0.6; // reference RELINK_THRESHOLD: cosine floor
const RELINK_MAX_NEW = 3; // reference RELINK_MAX_NEW: new accepted links/page/run
const LINK_CHECK_BUDGET = 40; // reference LINK_CHECK_BUDGET: judge calls/run
const PREFILTER_MIN_RARE_TOKENS = 2; // MM-112: deterministic plausibility bar
const JUDGE_ENABLED_DEFAULT = true; // MM-112: the judge is the DEFAULT path
// MM-138: the pass-local wall-clock budget default. PLACEHOLDER until the
// first scheduled run records wall-clock (summary.link.wallClockMs /
// avgSecPerCall settle the 2.5s vs 47s question, MM-124 §3): 900000 = 15
// minutes, the design doc's proposed value (§4). Override: the
// memory.mm.ingest.passes.linkGrowth.budgetMs yaml knob or runPass({ budgetMs }).
const BUDGET_MS_PLACEHOLDER_MS = 900000;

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

// ── MM-112: verdict memory (linkKnowledge port, work-graph.js line 1430) ─────
//
// All decided unordered pairs: Map "a|b" -> "accept" | "reject". Newest row
// wins (by date; tie-break rank link=2 > reject=1 > invalidate=0, ties favor
// the HIGHER rank, so a same-date tie accepts), so a forced re-check may flip
// a verdict legitimately while the old one stays in history. A pair whose
// winning verdict is invalidate is REMOVED from the map = undecided: the pass
// may re-propose it and a fresh verdict outranks the invalidation.
// NOTE: MM writes no kind:'link_invalidate' rows today; this reader handles
// them for projection parity (core/see-also.js reads the same kinds) and for
// the future fact-refutation writer.
function linkKnowledge(rows) {
  const k = new Map();
  const isLink = (r) => r && r.kind === 'link';
  const isReject = (r) => r && r.kind === 'link_reject';
  const isInval = (r) => r && r.kind === 'link_invalidate';
  const rank = (r) => (isLink(r) ? 2 : isReject(r) ? 1 : 0); // eslint-disable-line no-nested-ternary
  const stamp = (r) => `${String(r.date || '')}|${rank(r)}`;
  for (const r of rows || []) {
    const key = r && typeof r.a === 'string' && typeof r.b === 'string' ? pairKey(r.a, r.b) : '';
    if (!key || !(isLink(r) || isReject(r) || isInval(r))) continue;
    const prev = k.get(key);
    // >= : a later row wins; an equal-date row wins only on the higher rank
    // (tie-break favors accept, exactly the reference semantics).
    if (!prev || stamp(r) >= prev.stamp) {
      const verdict = isLink(r) ? 'accept' : isReject(r) ? 'reject' : 'invalidate'; // eslint-disable-line no-nested-ternary
      k.set(key, { verdict, stamp: stamp(r) });
    }
  }
  for (const [key, v] of [...k]) {
    if (v.verdict === 'invalidate') k.delete(key);
    else k.set(key, v.verdict);
  }
  return k;
}

// ── MM-112: pageBrief + pairCheck ports (work-graph.js lines 1955/1961) ──────

/**
 * The first lines of a page, enough for the pair check to judge what it is
 * about (reference pageBrief: name + appliesWhen + first 4 retrospective
 * lines, inline links stripped, capped at 900 chars). The MM equivalent:
 * name/subject line + the first few facts/lessons, markdown links replaced by
 * their text, ~900 chars.
 */
function pageBrief(page) {
  const p = page || {};
  const facts = (p.facts || [])
    .filter((f) => f && f.lifecycle !== 'tombstone' && typeof f.text === 'string')
    .map((f) => f.text)
    .slice(0, 4);
  const stripLinks = (t) => String(t).replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  return [
    `Name: ${p.name || p.slug || ''}`,
    p.subject ? `Subject: ${stripLinks(p.subject)}` : '',
    ...facts.map((t) => `- ${stripLinks(t)}`),
  ]
    .filter(Boolean)
    .join('\n')
    .slice(0, 900);
}

/**
 * pairCheck port (work-graph.js line 1961). PER-PAIR verdict via the MM model
 * layer: modelLayer.call('link', { input, userId, promptHash }). Input format
 * mirrors the reference exactly:
 *   "PAGE A\n<brief>\n\nPAGE B\n<brief>\n\nPROPOSED REASON: <why>"
 * Returns { follow, why } or null when the answer is unusable. Acceptance
 * rule (reference): follow === true AND why.length >= 8 after trim; why is
 * whitespace-normalized and trimmed to the first 18 tokens (the reference
 * caps the stored why at 120 chars; MM keeps the same 120-char ceiling).
 */
async function pairCheck({
  pageA,
  pageB,
  proposedWhy,
  promptText,
  promptHash,
  modelLayer,
  userId,
}) {
  const input = `${promptText}\n\nPAGE A\n${pageBrief(pageA)}\n\nPAGE B\n${pageBrief(pageB)}\n\nPROPOSED REASON: ${proposedWhy || '(none)'}`;
  const { verdict } = await modelLayer.call('link', { input, userId, promptHash });
  if (verdict && verdict.disabled) return { disabled: true, reason: verdict.reason || null };
  const raw = verdictText(verdict);
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let d = null;
  const trimmed = raw.trimStart();
  try {
    d = JSON.parse(trimmed.startsWith('{') ? trimmed : `{${trimmed}`);
  } catch (_) {
    d = null; // unusable answer: the reference parseJsonObject returns null too
  }
  if (!d || typeof d.follow !== 'boolean') return null;
  const why = String(d.why || '')
    .replace(/\s+/g, ' ')
    .trim();
  return {
    follow: d.follow && why.length >= 8,
    why: why.split(/\s+/).slice(0, 18).join(' ').slice(0, 120),
  };
}

function createLinkGrowth({
  store,
  modelLayer,
  promptStore,
  appConfig,
  overlapMin: _overlapMin,
  overlapMinRatio,
  perSlugCap,
  runBudget,
  noiseThreshold,
  // MM-112 knobs (config block memory.mm.ingest.passes.linkGrowth).
  candidateTopK,
  candidateThreshold,
  maxNewPerPage,
  judgeEnabled,
  preFilterMinRareTokens,
  // MM-138: pass-local wall-clock budget (ms). runPass({ budgetMs }) wins
  // over this construction option, which wins over the PLACEHOLDER default.
  budgetMs,
  // MM-70: per-user override of the judge toggle. runPass({ userId, judgeEnabled })
  // wins over the construction option (which carries the yaml ceiling); the
  // ingest loop resolves it from the per-user pass prefs. undefined/absent
  // keeps the construction value (ceiling), same explicit-boolean discipline.
  runJudgeEnabled: _runJudgeEnabled,
  // Test-injection override: a semantic leg shaped like
  // createSemanticLeg()'s { vectorSearch, embedder }, or null to force the
  // degraded path. An injected leg WINS over the config-driven leg; when the
  // option is absent (undefined) the leg is constructed from store.db() +
  // appConfig through the EXISTING MM-68 path.
  semanticLeg,
} = {}) {
  if (!store || typeof store.appendRow !== 'function' || typeof store.listRows !== 'function') {
    throw new Error('link-growth: a store with appendRow/listRows is required');
  }
  // MM-99: tunables, defaults are the module constants above. MM-112:
  // overlapMin is accepted for config compatibility but NOT consulted (the
  // pre-filter bar is preFilterMinRareTokens).
  const minRatio = Number.isFinite(overlapMinRatio) ? overlapMinRatio : TOKEN_OVERLAP_MIN_RATIO;
  const slugCap = Number.isFinite(perSlugCap) ? perSlugCap : LINKS_PER_SLUG_CAP;
  // MM-112: the judge budget defaults to the PROVEN LINK_CHECK_BUDGET (40),
  // not the legacy append budget. The knob overrides it per-run from yaml.
  const budget = Number.isFinite(runBudget) ? runBudget : LINK_CHECK_BUDGET;
  // MM-108: tunable, default is the module constant above (ONE definition).
  const noiseT = Number.isFinite(noiseThreshold) ? noiseThreshold : NOISE_THRESHOLD;
  // MM-112: the six knobs, proven reference values as defaults.
  const topK = Number.isFinite(candidateTopK) ? candidateTopK : RELINK_TOP_K;
  const threshold = Number.isFinite(candidateThreshold) ? candidateThreshold : RELINK_THRESHOLD;
  const maxNew = Number.isFinite(maxNewPerPage) ? maxNewPerPage : RELINK_MAX_NEW;
  // MM-70: run-level resolution; per-run override (MM-70, pass prefs) beats
  // the construction option (yaml ceiling), which beats the module default.
  const judgeOnRun = (override) => {
    if (typeof override === 'boolean') return override;
    if (typeof judgeEnabled === 'boolean') return judgeEnabled;
    return JUDGE_ENABLED_DEFAULT;
  };
  const minRare = Number.isFinite(preFilterMinRareTokens)
    ? preFilterMinRareTokens
    : PREFILTER_MIN_RARE_TOKENS;
  // MM-138: the pass-local wall-clock budget. Positive finite number wins;
  // anything else keeps the PLACEHOLDER default (documented as such until
  // the first run records wall-clock).
  const budgetMsDefault =
    Number.isFinite(budgetMs) && budgetMs > 0 ? budgetMs : BUDGET_MS_PLACEHOLDER_MS;
  // MM-90: the judge's prompt comes from the prompt-store slot 'link-judge'
  // (the same per-user discipline as the ingestion passes). Without a store
  // the judge is not constructed: the pass records a visible degradation
  // instead of guessing a prompt (MM-89 lesson).
  const judgePromptStore =
    promptStore &&
    typeof promptStore.getEffectiveText === 'function' &&
    typeof promptStore.promptHash === 'function'
      ? promptStore
      : null;

  // MM-112: the semantic leg. An injected `semanticLeg` (tests) wins;
  // `null` forces the degraded path; undefined (the default) constructs the
  // leg from store.db() + appConfig through the EXISTING MM-68 path
  // (createSemanticLeg reads appConfig.memory.mm.embeddings and returns null
  // when embeddings are disabled). Construction happens once, lazily, at
  // run time.
  let injectedLeg = semanticLeg;
  let legCache = null;
  function resolveSemanticLeg() {
    if (injectedLeg !== undefined) return injectedLeg; // null forces the degraded path
    try {
      const { createSemanticLeg } = require('./embeddings.js');
      const db = typeof store.db === 'function' ? store.db() : null;
      legCache = createSemanticLeg({ db, appConfig });
    } catch (_e) {
      legCache = null;
    }
    injectedLeg = legCache;
    return injectedLeg;
  }

  /**
   * runPass({ userId, force?, budgetMs? }) -> { cooccur: {proposed, appended}, link: {...}, slugs, errors }
   * Idempotent: re-running produces the same row ids and appends zero new rows.
   * force: re-litigate decided pairs (the reference --relink); newer verdict
   * rows outrank older ones, history keeps both.
   * MM-138: budgetMs (positive ms) overrides the construction budget for
   * this run; the pass checks the wall clock BETWEEN pairs (never mid-call,
   * the MM-109 pattern) and stops cleanly with link.budgetExhausted true.
   * MM-138: dryRun counts what WOULD be judged and writes nothing.
   */
  async function runPass(args) {
    const a = args || {};
    if (typeof a.userId !== 'string' || !a.userId) {
      throw new Error('link-growth: runPass requires a non-empty userId');
    }
    const userId = a.userId;
    const force = a.force === true;
    // MM-138: per-run wall-clock budget override (MM-109 pattern: the run
    // option beats the construction option, which beats the placeholder).
    const runBudgetMs =
      Number.isFinite(a.budgetMs) && a.budgetMs > 0 ? a.budgetMs : budgetMsDefault;
    const dryRun = a.dryRun === true;
    const runStart = Date.now();
    // MM-138: checked BETWEEN pairs, never mid-call (the MM-109 discipline,
    // ingest-loop.js:606-611). force bypasses the budget (the manual full
    // run, mm-admin.js link-run --force).
    const budgetExceeded = () => !force && Date.now() - runStart >= runBudgetMs;
    // MM-70: per-user judge override from the pass prefs (the loop resolves
    // it); absent => the construction option (ceiling) stands.
    const judgeOn = judgeOnRun(a.judgeEnabled);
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
        // MM-112: honest judge accounting. Identity:
        // appended + rejected + capped + budgetSkipped + judgeSkipped = proposed.
        judged: 0, // decided (non-skip) pairs this run = the budget meter
        rejected: 0, // decided pairs the judge refused (link_reject rows)
        judgeSkipped: 0, // candidates the judge could not decide (disabled / no injection)
        semanticCandidates: 0, // pairs from the semantic leg (post threshold)
        // MM-137: slugs excluded from candidate generation because every
        // ledger row on the slug is superseded (work-graph.js:2023 parity).
        supersededSkipped: 0,
        // MM-138: honest cut accounting. budgetExhausted is true only when
        // the wall-clock budget stopped the run; pairsRemaining is the
        // backlog (proposed minus judged) the next run resumes at.
        budgetExhausted: false,
        pairsRemaining: 0,
        // MM-138: the latency measurement (settles the 2.5s vs 47s question,
        // MM-124 §3): total wall-clock of this run and the average seconds
        // per DECIDED pair (null when nothing was judged).
        wallClockMs: 0,
        avgSecPerCall: null,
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
    // MM-137 (parity fix, port of work-graph.js:2023): the old relink scan
    // skips pages with lifecycle === "superseded". MM's equivalent: a slug
    // whose ledger rows are ALL superseded (no live row left) has nothing
    // to propose links FROM, so it leaves the candidate universe entirely;
    // a slug with ANY live row still participates (the card's acceptance:
    // "a page whose live rows are all superseded proposes no new pairs; a
    // page with any live row still does"). Row-level because the pass builds
    // signatures from rows and pages; a superseded page whose rows were
    // superseded away is exactly the dead-statement page the old scan skipped.
    const liveSlugSet = new Set(
      allRows
        .filter(
          (r) =>
            r && r.kind === undefined && r.lifecycle !== 'superseded' && r.entity && r.entity.slug,
        )
        .map((r) => r.entity.slug),
    );
    const supersededSlugs = new Set(
      [
        ...new Set(
          allRows
            .filter((r) => r && r.kind === undefined && r.entity && r.entity.slug)
            .map((r) => r.entity.slug),
        ),
      ].filter((s) => !liveSlugSet.has(s)),
    );
    const existingIds = new Set(allRows.map((r) => r && r.id).filter(Boolean));
    // MM-112: verdict memory (linkKnowledge port). Decided pairs are NEVER
    // re-asked unless force; pairs whose winning verdict is invalidate are
    // absent from the map (undecided again).
    const known = linkKnowledge(allRows);
    const decided = (key) => known.has(key);
    // MM-99: the current per-slug link degree, so perSlugCap constrains the
    // TOTAL degree of a slug across runs (kept as a pre-filter internal).
    const degree = new Map();
    for (const r of allRows) {
      if (!r || r.kind !== 'link') continue;
      degree.set(r.a, (degree.get(r.a) || 0) + 1);
      degree.set(r.b, (degree.get(r.b) || 0) + 1);
    }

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

    // ── 2a. signatures + the deterministic pre-filter (MM-99/MM-108) ────────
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

    // MM-137: the candidate universe. Slugs whose rows are all superseded
    // leave the universe (the old scan's page skip, work-graph.js:2023);
    // the count is reported, never silent.
    const slugs = [...sigBySlug.keys()].filter((s) => !supersededSlugs.has(s)).sort();
    summary.link.supersededSkipped = [...sigBySlug.keys()].filter((s) =>
      supersededSlugs.has(s),
    ).length;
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

    // Pre-filter candidates: pairs sharing >= minRare RARE tokens (the MM-112
    // plausibility bar, default 2) AND the MM-99 ratio floor. MM-112: this is
    // now a GATE for judge candidacy, not a link writer. overlapMin is NOT
    // consulted: preFilterMinRareTokens is the effective rare-token bar
    // (binding ruling: >= 2 shared rare tokens). The ratio floor guards
    // short signatures that share incidental vocabulary.
    const prefilter = [];
    for (let i = 0; i < slugs.length; i++) {
      for (let j = i + 1; j < slugs.length; j++) {
        const x = slugs[i],
          y = slugs[j];
        const key = pairKey(x, y);
        if (!key || (decided(key) && !force)) continue; // verdict memory: decided once, free forever
        const tx = sigBySlug.get(x).tokens,
          ty = sigBySlug.get(y).tokens;
        // MM-108: shared counts only NON-NOISY tokens.
        const shared = [...tx].filter((t) => ty.has(t) && !noisy.has(t)).sort();
        const ratio = shared.length / Math.min(tx.size, ty.size);
        if (shared.length >= minRare && ratio >= minRatio) {
          prefilter.push({ x, y, shared, ratio });
        } else if (process.env.MM_LINK_DEBUG) {
          console.log(
            `[link-growth] pair ${x}/${y}: shared=${shared.length} ratio=${ratio.toFixed(2)} minRare=${minRare} minRatio=${minRatio}`,
          );
        }
      }
    }

    // ── 2b. semantic candidates (MM-68 infrastructure, MM-112 default leg) ──
    const pageBySlug = new Map((pages || []).filter((p) => p && p.slug).map((p) => [p.slug, p]));
    const semanticPairs = [];
    const leg = resolveSemanticLeg();
    if (leg && leg.vectorSearch && typeof leg.vectorSearch.query === 'function') {
      for (const slug of slugs) {
        const page = pageBySlug.get(slug);
        const text = page
          ? pageBrief(page)
          : [...(sigBySlug.get(slug) || { tokens: new Set() }).tokens].join(' ');
        let hits = [];
        try {
          hits = await leg.vectorSearch.query(text, topK, { userId });
        } catch (e) {
          summary.errors.push({ pass: 'link-semantic', slug, error: e.message });
          continue;
        }
        for (const h of hits || []) {
          if (!h || h.id === slug || !Number.isFinite(h.score) || h.score < threshold) continue;
          const key = pairKey(slug, h.id);
          if (!key || (decided(key) && !force)) continue;
          if (!semanticPairs.some((p) => p.key === key)) {
            semanticPairs.push({ key, x: key.split('|')[0], y: key.split('|')[1], score: h.score });
          }
        }
      }
    } else if (!leg) {
      // MM-112 BINDING: the semantic leg REQUIRES embeddings ON. When
      // memory.mm.embeddings.enabled is not true (or the leg failed to
      // construct) the pass degrades VISIBLY: the deterministic pre-filter
      // still runs and the judge only decides pre-filter candidates.
      summary.link.degraded = {
        reason:
          'semantic leg off: memory.mm.embeddings.enabled is not true; ' +
          'candidates from deterministic pre-filter only',
      };
    }
    summary.link.semanticCandidates = semanticPairs.length;

    // ── 3. candidate union + judge (DEFAULT decision path) ──────────────────
    const candByPair = new Map();
    const addCand = (x, y, whyHint, source) => {
      const key = pairKey(x, y);
      if (!key) return;
      const prev = candByPair.get(key);
      if (prev) {
        prev.sources.push(source);
        if (!prev.whyHint && whyHint) prev.whyHint = whyHint;
        return;
      }
      candByPair.set(key, {
        key,
        x: key.split('|')[0],
        y: key.split('|')[1],
        whyHint: whyHint || '',
        sources: [source],
      });
    };
    for (const p of prefilter)
      addCand(p.x, p.y, `shared rare tokens: ${p.shared.join(' ')}`, 'prefilter');
    for (const p of semanticPairs) addCand(p.x, p.y, '', 'semantic');

    // Per-slug new-links room: maxNewPerPage (RELINK_MAX_NEW) new ACCEPTED
    // links per page per run, AND the MM-99 total-degree cap (perSlugCap).
    // Deterministic order: by pair key, so judge selection never depends on
    // iteration order.
    const perSlugNew = new Map();
    const roomLeft = (slug) =>
      maxNew - (perSlugNew.get(slug) || 0) > 0 &&
      (degree.get(slug) || 0) + (perSlugNew.get(slug) || 0) < slugCap;
    const ordered = [...candByPair.values()].sort((p, q) => p.key.localeCompare(q.key));

    // MM-112: the judge-availability checks are RUN-LEVEL, not per-pair: a
    // disabled judge, a missing injection or an exhausted budget is recorded
    // ONCE and the remaining candidates are accounted honestly (the cap
    // check stays per-pair because it depends on in-run state). Degradation
    // reasons are NOT overwritten by later causes: the FIRST visible cause
    // stands (the semantic-leg-off reason keeps its place).
    let judgeOffReason = null;
    if (ordered.length) {
      if (!judgeOn) {
        judgeOffReason =
          'judge disabled: memory.mm.ingest.passes.linkGrowth.judgeEnabled is not true ' +
          '(or the per-user pass preference linkJudge is off); zero judge calls';
      } else if (!modelLayer || typeof modelLayer.call !== 'function' || !judgePromptStore) {
        // MM-90 discipline: missing injection is a VISIBLE degradation.
        judgeOffReason =
          !modelLayer || typeof modelLayer.call !== 'function'
            ? 'judgeEnabled but no modelLayer.call injected; pass degraded to off'
            : 'judgeEnabled but no promptStore with getEffectiveText/promptHash injected; pass degraded to off';
      }
    }
    if (judgeOffReason) summary.link.degraded = summary.link.degraded || { reason: judgeOffReason };

    summary.link.proposed = ordered.length;
    // MM-112: the judge prompt is loaded ONCE per run (per-user slot, same
    // text for every pair); lazily, on the first candidate that needs it.
    let promptBundle = null;
    for (const cand of ordered) {
      if (!roomLeft(cand.x) || !roomLeft(cand.y)) {
        summary.link.capped++;
        continue;
      }
      if (judgeOffReason) {
        // The judge cannot run at all: the pair is NOT judged and NOT
        // budget-skipped (no judge call was denied by the budget). The
        // accounting identity below holds: appended + rejected + capped +
        // budgetSkipped + judgeSkipped = proposed.
        summary.link.judgeSkipped++;
        continue;
      }
      // MM-138: the pass-local wall-clock budget, checked BETWEEN pairs
      // (never mid-call). The run stops cleanly; the remaining candidates
      // are accounted as pairsRemaining, and the next run resumes at the
      // first undecided pair (verdict memory: every verdict persisted
      // immediately, so no cursor is needed).
      if (budgetExceeded()) {
        summary.link.budgetExhausted = true;
        summary.link.pairsRemaining++;
        continue;
      }
      // Run budget (LINK_CHECK_BUDGET): judge calls per run, counted per
      // DECIDED (non-skip) pair, reported honestly below.
      if (summary.link.judged >= budget) {
        summary.link.budgetSkipped++;
        continue;
      }
      // MM-138 dry run: the candidate count and the caps are already
      // computed above; a dry run records what WOULD be judged and writes
      // nothing (no prompt load, no judge call, no ledger row).
      if (dryRun) {
        summary.link.judgeSkipped++;
        continue;
      }
      if (promptBundle === null) {
        try {
          const [promptText, promptHash] = await Promise.all([
            judgePromptStore.getEffectiveText(userId, 'link-judge'),
            judgePromptStore.promptHash(userId, 'link-judge'),
          ]);
          promptBundle = { promptText, promptHash };
        } catch (e) {
          summary.errors.push({ pass: 'judge', error: e.message });
          summary.link.degraded = { reason: `prompt store failed: ${e.message}` };
          continue;
        }
        summary.link.llm = true;
      }
      // PER-PAIR judgment (the reference pairCheck shape).
      const pageA = pageBySlug.get(cand.x) || {
        slug: cand.x,
        name: (sigBySlug.get(cand.x) || {}).name,
      };
      const pageB = pageBySlug.get(cand.y) || {
        slug: cand.y,
        name: (sigBySlug.get(cand.y) || {}).name,
      };
      let result = null;
      try {
        result = await pairCheck({
          pageA,
          pageB,
          proposedWhy: cand.whyHint,
          promptText: promptBundle.promptText,
          promptHash: promptBundle.promptHash,
          modelLayer,
          userId,
        });
      } catch (e) {
        // Reference discipline: a failed pair check is a skip, never a verdict.
        summary.errors.push({ pass: 'judge', pair: cand.key, error: e.message });
        continue;
      }
      if (result && result.disabled) {
        // Genuinely disabled (e.g. no linkJudgeModel configured): the reason
        // travels into the summary, the pass proposes nothing for this pair.
        summary.link.degraded = {
          reason: result.reason || 'zero-llm (no linkJudgeModel configured)',
        };
        continue; // skip: NOT counted against the budget (no call decided)
      }
      if (!result || typeof result.follow !== 'boolean') {
        summary.errors.push({ pass: 'judge', pair: cand.key, error: 'unusable verdict' });
        continue; // skip: not counted
      }
      // DECIDED: the budget counts this pair.
      summary.link.judged++;
      if (!result.follow) summary.link.rejected++;
      const [x, y] = cand.key.split('|');
      const an = (pageBySlug.get(x) || {}).name || (sigBySlug.get(x) || {}).name || x;
      const bn = (pageBySlug.get(y) || {}).name || (sigBySlug.get(y) || {}).name || y;
      const row = result.follow
        ? {
            id: linkId(x, y),
            kind: 'link',
            a: x,
            b: y,
            an,
            bn,
            why: result.why || 'related pages',
            date: new Date().toISOString().slice(0, 10),
          }
        : {
            id: linkRejectId(x, y),
            kind: 'link_reject',
            a: x,
            b: y,
            date: new Date().toISOString().slice(0, 10),
            reason: result.why || 'not related',
          };
      if (!existingIds.has(row.id)) {
        try {
          await store.appendRow(userId, row);
          existingIds.add(row.id);
          if (row.kind === 'link') {
            summary.link.appended++;
            perSlugNew.set(cand.x, (perSlugNew.get(cand.x) || 0) + 1);
            perSlugNew.set(cand.y, (perSlugNew.get(cand.y) || 0) + 1);
          }
          // Verdict memory updated in-run: a second candidate for the same
          // pair (impossible today, the union is deduped) is not re-asked.
          known.set(cand.key, result.follow ? 'accept' : 'reject');
          // MM-110: a link_reject is negative memory, but the pair is still
          // touched (the projection must drop any stale edge).
          touchSlug(row.a);
          touchSlug(row.b);
        } catch (e) {
          summary.errors.push({ pass: 'judge', id: row.id, error: e.message });
        }
      }
    }

    // MM-138: the latency measurement. wallClockMs is the whole run's
    // wall-clock (candidate generation included); avgSecPerCall divides it
    // by the DECIDED pair count (the judge-call denominator the 2.5s vs 47s
    // question is about). Recorded on every run, including cut runs.
    summary.link.wallClockMs = Date.now() - runStart;
    summary.link.avgSecPerCall = summary.link.judged
      ? Number((summary.link.wallClockMs / 1000 / summary.link.judged).toFixed(3))
      : null;

    return summary;
  }

  return { runPass, linkKnowledge, pageBrief };
}

module.exports = {
  createLinkGrowth,
  linkKnowledge,
  pageBrief,
  pairCheck,
  TOKEN_OVERLAP_MIN,
  TOKEN_OVERLAP_MIN_RATIO,
  LINKS_PER_SLUG_CAP,
  LINK_RUN_BUDGET,
  NOISE_THRESHOLD,
  // MM-112: the proven reference constants, exported for tests/wiring.
  RELINK_TOP_K,
  RELINK_THRESHOLD,
  RELINK_MAX_NEW,
  LINK_CHECK_BUDGET,
  PREFILTER_MIN_RARE_TOKENS,
  // MM-138: the pass-local wall-clock budget PLACEHOLDER (until the first
  // run records wall-clock).
  BUDGET_MS_PLACEHOLDER_MS,
};
