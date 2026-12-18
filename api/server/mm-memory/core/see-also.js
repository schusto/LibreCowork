'use strict';
// see-also.js — MM-65 (card BE-12): the work-graph link layer, projection half.
//
// Doctrine (ported from mcp/memory/lib/work-graph.js, owner review 2026-11-17):
// a page's See also list is DERIVED, never owned by the file. Discovery records
// DECISIONS as ledger rows; every publish path re-projects the rows onto pages,
// so hand-written lists cannot drift the store. Row kinds read here (contract
// v1 §5.1 bookkeepingRow):
//   kind:"link"            {a,b,an,bn,why,date}  approved pair. a<b sorted ->
//                          undirected: BOTH pages carry the edge ("in both ways").
//   kind:"cooccur"         {a,b,conv,n}          provenance edge: one situation
//                          taught both pages. Also undirected.
//   kind:"link_reject"     {a,b,date}            negative memory: the pair is
//                          never projected (and never re-proposed by growth).
//   kind:"link_invalidate" {a,b,fact_id,date}    the pair is UNDECIDED again:
//                          the existing edge is dropped from the projection.
//
// Pure and deterministic: same ledger in, byte-identical projection out
// (input order irrelevant; entries sorted by type then to). stdlib-only, no
// store, no product imports (core discipline, cf. core/lifecycle.js).

const crypto = require('crypto');

// Reference value from standalone-memory/core/wiki-format.js (MAX_SEE_ALSO =
// 5): the reference capped the cooccur projection per page at 5 entries,
// evidence-ordered. MM-115 ports the cap into buildSeeAlso (related entries
// are LLM-endorsed and stay uncapped).
const MAX_SEE_ALSO = 5;

// Canonical unordered pair key; "" when unusable (missing/self pair).
function pairKey(a, b) {
  if (!a || !b || a === b) return '';
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

// Deterministic row ids (same formulas as the reference work-graph.js, so
// replayed rows keep their ids across implementations).
const cooccurId = (a, b, conv) =>
  crypto.createHash('md5').update(`cooccur|${a}|${b}|${conv}`).digest('hex').slice(0, 12);
const linkId = (a, b) =>
  crypto
    .createHash('md5')
    .update(`link|${pairKey(a, b)}`)
    .digest('hex')
    .slice(0, 12);
const linkRejectId = (a, b) =>
  crypto
    .createHash('md5')
    .update(`link_reject|${pairKey(a, b)}`)
    .digest('hex')
    .slice(0, 12);
// MM-135: the link_invalidate row id (reference work-graph.js:1423, same
// tuple: link_invalidate | pairKey | factId). Content-derived, so replays
// dedupe through appendRow's (userId, id) uniqueness.
const linkInvalId = (a, b, factId) =>
  crypto
    .createHash('md5')
    .update(`link_invalidate|${pairKey(a, b)}|${factId}`)
    .digest('hex')
    .slice(0, 12);

// MM-135: the three row kinds the reference linkKnowledge folds (COW-79
// comment, work-graph.js:1407-1421): a row is a link row / link-reject row /
// link-invalidate row by its `kind`.
const isLinkRow = (r) => !!(r && r.kind === 'link');
const isLinkRejectRow = (r) => !!(r && r.kind === 'link_reject');
const isLinkInvalRow = (r) => !!(r && r.kind === 'link_invalidate');

/**
 * MM-135: linkKnowledge port (reference work-graph.js:1430-1448).
 * All decided unordered pairs: Map "a|b" -> "accept" | "reject". Newest row
 * wins (by date, ties to accept), so a forced re-check may flip a verdict
 * legitimately while the old one stays in history. Three row kinds compete
 * by date; tie-break accept > reject > invalidate (an invalidation only ever
 * DROPS a verdict, it never adds one). An invalidated pair is ABSENT from
 * the map = undecided: the link pass may re-propose it, and a fresh verdict
 * outranks the invalidation.
 * NOTE: product-b/link-growth.js carries the same fold for its in-run verdict
 * memory. This copy exists so the reference writer below is self-contained
 * (pure core, no product-b import, core discipline); the two folds are the
 * same algorithm and must stay in sync.
 */
function linkKnowledge(rows) {
  const k = new Map();
  const stamp = (r) => `${String(r.date || '')}|${isLinkRow(r) ? 2 : isLinkRejectRow(r) ? 1 : 0}`; // eslint-disable-line no-nested-ternary
  for (const r of rows || []) {
    const key = r && typeof r.a === 'string' && typeof r.b === 'string' ? pairKey(r.a, r.b) : '';
    if (!key || !(isLinkRow(r) || isLinkRejectRow(r) || isLinkInvalRow(r))) continue;
    const prev = k.get(key);
    if (!prev || stamp(r) >= prev.stamp) {
      const verdict = isLinkRow(r) ? 'accept' : isLinkRejectRow(r) ? 'reject' : 'invalidate'; // eslint-disable-line no-nested-ternary
      k.set(key, { verdict, stamp: stamp(r) });
    }
  }
  for (const [key, v] of [...k]) {
    if (v.verdict === 'invalidate') k.delete(key);
    else k.set(key, v.verdict);
  }
  return k;
}

/**
 * MM-135: the link_invalidate writer, ported faithfully from
 * mcp/memory/lib/work-graph.js:1457-1469 (appendFactRejectionEvents).
 *
 * Reference semantics (COW-79, owner rulings 2026-12-10): when a fact is
 * refuted, EVERY currently-ACCEPTED pair touching the refuted slug gets a
 * kind:"link_invalidate" row appended: the pair is UNDECIDED again (the
 * nightly link pass may re-propose it); a fresh kind:"link" verdict
 * legitimately outranks the invalidation. Never-re-proposed pairs drop
 * silently; the rows keep the record. Relocations and dismissals never call
 * this (a move is not a refutation; a dismissal is not even a removal from
 * the store).
 *
 * The reference function also emits the kind:"fact_reject" audit row; in MM
 * the core already emits that (core/lifecycle.js doReject/doCorrect ->
 * result.edges), so THIS function is the link_invalidate half only, and
 * returns the ROWS (pure). The caller persists them through store.appendRow
 * (the MM persistence boundary; the reference's appendRowsToLedger has no
 * MM counterpart inside core).
 *
 * Pure: (rows, factId, slug, date) in, rows out. Content-derived ids:
 * replays dedupe. Only currently-ACCEPTED pairs reopen (the reference's
 * `known.get(key) !== "accept"` guard, work-graph.js:1465).
 */
function linkInvalidateRows(ledgerRows, factId, slug, date) {
  const rows = [];
  if (!factId || !slug || !date) return rows;
  const known = linkKnowledge(ledgerRows);
  for (const r of ledgerRows || []) {
    if (!isLinkRow(r)) continue;
    if (r.a !== slug && r.b !== slug) continue;
    const key = pairKey(r.a, r.b);
    if (!key || known.get(key) !== 'accept') continue; // only currently-ACCEPTED pairs reopen
    rows.push({
      kind: 'link_invalidate',
      id: linkInvalId(r.a, r.b, factId),
      a: key.split('|')[0],
      b: key.split('|')[1],
      date,
      fact_id: factId,
    });
  }
  return rows;
}

/**
 * buildSeeAlso(ledgerRows) -> { [slug]: see_also[] }
 *
 * Projects kind=link / kind=cooccur rows onto per-slug see_also lists,
 * bidirectionally, honouring link_reject (exclude the pair) and
 * link_invalidate (drop the edge; a later link row legitimately outranks the
 * invalidation — "content grew, verdict flipped"). Supersede edges are NOT
 * handled here: core/search.js keeps reading them from page see_also directly.
 *
 * Entry shape (contract v1 §5.2 page-projection see_also items):
 *   { type: 'related'|'cooccur', to: <slug>, why: <deterministic text> }
 */
function buildSeeAlso(ledgerRows) {
  const rows = Array.isArray(ledgerRows) ? ledgerRows : [];

  // Negative memory first: rejected pairs and invalidated edges.
  const rejected = new Set();
  const invalidated = new Set();
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const key = pairKey(r.a, r.b);
    if (!key) continue;
    if (r.kind === 'link_reject') rejected.add(key);
    if (r.kind === 'link_invalidate') invalidated.add(key);
  }

  // Positive edges, deduped by (type, pair).
  const edges = new Map(); // "type|pair" -> { type, a, b, why }
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const key = pairKey(r.a, r.b);
    if (!key) continue;
    if (rejected.has(key)) continue; // a reject outranks any projection
    if (r.kind === 'link') {
      if (invalidated.has(key)) continue; // undecided again: no edge projected
      const why = typeof r.why === 'string' && r.why ? r.why : 'related page';
      edges.set(`related|${key}`, { type: 'related', pair: key, why, n: 0 });
    } else if (r.kind === 'cooccur') {
      const n = Number.isInteger(r.n) && r.n >= 1 ? r.n : 1;
      const why = `co-occurred in ${n} conversation${n === 1 ? '' : 's'}`;
      // n is carried machine-readably on the edge (MM-115): the cap below
      // orders by it; the why text stays human-readable only.
      edges.set(`cooccur|${key}`, { type: 'cooccur', pair: key, why, n });
    }
  }

  // Fan out bidirectionally.
  const map = {};
  for (const e of edges.values()) {
    const [a, b] = e.pair.split('|'); // pairKey guarantees a < b
    if (!map[a]) map[a] = [];
    if (!map[b]) map[b] = [];
    // __n: machine-readable evidence count for the cap below (cooccur only).
    map[a].push({ type: e.type, to: b, why: e.why, __n: e.n });
    map[b].push({ type: e.type, to: a, why: e.why, __n: e.n });
  }

  // Stable sort: type then to (and why as final tiebreak) — byte-identical
  // output for the same ledger, regardless of input order.
  for (const slug of Object.keys(map)) {
    map[slug].sort(
      (x, y) =>
        x.type.localeCompare(y.type) || x.to.localeCompare(y.to) || x.why.localeCompare(y.why),
    );
  }

  // MM-115: cooccur projection cap (reference wiki-format.js MAX_SEE_ALSO).
  // Per slug: related entries are LLM-endorsed and stay UNCAPPED; cooccur
  // entries are capped at MAX_SEE_ALSO, evidence-ordered (n desc, then to
  // asc for determinism). The sort above already ordered by type then to, so
  // the cooccur slice keeps its order once re-sorted by n desc; the output
  // order (type then to) is preserved by re-sorting after the slice, keeping
  // the projection byte-identical for the same ledger.
  for (const slug of Object.keys(map)) {
    const related = map[slug].filter((e) => e.type === 'related');
    const cooccurAll = map[slug].filter((e) => e.type === 'cooccur');
    if (cooccurAll.length <= MAX_SEE_ALSO) continue; // nothing to cap
    const nOf = (e) => {
      if (e && e.__n !== undefined) return e.__n;
      const m = /co-occurred in (\d+) conversation/.exec(e.why || '');
      return m ? Number(m[1]) : 0;
    };
    const kept = [...cooccurAll]
      .sort((x, y) => nOf(y) - nOf(x) || x.to.localeCompare(y.to))
      .slice(0, MAX_SEE_ALSO);
    // Output order when the cap bites: related entries first (uncapped,
    // LLM-endorsed), then the kept cooccur entries evidence-ordered
    // (n desc, to asc) — the reference projection order. Deterministic.
    map[slug] = related.concat(kept);
  }
  // Drop the internal __n marker: the projected entry shape (contract v1
  // §5.2) is { type, to, why } only; __n exists solely for the cap above.
  // Rebuild the map with slug-sorted keys so JSON.stringify is
  // byte-identical for the same ledger regardless of input order (the
  // pre-MM-115 code inherited key order from the edge insertion order,
  // which flipped when the ledger rows were reordered).
  const out = {};
  for (const slug of Object.keys(map).sort()) {
    out[slug] = map[slug].map((e) => {
      const { __n, ...rest } = e;
      return rest;
    });
  }
  return out;
}

/**
 * mergeSeeAlso(existingPage, derivedLinks, slug) -> merged see_also[]
 *
 * The ONE merge used by every publish path (MM-81): republishPage
 * (product-b/mcp-tools.js) and the rebuild's republish loop
 * (product-b/rebuild.js) both call this, so a projection produced by either
 * path is byte-identical for the same ledger state. Semantics (extracted
 * verbatim from republishPage, MM-65/BE-12):
 *   - explicit non-related/cooccur entries (wiki-parsed: supersedes,
 *     superseded_by, ...) are kept as-is;
 *   - explicit related/cooccur entries are kept ONLY when they point at
 *     another page (l.to && l.to !== slug) - a self-edge is never projected;
 *   - MM-115 (reference: the reference REPLACED seeAlso from the ledger,
 *     "derived, not accumulated"): when derivedKeys is given, explicit
 *     related/cooccur entries survive ONLY when their 'type|to' key also
 *     appears in the derived list (a derived-edge whitelist). A republish
 *     therefore PURGES every explicit related/cooccur entry that has no
 *     ledger row (the 1543 stale token-overlap-era edges). When derivedKeys
 *     is omitted the old accumulate behaviour is kept (backward compat for
 *     direct test callers); the three production call sites MUST pass it;
 *   - ledger-derived entries come last and never clobber an explicit copy:
 *     on a (type,to) collision the explicit entry wins (added first);
 *   - the merged list is sorted by type then to (localeCompare), so output
 *     order is deterministic, not insertion order.
 *
 * Pure and deterministic; stdlib-only (core discipline).
 */
function mergeSeeAlso(existingPage, derivedLinks, slug, derivedKeys) {
  const existing = (existingPage && existingPage.see_also) || [];
  const derived = Array.isArray(derivedLinks) ? derivedLinks : [];
  const explicit = existing.filter((l) => l && l.type !== 'related' && l.type !== 'cooccur');
  const whitelist = derivedKeys instanceof Set ? derivedKeys : null;
  const explicitRel = existing.filter((l) => {
    if (!l || (l.type !== 'related' && l.type !== 'cooccur')) return false;
    if (!l.to || l.to === slug) return false; // a self-edge is never projected
    // MM-115: with derivedKeys, explicit related/cooccur survive only when
    // the ledger backs them (whitelist); without it, accumulate as before.
    if (whitelist && !whitelist.has(`${l.type}|${l.to}`)) return false;
    return true;
  });
  const seenKeys = new Set();
  const links = [];
  for (const l of explicit.concat(explicitRel, derived)) {
    const key = `${l.type}|${l.to}`;
    if (seenKeys.has(key)) continue; // explicit wins (added first)
    seenKeys.add(key);
    links.push(l);
  }
  links.sort(
    (x, y) =>
      String(x.type).localeCompare(String(y.type)) || String(x.to).localeCompare(String(y.to)),
  );
  return links;
}

module.exports = {
  buildSeeAlso,
  mergeSeeAlso,
  pairKey,
  cooccurId,
  linkId,
  linkRejectId,
  MAX_SEE_ALSO,
  // MM-135: the link_invalidate writer (work-graph.js:1457-1469 port).
  linkInvalidateRows,
  linkInvalId,
  linkKnowledge,
};
