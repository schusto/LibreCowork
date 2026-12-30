'use strict';
// republish.js — MM-110: the ONE surgical see_alo republish projection.
//
// Doctrine: a page's see_also is DERIVED from the ledger (core/see-also.js).
// Three publish paths must produce byte-identical projections for the same
// ledger state: the resolve-driven republishPage (product-b/mcp-tools.js),
// the rebuild's republish loop (product-b/rebuild.js step 5), and — since
// MM-110 — the nightly's surgical republish of the pages the growth passes
// TOUCHED (product-b/ingest-loop.js) plus the standalone admin projection
// (scripts/mm-admin.js `republish`). All of them go through the same two
// core functions (buildSeeAlso + mergeSeeAlso), so this module keeps the
// per-page projection rule in ONE place instead of copy-pasting it.
//
// The projection rule (identical to rebuild step 5 and republishPage's
// derived-edges computation):
//   - canonical slug: resolveSlug(allRows, slug) (core/alias.js — an alias
//     slug carries no ledger rows of its own; its edges live under the
//     canonical entity.slug);
//   - derived edges: buildSeeAlso(allRows)[canon] when the slug IS the
//     canonical identity, else the canonical edges MINUS any edge pointing
//     back at the alias slug (an alias page never edges to itself);
//   - merge: mergeSeeAlso(page, derived, slug) — explicit wiki-parsed
//     entries win, the merged list is sorted by (type, to).
//
// The surgical write is EXACTLY {...page, see_also: links} (rebuild step 5's
// shape): no `updated` stamp, no front_matter rewrite. A republish over
// unchanged state is therefore byte-identical (idempotent).
//
// MM-87 (BE-15): republishPage moved HERE from createMcpTools' closure
// (product-b/mcp-tools.js). It was unreachable from rebuild.js, which had to
// hand-roll the see_also derivation (finding M5: merge drift). The FULL page
// projection now lives in ONE place: republish.js exports
//   - republishPage(store, userId, slug, embedder): the full projection
//     (page + facts + derived see_also + domains + lifecycle + embeddings),
//     used by createMcpTools (which delegates) and by rebuild.js step 5; and
//   - republishPageSeeAlso / republishAllPages: the surgical see_also-only
//     projection (unchanged, MM-110/114/123/124).
// Behavior-preserving extraction: golden-output tested before/after
// (tests/test-mm87-republish-extraction.js).
//
// Pure of model layers; store I/O only. stdlib + core discipline.
//
// MM-140 Layer 2: republish-time similarity collapse. The projection's
// "one fact per distinct statement" rule was EXACT-text dedup; it now ALSO
// collapses near-duplicate lessons (token-overlap ratio >= 0.5, the MM-99
// pre-filter math) into ONE displayed fact per similarity cluster, strongest
// state winning (tie-break documented at collapseSimilarFacts). Additive
// behavior: exact-text grouping is the unchanged floor; similarity only
// collapses MORE, never splits or reorders distinct facts. The LEDGER keeps
// every row — this is display cleanup only. collapseSimilarFacts is exported
// for Layer 1/Layer 3 reuse.

const path = require('path');
const { buildSeeAlso, mergeSeeAlso } = require(
  path.resolve(__dirname, '..', 'core', 'see-also.js'),
);
const { resolveSlug } = require(path.resolve(__dirname, '..', 'core', 'alias.js')); // MM-67 (BE-13)
const { tokenize } = require(path.resolve(__dirname, '..', 'core', 'search.js')); // MM-140 Layer 2: the SAME tokenizer link-growth uses

// MM-140 Layer 2: the MM-136 measurement threshold for "near-duplicate".
const MM_140_SIMILARITY_THRESHOLD = 0.5;

/**
 * projectSeeAlso(page, slug, allRows) -> links[]
 * The derived+merged see_also for one page. Pure (no store): allRows is the
 * caller's ledger snapshot, computed once per run, never per page.
 */
function projectSeeAlso(page, slug, allRows, pageSlugs) {
  const canon = resolveSlug(allRows, slug);
  const derivedMap = buildSeeAlso(allRows);
  let derived =
    canon !== slug
      ? (derivedMap[canon] || []).filter((e) => e && e.to !== slug)
      : derivedMap[slug] || [];
  // MM-141 Layer 2b: when the caller supplies the page-slug set, drop edges
  // whose target has no live presence (no projection, no live rows).
  if (pageSlugs) derived = dropDeadTargets(derived, slug, allRows, pageSlugs);
  // MM-115: the derived-edge whitelist. Explicit related/cooccur entries
  // survive only when the ledger backs them, so a republish purges stale
  // token-overlap-era edges (the reference REPLACED, never accumulated).
  const derivedKeys = new Set(derived.map((e) => `${e.type}|${e.to}`));
  return mergeSeeAlso(page, derived, slug, derivedKeys);
}

// ── MM-141 Layer 2b: projection-time edge integrity ─────────────────────────
// A page projection must NEVER render an unresolvable see_also target as a
// real page. An edge survives only when its target slug has a live presence:
// a page projection, OR at least one live (non-tombstone/forgotten/superseded)
// ledger row of its own. The LEDGER keeps every row; this is projection
// cleanup only. Rationale (Layer 0 audit, 2026-12-18): 113 of 2,429 edges
// pointed at 31 dead slugs with neither projection nor live rows — the
// targets were never persisted under those slugs (per-row hash slugs) or were
// superseded/merged away; the edges survived because buildSeeAlso fans out
// with no existence check. DROP chosen over flag: the audit shows the targets
// are not pending pages, and a flagged-but-rendered phantom is exactly the
// search-result pollution MM-141 exists to kill. buildSeeAlso itself is
// UNCHANGED (byte-identical for same ledger in): the drop happens at the
// projection boundary, in ONE place both republish paths share.
function liveTargetSlugs(allRows) {
  const set = new Set();
  for (const r of allRows || []) {
    if (!r || r.kind !== undefined || !r.entity || !r.entity.slug) continue;
    if (r.lifecycle === 'tombstone' || r.lifecycle === 'forgotten' || r.lifecycle === 'superseded')
      continue;
    set.add(r.entity.slug);
  }
  return set;
}

/**
 * dropDeadTargets(links, slug, allRows, pageSlugs) -> links[]
 * Pure. Keeps an edge when its target is the page's own slug (self-edges are
 * already excluded upstream, but never drop what the page IS), has a page
 * projection, or has live ledger rows. pageSlugs: Set of slugs with a page
 * projection (caller-computed; republishPage passes the existing-page set it
 * already knows, republishPageSeeAlso receives it from republishAllPages).
 */
function dropDeadTargets(links, slug, allRows, pageSlugs) {
  const live = liveTargetSlugs(allRows);
  return (links || []).filter(
    (l) => l && (l.to === slug || live.has(l.to) || (pageSlugs && pageSlugs.has(l.to))),
  );
}

// ── MM-140 Layer 2: republish-time similarity collapse ──────────────────────
// Near-duplicate facts on a page collapse into ONE displayed fact. The LEDGER
// keeps every row (auditable); only the projection collapses. Additive: the
// exact-text floor below is unchanged, similarity only collapses MORE.

// MM-99 pre-filter shape (same math as link-growth.js' pair pre-filter):
// token-overlap SET ratio = shared tokens / min(|A|, |B|), tokens via the
// core/search.js tokenizer (stopwords + min length stripped, language-neutral).
// link-growth's corpus-wide NOISE filter (doc-frequency over the slug corpus)
// is NOT ported: it needs a corpus to compute frequencies from, and a single
// page's live rows are not that corpus. The tokenizer's stopword list already
// removes the boilerplate vocabulary the noise filter exists for.
function lessonTokenSet(lesson) {
  return new Set(tokenize(String(lesson || '')));
}

function lessonSimilarity(a, b) {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const t of a) if (b.has(t)) shared++;
  return shared / Math.min(a.size, b.size);
}

/**
 * collapseSimilarFacts(liveRows) -> rows[] (winners, in first-occurrence order)
 * Pure: the projection-side collapse rule, exported so Layer 1/Layer 3 reuse
 * the same math. Two passes:
 *   1. EXACT-text floor: rows with identical lowercased lesson text group
 *      exactly as before MM-140 (zero behavior change for them).
 *   2. Similarity pass: remaining groups whose lessons are near-duplicates
 *      (token-overlap ratio >= MM_140_SIMILARITY_THRESHOLD) merge into one.
 *      GROUPING: simple cluster-by-first-member (NOT transitive
 *      union-find): a group joins the FIRST cluster whose representative it
 *      resembles. Documented choice: display cleanup only, and transitive
 *      chaining (A~B, B~C but A!~C) would merge facts that are not actually
 *      near-duplicates of each other — over-collapsing is the worse failure
 *      here, since the ledger still holds every row.
 * WINNER tie-break (in order):
 *   (a) confirmed lifecycle beats assumption;
 *   (b) attested === true beats not attested;
 *   (c) newest attestation: the row's `date` field (lexicographic on ISO
 *       dates; live rows carry `date` — listRows sorts by it — and a later
 *       `valid_from` wins over `date` when present); ties fall through;
 *   (d) most complete text: longest lesson string.
 * ORDER: the winner takes the position of the cluster's FIRST member in the
 * live list, so distinct facts never reorder.
 */
function collapseSimilarFacts(rows) {
  const groups = []; // { key, tokens, rows: [] }
  const byKey = new Map(); // exact-text key -> group (the floor)
  for (const r of rows) {
    const key = String(r.lesson || '').toLowerCase();
    let g = byKey.get(key);
    if (!g) {
      g = { key, tokens: lessonTokenSet(r.lesson), rows: [] };
      byKey.set(key, g);
      groups.push(g);
    }
    g.rows.push(r);
  }
  const merged = [];
  for (const g of groups) {
    const target =
      merged.find((m) => m.key === g.key) ||
      merged.find((m) => lessonSimilarity(m.tokens, g.tokens) >= MM_140_SIMILARITY_THRESHOLD);
    if (target) {
      target.rows.push(...g.rows);
    } else {
      merged.push({ key: g.key, tokens: g.tokens, rows: [g.rows[0]] });
    }
  }
  return merged.map(pickWinner);
}

function pickWinner(group) {
  let best = group.rows[0];
  for (const r of group.rows.slice(1)) {
    if (rowStronger(r, best)) best = r;
  }
  return best;
}

// True when r outranks best under the documented tie-break (a)-(d).
function rowStronger(r, best) {
  const rConf = r.lifecycle === 'confirmed';
  const bConf = best.lifecycle === 'confirmed';
  if (rConf !== bConf) return rConf; // (a) confirmed beats assumption
  const rAtt = r.attested === true;
  const bAtt = best.attested === true;
  if (rAtt !== bAtt) return rAtt; // (b) attested beats not
  const rDate = String(r.valid_from || r.date || '');
  const bDate = String(best.valid_from || best.date || '');
  if (rDate !== bDate) return rDate > bDate; // (c) newest attestation
  return String(r.lesson || '').length > String(best.lesson || '').length; // (d) longest
}

// ── MM-150 Part A: projection size cap ──────────────────────────────────────
// Measured defect (live store, 2026-12-28): hub pages accumulated agent-
// improvement lessons without bound — "Verify Runtime State Before
// Configuration Changes" carried fact_count 58 / 20,814 chars of facts.
// collapseSimilarFacts (MM-140 Layer 2) collapses NEAR-DUPLICATES only;
// 58 distinct-but-related lessons all survive, and any prompt inlining the
// projection is poisoned. The cap is a SEPARATE, ADDITIVE concern: it never
// changes collapse behavior, it bounds what the projection displays.
//
// Deterministic rule: keep the FIRST MM_150_FACT_CAP winners in first-
// occurrence order (listRows sorts by date,id, so the order is stable and
// the oldest facts stay visible); when the page is over the cap, the
// STRONGEST facts (the pickWinner tie-break: confirmed > attested > newest
// > longest) are moved to the front so the cap never hides the facts that
// matter most; the remainder is dropped. Dropped facts are NOT deleted from
// the ledger (the ledger is the source of truth; pages are projections).
// The page records facts_truncated: N so it is honest about what it hides.
// Applied in republishPage — the ONE full-projection function every republish
// path shares (resolve-driven, rebuild step 5, MM-147 publish-on-ingest,
// mcp-tools delegation). The surgical see_also path (republishPageSeeAlso /
// republishAllPages) never touches facts and is unchanged.

const MM_150_FACT_CAP = 25; // named constant: the fact_count ceiling per page projection

/**
 * capFacts(winners) -> { facts, truncated }  (pure)
 * winners: collapseSimilarFacts output (rows). Returns the displayed rows
 * (<= MM_150_FACT_CAP, strongest first when truncated) and the number of
 * rows dropped from the projection (0 when within the cap).
 */
function capFacts(winners) {
  const rows = winners || [];
  if (rows.length <= MM_150_FACT_CAP) return { facts: rows, truncated: 0 };
  // rank: stronger rows first; Array.prototype.sort is stable, so equal-rank
  // rows keep first-occurrence order (deterministic).
  const ranked = rows.slice().sort((a, b) => {
    if (rowStronger(a, b)) return -1;
    if (rowStronger(b, a)) return 1;
    return 0;
  });
  return { facts: ranked.slice(0, MM_150_FACT_CAP), truncated: rows.length - MM_150_FACT_CAP };
}

// ── MM-146: deterministic subject derivation for subjectless rows ──────────
// Measured root cause (card MM-146): rows without a subject project onto
// pages without a subject, and the semantic search leg (keyed on page slug)
// cannot find them. Erik's ruling: all facts have subjects. When neither the
// row nor the existing page carries a subject, the projection DERIVES one
// from the lesson text. The derivation is a pure function of the lesson
// text: the same row always derives the same subject, so pages never churn
// on republish. When no honest subject can be derived (no usable content
// words, or the result would be a LABELLED_SUBJECT), the subject stays
// ABSENT — never fabricated.

// MM-146: the same labelled-subject guard proposalToRow applies: a derived
// subject must never be one of the agent-improvement LABEL values.
const LABELLED_SUBJECTS = new Set(['concrete', 'general', 'disputed']);

/**
 * deriveSubject(lesson) -> string | null
 * Deterministic: the same lesson text always yields the same subject (or
 * the same null). Rule: content words (>= 3 chars, alphabetic, stop words
 * excluded by the shared tokenizer) in order of first appearance, leading
 * and trailing function words dropped, joined with single spaces,
 * lowercased. Fewer than 2 content words -> null (no honest subject; never
 * fabricate one). A result that is a LABELLED_SUBJECT -> null (the bucket
 * guard). The content gate is the honesty filter: a token counts only when
 * it is >= 3 chars AND contains at least one letter (diacritic letters
 * included). A lesson built only from non-content tokens ('### 123 !!')
 * derives nothing and the subject stays absent.
 */
const CONTENT_TOKEN_RE = /[a-z\u00E0-\u00FF]/i;

function deriveSubject(lesson) {
  const tokens = tokenize(String(lesson == null ? '' : lesson)).filter(
    (t) => t.length >= 3 && CONTENT_TOKEN_RE.test(t),
  );
  if (tokens.length < 2) return null;
  // Drop leading/trailing function words: a subject names what the fact is
  // ABOUT, not how it is framed.
  const STOP = new Set([
    'the',
    'and',
    'for',
    'not',
    'but',
    'with',
    'from',
    'that',
    'this',
    'are',
    'was',
    'when',
    'why',
    'how',
    'what',
    'all',
    'its',
    'his',
    'her',
    'their',
    'you',
    'your',
    'can',
    'could',
    'would',
    'should',
    'has',
    'have',
    'had',
    'before',
    'after',
    'never',
    'always',
    'into',
    'onto',
    'over',
    'under',
    'than',
    'then',
    'also',
    'just',
    'only',
    'very',
    'more',
    'most',
    'much',
    'many',
    'some',
    'any',
    'out',
    'who',
    'whom',
    'which',
    'while',
    'because',
    'unless',
    'until',
    'about',
    'against',
    'between',
    'during',
    'without',
    'within',
    'there',
    'where',
    'does',
    'done',
    'being',
    'been',
    'will',
    'shall',
    'may',
    'might',
    'must',
    'ain',
    'aren',
    'couldn',
    'didn',
    'doesn',
    'haven',
    'isn',
    'weren',
    'won',
  ]);
  let start = 0;
  let end = tokens.length;
  while (start < end && STOP.has(tokens[start])) start++;
  while (end > start && STOP.has(tokens[end - 1])) end--;
  if (end - start < 2) return null; // no honest subject left
  const kept = tokens.slice(start, end);
  const subject = kept.join(' ');
  // Labelled-subject guard: reject when the subject IS a label, or is made
  // entirely of label tokens (a subject of pure labels carries no
  // information and would read as an agent-improvement bucket value).
  if (!subject || LABELLED_SUBJECTS.has(subject)) return null;
  if (kept.every((t) => LABELLED_SUBJECTS.has(t))) return null;
  return subject;
}

/**
 * republishPage(store, userId, slug, embedder) -> page | null
 * MM-87 (BE-15): the FULL page projection, extracted verbatim from
 * createMcpTools' closure (product-b/mcp-tools.js). It was unreachable from
 * rebuild.js, which had to hand-roll the see_also derivation (finding M5:
 * merge drift). The page projection mirrors the ledger for one slug after a
 * decision: live rows become facts, tombstoned rows stay as tombstone-marked
 * facts (the page survives; deletion never exists). No model call.
 * Deterministic (the `updated` stamp is the only time-dependent field).
 *
 * Returns null when there is nothing to publish (no scoped rows AND no
 * existing page). Best-effort projection-side embedding write AFTER the
 * projection is stored (MM-68/BE-14 discipline): a disabled/absent embedder
 * writes nothing, and an endpoint failure never fails a republish.
 */
async function republishPage(store, userId, slug, embedder) {
  // MM-67 (BE-13): alias indirection first. An absorbed slug republishes
  // through its CANONICAL identity: the derived see_also is built from the
  // canonical slug's ledger rows (buildSeeAlso projects link/cooccur rows
  // keyed by slug; an alias slug carries no rows of its own), and the page
  // carries `aliasOf` so readers know the projection's identity.
  const allRowsForAlias = await store.listRows(userId, {});
  const canon = resolveSlug(allRowsForAlias, slug);
  // m3 fix: filter at the query when the slug is known (republish always knows it).
  const rows = await store.listRows(userId, { entitySlug: slug });
  const scoped = rows.filter((r) => r.kind === undefined && r.entity && r.entity.slug === slug);
  // MM-119: 'forgotten' rows are deleted from the live view: excluded from
  // both live facts and the tombstone list (a forget is not a rejection;
  // the row must not reappear as a tombstone fact).
  const live = scoped.filter((r) => r.lifecycle !== 'tombstone' && r.lifecycle !== 'forgotten');
  const dead = scoped.filter((r) => r.lifecycle === 'tombstone');
  const existing = await store.getPage(userId, { slug });
  if (!scoped.length && !existing) return null; // nothing to publish

  const first = live[0] || scoped[0] || existing;
  const entity = (first && first.entity) || {};
  const scope = entity.scope || (existing && existing.scope) || 'person';
  let name = entity.name || (existing && existing.name) || slug;
  let subject = entity.subject || (existing && existing.subject);

  // MM-67: an alias page with no rows of its own takes its identity from
  // the canonical page (name/subject), so the projection reads as the
  // canonical subject wearing the alias slug.
  if (canon !== slug) {
    const canonPage = await store.getPage(userId, { slug: canon });
    if (canonPage) {
      if (!entity.name && canonPage.name) name = canonPage.name;
      if (!entity.subject && canonPage.subject) subject = canonPage.subject;
    }
  }

  // MM-146: DERIVE a subject when neither the row nor the existing page
  // carries one (and the alias canonicalisation above found none either).
  // Deterministic from the lesson text: the same row derives the same
  // subject on every republish, so pages never churn. No honest derivation
  // possible -> the subject stays absent (never fabricated).
  if (!subject) {
    const derivationSource = live[0] || scoped[0];
    if (derivationSource && derivationSource.lesson) {
      subject = deriveSubject(derivationSource.lesson) || undefined;
    }
  }
  // One fact per distinct statement. MM-140 Layer 2: the exact-text floor
  // (recurrence rows are the same fact seen twice) PLUS a similarity pass:
  // near-duplicate lessons (token-overlap ratio >= 0.5) collapse into ONE
  // displayed fact, strongest state wins. The LEDGER keeps all rows; only
  // this projection collapses. Order = first occurrence in the live list.
  // MM-150 Part A: the winners are then bounded by capFacts (MM_150_FACT_CAP):
  // strongest-first when over the cap, the rest dropped from the DISPLAY only
  // (facts_truncated records how many), tombstones always kept below.
  const winners = collapseSimilarFacts(live);
  const capped = capFacts(winners);
  const facts = [];
  for (const r of capped.facts) {
    const f = { text: r.lesson };
    if (r.provenance) f.provenance = r.provenance;
    if (r.quote) f.quote = r.quote;
    // A confirmed fact is stamped explicitly: the projection must show the
    // decision, not just the absence of a mark.
    if (r.lifecycle) f.lifecycle = r.lifecycle;
    if (r.attested === true) {
      f.attested = true;
      if (r.quote) f.quote = r.quote;
      if (r.quote_provenance) f.quote_provenance = r.quote_provenance;
    }
    facts.push(f);
  }
  for (const r of dead) {
    const f = { text: r.lesson, lifecycle: 'tombstone' };
    if (r.invalid_at) f.invalid_at = r.invalid_at;
    if (r.reason) f.quote_provenance = 'rejected: ' + r.reason;
    facts.push(f);
  }
  const convs = new Set(live.map((r) => r.conv).filter(Boolean));
  // MM-65 (BE-12): see_also is DERIVED, never copied stale. Rebuild from
  // the ledger (link/cooccur rows, honouring link_reject/link_invalidate)
  // and merge with any explicitly-set entries (wiki parsing): explicit
  // entries win on (type,to) collisions; ledger-derived entries are never
  // clobbered by an old projection copy.
  const allRows = allRowsForAlias;
  // MM-67 (BE-13): see_also is DERIVED from the CANONICAL slug's ledger
  // rows when this page is an alias (the ledger carries the rows under the
  // canonical entity.slug; an alias slug has none of its own).
  // MM-141 Layer 2b: the page-slug set for the edge-integrity drop. One
  // listPages per republish (republishPage is per-decision, not per-run;
  // republishAllPages passes its already-loaded set through the surgical
  // path instead).
  const allPages = await store.listPages(userId, {});
  const pageSlugs = new Set(allPages.map((p) => p && p.slug).filter(Boolean));
  const derivedRaw = buildSeeAlso(allRows);
  const derived = dropDeadTargets(
    canon !== slug
      ? (derivedRaw[canon] || []).filter((e) => e && e.to !== slug)
      : derivedRaw[slug] || [],
    slug,
    allRows,
    pageSlugs,
  );
  // MM-81: the merge itself lives in core/see-also.js (mergeSeeAlso) and is
  // shared with the rebuild's republish loop, so both paths produce
  // byte-identical projections for the same ledger state.
  // MM-115: derived-edge whitelist — explicit related/cooccur entries
  // without a ledger row are purged (the reference REPLACED seeAlso).
  const derivedKeys = new Set(derived.map((e) => `${e.type}|${e.to}`));
  const links = mergeSeeAlso(existing, derived, slug, derivedKeys);
  // One stamp per republish: top-level and front_matter mirror agree.
  const page_updated = new Date().toISOString();
  // MM-124 stamp derivation (spread into the page below): any unconfirmed
  // live row -> 'assumption'; every live row confirmed -> 'confirmed';
  // no live rows -> no stamp.
  const hasUnconfirmedLive = live.some(
    (r) =>
      r.kind === undefined &&
      r.lesson &&
      (r.lifecycle === 'assumption' || r.lifecycle === undefined),
  );
  let lifecycleStamp = {};
  if (hasUnconfirmedLive) lifecycleStamp = { lifecycle: 'assumption' };
  else if (live.length) lifecycleStamp = { lifecycle: 'confirmed' };
  const page = {
    slug,
    name,
    ...(subject ? { subject } : {}),
    scope,
    status: live.length ? 'active' : 'tombstone',
    // MM-118: same semantic definition as list_assumptions. A page holds
    // assumptions when a live lesson row is unconfirmed AND not an edge
    // row, whether or not the row carries the 'assumption' stamp. Legacy
    // rows (no lifecycle field) must stamp the page too, or the pill and
    // the detail view drift (the row is invisible to the stamp filter but
    // the page was stamped by an older path).
    // MM-124: the stamp is DERIVED, not additive. The old code only ever
    // ADDED 'assumption' and never removed it, so a page whose rows were
    // all later confirmed kept a stale 'assumption' stamp (and a page
    // stamped 'confirmed' by an older path kept it while assumption rows
    // sat on it — the table-vs-content contradiction caught live 2026-12-17:
    // the table said confirmed, the detail view said assumption). One rule:
    // any unconfirmed live row -> 'assumption'; every live row confirmed ->
    // 'confirmed'; no live rows -> no stamp.
    ...lifecycleStamp,
    ...(live.some((r) => r.attested === true) ? { attested: true } : {}),
    // MM-120: the SET of domains the page's live facts carry (a page can
    // hold facts from several domains). Absent when no live row is stamped
    // (legacy): the review UI's 'unsegmented' bucket. Derived, never
    // accumulated (the projection is rebuilt from the ledger each republish).
    ...([...new Set(live.map((r) => r.domain).filter(Boolean))].length
      ? { domains: [...new Set(live.map((r) => r.domain).filter(Boolean))].sort() }
      : {}),
    facts,
    see_also: links,
    // MM-67 (BE-13): additive projection field - present only when the page
    // IS an alias (the absorbed slug names its canonical identity).
    ...(canon !== slug ? { aliasOf: canon } : {}),
    sources: Math.max(convs.size, live.length ? 1 : 0),
    // MM-152: fact_count counts the LIVE (capped) facts only. Tombstone-marked
    // entries stay visible in the facts array (a rejection must not hide
    // behind the cap) but are NOT counted: the old facts.length included
    // them, so pages with a handful of tombstones read as "over the cap"
    // (measured live 2026-12-28: three pages reported fact_count 26-32 while
    // their live counts were 23/24/23). The count must answer "how many
    // facts does this page actually hold", not "how long is this array".
    fact_count: capped.facts.length,
    // MM-150 Part A: honest projection — how many live winners the cap
    // dropped from the display (absent when within the cap). The ledger
    // keeps every row; this number is what the page hides.
    ...(capped.truncated ? { facts_truncated: capped.truncated } : {}),
    // MM-41 (BE-3, contract v1.2.0): top-level `updated` stamped on EVERY
    // republish so the MM-36 staleness filter has a real publish timestamp.
    updated: page_updated,
    // `last_used` survives a republish when it exists (a republish is not a
    // usage event, but it must not erase observed usage either).
    ...(existing && existing.last_used ? { last_used: existing.last_used } : {}),
    front_matter: {
      title: name,
      scope,
      links: links.map((l) => ({ type: l.type, to: l.to })),
      // n3 fix: republished pages carry `updated` so digest.js staleness
      // markers work for resolved pages, not just imported ones.
      updated: page_updated,
      ...(existing && existing.last_used ? { last_used: existing.last_used } : {}),
    },
  };
  await store.upsertPage(userId, page);
  // MM-68 (BE-14): projection-side embedding write. Best-effort and AFTER
  // the projection is stored: a disabled/absent embedder writes nothing,
  // and an endpoint failure must never fail a republish (the page keeps its
  // old vector or none; the semantic leg degrades to keyword-only, the
  // honest state). Idempotent: same text+model replaces, never duplicates.
  if (embedder && embedder.enabled !== false && typeof embedder.upsertPage === 'function') {
    try {
      await embedder.upsertPage(userId, page);
    } catch (_) {
      /* best-effort */
    }
  }
  return page;
}

/**
 * republishPageSeeAlso(store, userId, slug, allRows, embedder) -> { slug, links, edges }
 * Reads the current page, projects it, writes {...page, see_also: links}.
 * Returns null when the page does not exist (the surgical path NEVER creates
 * pages). Throws on store errors: the caller records them, never fatals.
 *
 * MM-114: optional embedder. After the projection is stored, the page's
 * vector is refreshed best-effort (same discipline as mcp-tools.js
 * republishPage): an endpoint failure never fails the republish — the page
 * keeps its old vector or none, and the semantic leg degrades to
 * keyword-only, the honest state. Idempotent: same text+model replaces,
 * never duplicates. No embedder argument = today's behaviour exactly.
 */
async function republishPageSeeAlso(store, userId, slug, allRows, embedder, pageSlugs) {
  const page = await store.getPage(userId, { slug });
  if (!page) return null;
  // MM-141 Layer 2b: when the caller passes the page-slug set (republishAllPages
  // does, from its one listPages), the projection drops dead targets. On the
  // nightly surgical path (no set passed), the set loads here: one getPage-free
  // listPages per touched slug is the cost of never rendering a phantom.
  let ps = pageSlugs;
  if (!ps) {
    const allPages = await store.listPages(userId, {});
    ps = new Set(allPages.map((p) => p && p.slug).filter(Boolean));
  }
  const links = projectSeeAlso(page, slug, allRows, ps);
  // MM-123: the domains stamp is DERIVED from the page's live rows, same
  // rule as mcp-tools.js republishPage. The CLI republish path drifted from
  // that implementation (it rewrote see_also only), so the domain pills
  // stayed empty after classify-domains. Derived, never accumulated.
  const scoped = (allRows || []).filter(
    (r) =>
      r &&
      r.kind === undefined &&
      r.entity &&
      r.entity.slug === slug &&
      r.lifecycle !== 'tombstone' &&
      r.lifecycle !== 'forgotten',
  );
  const domains = [...new Set(scoped.map((r) => r.domain).filter(Boolean))].sort();
  const projected = Object.assign({}, page, { see_also: links });
  if (domains.length) projected.domains = domains;
  else delete projected.domains;
  // MM-124: the lifecycle stamp is DERIVED from the live rows, same rule as
  // mcp-tools.js republishPage (the two projections must not drift): any
  // unconfirmed live row -> 'assumption'; every live row confirmed ->
  // 'confirmed'; no live rows -> no stamp. A stale stamp is REMOVED, not
  // carried (the table-vs-content contradiction the old additive stamp
  // produced).
  const liveScoped = scoped.filter(
    (r) => r.kind === undefined && r.lesson && r.lifecycle !== 'superseded',
  );
  const hasUnconfirmed = liveScoped.some(
    (r) => r.lifecycle === 'assumption' || r.lifecycle === undefined,
  );
  if (hasUnconfirmed) projected.lifecycle = 'assumption';
  else if (liveScoped.length) projected.lifecycle = 'confirmed';
  else delete projected.lifecycle;
  await store.upsertPage(userId, projected);
  // MM-114 (BE-14 discipline, copied from mcp-tools.js): projection-side
  // embedding write. Best-effort and AFTER the projection is stored: a
  // disabled/absent embedder writes nothing, and an endpoint failure must
  // never fail a republish (the page keeps its old vector or none; the
  // semantic leg degrades to keyword-only, the honest state). Idempotent:
  // same text+model replaces, never duplicates.
  if (embedder && embedder.enabled !== false && typeof embedder.upsertPage === 'function') {
    try {
      await embedder.upsertPage(userId, projected);
    } catch (_) {
      /* best-effort */
    }
  }
  return { slug, links, edges: links.length };
}

/**
 * republishAllPages(store, userId) -> { ok, failed, edges }
 * Standalone projection over EVERY page of one user (scripts/mm-admin.js
 * `republish`): same per-page rule, deterministic slug order. Best-effort
 * per page: a failing page is recorded in failed[], never fatal.
 * MM-114: optional embedder passed through to republishPageSeeAlso (the
 * backfill/republish path refreshes vectors best-effort per page).
 */
async function republishAllPages(store, userId, embedder) {
  const allRows = await store.listRows(userId, {});
  const pages = await store.listPages(userId, {});
  // MM-141 Layer 2b: one page-slug set for the whole run (the edge-integrity
  // drop needs it per page; loading it once here is the whole cost).
  const pageSlugs = new Set(pages.map((p) => p && p.slug).filter(Boolean));
  const out = { ok: 0, failed: [], edges: 0 };
  // Deterministic order: listPages already sorts by slug; sort again so the
  // contract holds even if the store's ordering ever changes.
  const slugs = pages.map((p) => p.slug).sort();
  for (const slug of slugs) {
    try {
      const r = await republishPageSeeAlso(store, userId, slug, allRows, embedder, pageSlugs);
      if (r) {
        out.ok++;
        out.edges += r.edges;
      }
    } catch (e) {
      out.failed.push({ slug, error: e.message });
    }
  }
  return out;
}

module.exports = {
  projectSeeAlso,
  // MM-141 Layer 2b: the edge-integrity drop rule (pure, reusable).
  dropDeadTargets,
  liveTargetSlugs,
  republishPage,
  republishPageSeeAlso,
  republishAllPages,
  // MM-140 Layer 2: the collapse rule, reusable by Layer 1/Layer 3.
  collapseSimilarFacts,
  lessonSimilarity,
  // MM-140 Layer 1: the tokenizer-backed token-set builder, so the ingest
  // gate uses the EXACT same tokenization as the collapse (no duplicate).
  lessonTokenSet,
  MM_140_SIMILARITY_THRESHOLD,
  // MM-146: the deterministic subject derivation (pure; tested directly).
  deriveSubject,
  // MM-150 Part A: the projection size cap (pure; tested directly).
  capFacts,
  MM_150_FACT_CAP,
};
