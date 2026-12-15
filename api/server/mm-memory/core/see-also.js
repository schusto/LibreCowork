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
      edges.set(`related|${key}`, { type: 'related', pair: key, why });
    } else if (r.kind === 'cooccur') {
      const n = Number.isInteger(r.n) && r.n >= 1 ? r.n : 1;
      const why = `co-occurred in ${n} conversation${n === 1 ? '' : 's'}`;
      edges.set(`cooccur|${key}`, { type: 'cooccur', pair: key, why });
    }
  }

  // Fan out bidirectionally.
  const map = {};
  for (const e of edges.values()) {
    const [a, b] = e.pair.split('|'); // pairKey guarantees a < b
    if (!map[a]) map[a] = [];
    if (!map[b]) map[b] = [];
    map[a].push({ type: e.type, to: b, why: e.why });
    map[b].push({ type: e.type, to: a, why: e.why });
  }

  // Stable sort: type then to (and why as final tiebreak) — byte-identical
  // output for the same ledger, regardless of input order.
  for (const slug of Object.keys(map)) {
    map[slug].sort(
      (x, y) =>
        x.type.localeCompare(y.type) || x.to.localeCompare(y.to) || x.why.localeCompare(y.why),
    );
  }
  return map;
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
 *   - ledger-derived entries come last and never clobber an explicit copy:
 *     on a (type,to) collision the explicit entry wins (added first);
 *   - the merged list is sorted by type then to (localeCompare), so output
 *     order is deterministic, not insertion order.
 *
 * Pure and deterministic; stdlib-only (core discipline).
 */
function mergeSeeAlso(existingPage, derivedLinks, slug) {
  const existing = (existingPage && existingPage.see_also) || [];
  const derived = Array.isArray(derivedLinks) ? derivedLinks : [];
  const explicit = existing.filter((l) => l && l.type !== 'related' && l.type !== 'cooccur');
  const explicitRel = existing.filter(
    (l) => l && (l.type === 'related' || l.type === 'cooccur') && l.to && l.to !== slug,
  );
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

module.exports = { buildSeeAlso, mergeSeeAlso, pairKey, cooccurId, linkId, linkRejectId };
