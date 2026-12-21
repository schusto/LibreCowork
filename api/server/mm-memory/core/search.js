'use strict';
// search.js — MM core card C6: hybrid search core (RRF fusion + rankWeight).
//
// Spec sources (normative): docs/design/mm-epic-core.md §1 (hybrid search:
// semantic + exact keyword legs fused by Reciprocal Rank Fusion; rankWeight():
// attested bypass sourceWeight, inferred penalise-only curve; superseded pages
// hidden by default with labelled shadow entries) and §2 constraint 3 (no
// Qdrant/SQLite specifics in core interfaces: the vector engine sits behind an
// injected function). Contract v1 mm-contract-v1.md §5.3 (SearchRequest) and
// §5.4 (SearchHit).
//
// The core NEVER imports a vector engine, an operational store, or a product.
// A product injects:
//   - vectorSearch(query, limit) -> [{id, score}]   (the semantic leg)
//   - keywordSearch(query, limit) -> [{id, score}]  (optional; default in-core
//     token-overlap scorer over injected documents)
//   - documents: { [id]: contract-shaped row }      (for hit projection)
//   - config via MEMORY_SEARCH_CONFIG env JSON      (k, weights, stopwords)
//
// Conventions follow core/lifecycle.js: stdlib-only, env-JSON config,
// degrade-not-throw on bad config, pure functions where possible.

// ── Config (env JSON, neutral defaults, degrade-not-throw) ──────────────────
// The stopword list is per-language config (C7 pattern): the default is a
// generic English list; any product with other content languages overrides it
// wholesale via MEMORY_SEARCH_CONFIG={"stopwords":[...]}. The core contains no
// language-specific logic beyond this one default list.
const DEFAULT_CONFIG = Object.freeze({
  rrfK: 60, // RRF constant (the standard value)
  legWeights: { semantic: 1, keyword: 1 },
  stopwords: Object.freeze([
    'the',
    'a',
    'an',
    'and',
    'or',
    'but',
    'of',
    'to',
    'in',
    'on',
    'for',
    'with',
    'is',
    'are',
    'was',
    'were',
    'be',
    'been',
    'being',
    'this',
    'that',
    'these',
    'those',
    'it',
    'its',
    'as',
    'at',
    'by',
    'from',
    'into',
    'about',
    'how',
    'what',
    'when',
    'where',
    'why',
    'which',
    'who',
    'do',
    'does',
    'did',
    'can',
    'will',
    'would',
    'should',
    'could',
    'not',
    'no',
    'yes',
    'if',
    'then',
    'than',
    'so',
    'we',
    'you',
    'i',
    'he',
    'she',
    'they',
    'them',
    'his',
    'her',
    'our',
    'your',
    'their',
  ]),
  minTokenLength: 3, // tokens shorter than this carry no signal
  assumptionFactor: 0.7, // lifecycle=assumption penalty (weighted down, never dropped)
  sourceWeightFloor: 0.7, // inferred-row weight at sources=1
  sourceWeightStep: 0.15, // log2 step: s=1 -> 0.70, s=2 -> 0.85, s>=3 -> 1.00
  attestedWeight: 1, // attested bypass value
  defaultLimit: 10, // contract maximum
});

function loadConfig() {
  const raw = process.env.MEMORY_SEARCH_CONFIG;
  if (!raw) return { ...DEFAULT_CONFIG };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') throw new Error('not an object');
    const merged = { ...DEFAULT_CONFIG, ...parsed };
    merged.legWeights = { ...DEFAULT_CONFIG.legWeights, ...(parsed.legWeights || {}) };
    return merged;
  } catch (_) {
    return { ...DEFAULT_CONFIG }; // malformed config degrades, never throws
  }
}

// ── Tokenization (language-neutral: whitespace/punctuation only) ────────────
// Deliberately simple: lowercase, split on non-letter/digit runs, drop
// stopwords (config) and short tokens. No stemming, no language branches;
// content languages arrive through the configured stopword list.
function tokenize(text, cfg) {
  if (!text || typeof text !== 'string') return [];
  const stop = new Set((cfg || loadConfig()).stopwords);
  const minLen = (cfg || DEFAULT_CONFIG).minTokenLength;
  // Language-neutral: lowercase, strip punctuation EXCEPT the hyphen (Swedish
  // compounds like "malmö-blåa" and diacritic letters åäö must survive — an
  // ASCII-only split would shred them). Split on whitespace, drop stopwords and
  // tokens shorter than minLen. Mirrors the live tokenizer's semantics so the
  // C9 parity proof holds for Swedish content.
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= minLen && !stop.has(t));
}

// ── Prefix match (MM-119 batch-1 review fix, Erik 2026-12-18) ───────────────
// One shared matcher for every scorer in this module: a token counts when it
// is EXACTLY equal to the query token, or when either side is a prefix of the
// other. The minimum length is the config's minTokenLength (>= 3 by default):
// shorter fragments carry no signal and would add noise (the card's rule).
// Rationale: whole-word equality made typed searches like 'syst' miss pages
// containing 'system'. The client refile search uses the same rule over the
// mirrored tokenizer (client grouping.ts) so the two scorers cannot drift
// (the MM-81 lesson: one implementation, every host uses it).
function tokenMatches(haystackToken, queryToken, minLen) {
  if (typeof haystackToken !== 'string' || typeof queryToken !== 'string') return false;
  const min = Number.isInteger(minLen) && minLen > 0 ? minLen : 3;
  if (queryToken.length < min) return false;
  if (haystackToken === queryToken) return true;
  return haystackToken.startsWith(queryToken) || queryToken.startsWith(haystackToken);
}

// ── RRF fusion ───────────────────────────────────────────────────────────────
/**
 * Fuse two ranked legs (each already sorted best-first) by rank position,
 * not raw score — that is what makes RRF safe across lists whose scores live
 * on incompatible scales (cosine similarity vs. token-overlap count).
 *
 * score(id) = Σ_legs weight_leg * rankWeight(row_id) / (k + rank + 1)
 *
 * @param {Array<{id, score}>} semanticHits  leg 0 (index = rank)
 * @param {Array<{id, score}>} keywordHits   leg 1
 * @param {object} [opts] { k, weights: {semantic, keyword}, rowWeight(id)->number }
 * @returns {Array<{id, score, matchedVia: number[]}>} best-first. Fused scores
 *   are comparable only within one result list; they are NOT bounded to 0-1.
 */
function fuse(semanticHits, keywordHits, opts = {}) {
  const cfg = loadConfig();
  const k = Number.isFinite(opts.k) ? opts.k : cfg.rrfK;
  const weights = { ...cfg.legWeights, ...(opts.weights || {}) };
  const rowWeight = typeof opts.rowWeight === 'function' ? opts.rowWeight : () => 1;
  // MM-68 (BE-14): deterministic tie-break. The fused score is a sum of
  // rationals; without a stable comparator, equal scores fall back to Map
  // insertion order (semantic leg first), which varies with leg composition.
  // Ties now break by id ascending, so identical index state yields a
  // byte-identical ranking (same determinism doctrine as the adapter's
  // {score: -1, slug: 1} sort).
  const byIdAsc = (a, b) => {
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return 0;
  };

  const merged = new Map();
  const legs = [
    { list: semanticHits || [], w: weights.semantic },
    { list: keywordHits || [], w: weights.keyword },
  ];
  legs.forEach((leg, listIdx) => {
    leg.list.forEach((item, rank) => {
      const id = item && item.id;
      if (id === undefined || id === null) return;
      const entry = merged.get(id) || { id, score: 0, matchedVia: [] };
      const contrib = (leg.w * rowWeight(id)) / (k + rank + 1);
      entry.score += contrib;
      entry.matchedVia.push(listIdx);
      merged.set(id, entry);
    });
  });
  return [...merged.values()].sort((a, b) => b.score - a.score || byIdAsc(a, b));
}

// ── rankWeight ───────────────────────────────────────────────────────────────
/**
 * Ranking weight for one contract-shaped row (provenance/attested/lifecycle/
 * sources). Attested rows bypass the source-count penalty entirely: a fact the
 * owner stated once is fully confirmed by the only authoritative source.
 * Inferred rows take a penalise-only curve: weight <= 1, never boosted above
 * the attested baseline (s=1 -> 0.70, s=2 -> 0.85, s>=3 -> 1.00).
 * lifecycle=assumption takes an extra factor: weighted down, never dropped.
 */
function rankWeight(row) {
  const cfg = loadConfig();
  const r = row || {};
  const attested = r.attested === true || (r.provenance && r.provenance.type === 'attested');
  let base;
  if (attested) {
    base = cfg.attestedWeight;
  } else {
    const n = typeof r.sources === 'number' && r.sources >= 1 ? r.sources : 1;
    base = Math.min(1, cfg.sourceWeightFloor + cfg.sourceWeightStep * Math.log2(n));
  }
  return r.lifecycle === 'assumption' ? base * cfg.assumptionFactor : base;
}

// ── Default keyword scorer (over injected documents) ─────────────────────────
/**
 * Token-overlap ranking: for each document, count how many distinct query
 * tokens appear in its haystack (keywords + name + summary + slug). A BM25
 * stand-in; scores are overlap counts, meaningful only for ordering within
 * this leg. Language-neutral: tokenization is whitespace/punctuation based,
 * the stopword list is config.
 */
function defaultKeywordSearch(query, limit, documents, cfg) {
  const c = cfg || loadConfig();
  const tokens = tokenize(query, c);
  if (!tokens.length) return [];
  const out = [];
  for (const [id, doc] of Object.entries(documents || {})) {
    const d = doc || {};
    const haystack = [
      Array.isArray(d.keywords) ? d.keywords.join(' ') : '',
      d.name,
      d.summary,
      d.slug,
      d.applies_when,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    const haystackTokens = tokenize(haystack, c);
    const overlap = tokens.reduce(
      (n, t) => n + (haystackTokens.some((h) => tokenMatches(h, t, c.minTokenLength)) ? 1 : 0),
      0,
    );
    if (overlap > 0) out.push({ id, score: overlap });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, limit);
}

// ── Filters ──────────────────────────────────────────────────────────────────
function passesFilters(doc, filters) {
  const f = filters || {};
  const d = doc || {};
  if (f.attestedOnly === true && d.attested !== true) return false;
  if (f.lifecycle && d.lifecycle !== f.lifecycle) return false;
  if (Array.isArray(f.scopes) && f.scopes.length && !f.scopes.includes(d.scope)) return false;
  if (Array.isArray(f.tags) && f.tags.length && !f.tags.every((t) => (d.tags || []).includes(t)))
    return false;
  if (f.userId && d.userId && d.userId !== f.userId) return false;
  return true;
}

// ── SearchHit projection (contract v1 §5.4) ──────────────────────────────────
// Which legs matched, as the contract label. Extracted from a nested
// ternary (no-nested-ternary); same three-way logic, same order.
function matchedViaLabel(matchedVia) {
  if (matchedVia.length === 2) return 'semantic+keyword';
  return matchedVia[0] === 0 ? 'semantic' : 'keyword';
}

function projectHit(doc, fusedScore, matchedVia, related) {
  const d = doc || {};
  const hit = {
    slug: d.slug,
    name: d.name || d.slug,
    matched_via: matchedViaLabel(matchedVia),
    score: fusedScore,
  };
  // MM-65 (BE-12): additive contract change - an OPTIONAL `related` field
  // (array of {slug, type, why}) carrying the page's related/cooccur see_also
  // edges. Absent when the page has no graph edges (backward compatible).
  if (Array.isArray(related) && related.length) {
    hit.related = related.map((e) => ({ slug: e.to, type: e.type, why: e.why }));
  }
  if (d.type !== undefined) hit.type = d.type;
  if (d.scope !== undefined) hit.scope = d.scope;
  if (d.lifecycle !== undefined) hit.lifecycle = d.lifecycle;
  if (d.attested !== undefined) hit.attested = d.attested;
  if (d.attested_from !== undefined) hit.attested_from = d.attested_from;
  if (typeof d.sources === 'number' && d.sources >= 1) hit.sources = d.sources;
  if (d.applies_when !== undefined) hit.applies_when = d.applies_when;
  if (Array.isArray(d.keywords)) hit.keywords = d.keywords;
  if (d.summary !== undefined) hit.summary = d.summary;
  // COW-90: additive contract change - OPTIONAL freshness fields so the
  // harness supervisor's AGED nudge survives the Qdrant -> MM migration.
  // Present only when the underlying document carries them (rows:
  // valid_from/invalid_at; page projections: updated/valid_from/invalid_at).
  // Absent keeps the hit backward compatible with contract v1 §5.4.
  if (d.updated !== undefined) hit.updated = d.updated;
  if (d.valid_from !== undefined) hit.valid_from = d.valid_from;
  if (d.invalid_at !== undefined) hit.invalid_at = d.invalid_at;
  return hit;
}

// ── hybridSearch: the injected-engine pipeline ───────────────────────────────
/**
 * Run one hybrid search.
 *
 * @param {object} request  contract-shaped SearchRequest subset:
 *   { query, limit?, score_threshold?, include_superseded?, filters? }
 *   filters: { attestedOnly?, lifecycle?, scopes?, tags?, userId? }
 * @param {object} deps  injected by the product:
 *   { vectorSearch?: (query, limit) => Promise<Array<{id, score}>>,
 *     keywordSearch?: (query, limit) => Promise<Array<{id, score}>>,
 *     documents?: { [id]: contract-shaped row },
 *     supersedeEdges?: Array<{loser, winner, validity?}> }
 * @returns {Promise<{hits: SearchHit[], shadows: Array<{loser_slug, winner_slug, validity?}>}>}
 *
 * Degrade-not-throw: a failing or absent vector engine degrades to no semantic
 * results (the keyword leg still runs); an absent documents map yields empty
 * hits rather than a throw.
 */
async function hybridSearch(request, deps = {}) {
  const cfg = loadConfig();
  const req = request || {};
  const limit =
    Number.isInteger(req.limit) && req.limit >= 1
      ? Math.min(req.limit, cfg.defaultLimit)
      : cfg.defaultLimit;
  const documents = deps.documents && typeof deps.documents === 'object' ? deps.documents : {};

  // Leg 1: semantic (injected vector engine; never constructed here).
  let semantic = [];
  if (typeof deps.vectorSearch === 'function') {
    try {
      const raw = await deps.vectorSearch(req.query, limit);
      semantic = (Array.isArray(raw) ? raw : [])
        .filter((h) => h && h.id !== undefined && h.id !== null)
        // score_threshold: semantic leg only, 0-1 similarity scale (contract §5.3)
        .filter((h) => typeof req.score_threshold !== 'number' || h.score >= req.score_threshold);
    } catch (_) {
      semantic = []; // unreachable engine degrades to no semantic results
    }
  }

  // Leg 2: keyword (injected, or the default in-core scorer over documents).
  let keyword = [];
  if (typeof deps.keywordSearch === 'function') {
    try {
      const raw = await deps.keywordSearch(req.query, limit);
      keyword = Array.isArray(raw) ? raw : [];
    } catch (_) {
      keyword = [];
    }
  } else if (Object.keys(documents).length) {
    keyword = defaultKeywordSearch(req.query, limit, documents, cfg);
  }

  // Fusion with per-row rankWeight applied to both legs' contributions.
  // MM-68 (BE-14): the weight is derived from the CONTRACT row fields
  // (attested / provenance / lifecycle / sources) -- never from operational
  // page state. The page projection's `sources` (how often the page was
  // surfaced by search, stamp-marked via markPageUsed on every hit) is
  // usage telemetry, not evidence: folding it into rankWeight let a page's
  // own popularity outrank a semantically exact hit (observed in the MM-68
  // gating test: alpha-team's usage-inflated weight beat the rank-1 semantic
  // hit). The page-side `sources` count still flows to the SearchHit as
  // display data (projectHit), it just no longer ranks.
  const rowWeight = (id) => {
    const d = documents[id] || {};
    return rankWeight({
      attested: d.attested,
      provenance: d.provenance,
      lifecycle: d.lifecycle,
      sources: d.rowSources, // set by the product from the lesson row, not the page
    });
  };
  // MM-68 follow-up (2026-12-15): leg weights are config-reachable. The
  // route (yaml memory.mm.search.legWeights) or an injected deps.weights
  // override the env/default legWeights; fuse() merges them over cfg.legWeights.
  // Equal weights {semantic:1, keyword:1} remain the default policy.
  const fused = fuse(semantic, keyword, {
    k: cfg.rrfK,
    rowWeight,
    weights: deps.weights || undefined,
  });

  // Superseded handling (contract §5.4 invariant): superseded rows are
  // excluded from the main list unless include_superseded, and instead
  // surface as labelled shadow entries naming their winner.
  const includeSuperseded = req.include_superseded === true;
  const edges = Array.isArray(deps.supersedeEdges) ? deps.supersedeEdges : [];
  const winnerOf = (loserId) => {
    const e = edges.find((x) => x && x.loser === loserId);
    return e ? e.winner : null;
  };

  const hits = [];
  const shadows = [];
  for (const f of fused) {
    const doc = documents[f.id];
    if (!doc) continue; // engine returned an id we cannot project: skip
    if (!passesFilters(doc, req.filters)) continue;
    // MM-119: a forgotten row is deleted from the live view. The product
    // layer excludes forgotten rows when building the documents map; this is
    // the contract-boundary backstop so a forgotten fact can never surface as
    // a hit regardless of what the caller injects.
    if (doc.lifecycle === 'forgotten') continue;
    // MM-156: a tombstoned row never surfaces as a hit. The product layer
    // excludes tombstone rows and tombstone pages; this is the contract-
    // boundary backstop (same discipline as the forgotten check above).
    if (doc.lifecycle === 'tombstone') continue;
    const isSuperseded = doc.lifecycle === 'superseded';
    if (isSuperseded && !includeSuperseded) {
      const winner = winnerOf(f.id);
      if (winner) {
        const edge = edges.find((x) => x && x.loser === f.id);
        const shadow = { loser_slug: f.id, winner_slug: winner };
        if (edge && edge.validity) shadow.validity = edge.validity;
        shadows.push(shadow);
      }
      continue; // hidden from the main list
    }
    // MM-65 (BE-12): graph traversal. The product injects the page's
    // related/cooccur see_also edges (slug -> edges); a hit carries them in
    // the optional `related` field. Supersede edges keep their existing
    // shadow-entry path above and are never traversed here.
    const relatedMap =
      deps.relatedEdges && typeof deps.relatedEdges === 'object' ? deps.relatedEdges : null;
    const related = relatedMap ? relatedMap[f.id] : null;
    hits.push(projectHit(doc, f.score, f.matchedVia, related));
    if (hits.length >= limit) break;
  }
  return { hits, shadows };
}

// -- suggestRefileTargets (MM-65 / BE-12): hSuggest scoring, ported ---------
/**
 * Deterministic refile-target suggestions over the user's page projections.
 * Scoring ported from wg-browser/server.js hSuggest: token overlap over
 * name + subject + fact bullets, with a NAME/SUBJECT match weighing double
 * (a page ABOUT the term beats a page that mentions it). Read-only, no model,
 * deterministic (ties broken by slug). The store is injected; the core never
 * constructs one.
 *
 * @param {object} store  product-b store (listPages)
 * @param {string} textOrSlug  the query text (or the source slug's text)
 * @param {object} opts  { userId (required), excludeSlug?, limit? }
 * @returns {Promise<Array<{slug, name, score}>>} best-first.
 */
async function suggestRefileTargets(store, textOrSlug, opts = {}) {
  const o = opts || {};
  if (!store || typeof store.listPages !== 'function') {
    throw new Error('suggestRefileTargets: a store with listPages is required');
  }
  if (typeof o.userId !== 'string' || !o.userId) {
    throw new Error('suggestRefileTargets: opts.userId is required');
  }
  // MM-119 batch-1 review fix (Erik 2026-12-18): the ad-hoc term splitting is
  // replaced by the module's shared tokenize() (stopwords + minTokenLength),
  // and matching is PREFIX matching via tokenMatches, the same rule the
  // keyword scorer uses. 'syst' now surfaces pages containing 'system'.
  const cfg = loadConfig();
  const term = String(textOrSlug || '')
    .toLowerCase()
    .trim();
  if (term.length < 2) return [];
  const tokens = tokenize(term, cfg);
  if (!tokens.length) return [];
  const limit = Number.isInteger(o.limit) && o.limit >= 1 ? Math.min(o.limit, 50) : 10;

  const pages = await store.listPages(o.userId, {});
  const scored = [];
  for (const p of pages || []) {
    if (!p || !p.slug) continue;
    if (o.excludeSlug && p.slug === o.excludeSlug) continue;
    const bullets = (p.facts || []).map((f) => (f && f.text) || '').join(' ');
    const hay = tokenize([p.name, p.subject, bullets].filter(Boolean).join(' '), cfg);
    let hits = 0;
    for (const t of tokens) if (hay.some((h) => tokenMatches(h, t, cfg.minTokenLength))) hits++;
    if (!hits) continue;
    // name/subject match weighs double: a page ABOUT the term beats a page
    // that merely mentions it.
    const head = tokenize([p.name, p.subject].filter(Boolean).join(' '), cfg);
    const headHits = tokens.filter((t) =>
      head.some((h) => tokenMatches(h, t, cfg.minTokenLength)),
    ).length;
    scored.push({ slug: p.slug, name: p.name || p.slug, score: hits + 2 * headHits });
  }
  scored.sort((a, b) => b.score - a.score || (a.slug < b.slug ? -1 : 1));
  return scored.slice(0, limit);
}

module.exports = {
  fuse,
  rankWeight,
  hybridSearch,
  tokenize,
  tokenMatches,
  defaultKeywordSearch,
  loadConfig,
  suggestRefileTargets,
};
