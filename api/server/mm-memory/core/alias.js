'use strict';
// alias.js — MM-67 (card BE-13): subject-cluster alias resolution (the
// person-alias pattern, ported from mcp/memory/lib/person-alias.js).
//
// Doctrine (reference module header): a page is regenerated WHOLESALE from
// ledger rows keyed by entity.slug, so a cluster merge cannot live in the
// pages — it lives where identity lives: a durable ledger row saying "slug X
// is read as slug Y". Rows are never rewritten; a wrong alias is revoked by
// APPENDING a newer alias_revoke row, exactly how supersede and link edges
// behave. Row kinds (contract v1 §5.1 bookkeepingRow):
//   kind:"alias"        {id, date, old, new, why?}  slug `old` reads as `new`.
//   kind:"alias_revoke" {id, date, old, new, why?}  the verdict for that pair
//                        is retracted; the older alias row stays untouched.
//
// Verdict semantics (reference aliasVerdicts): the NEWEST row per unordered
// pair wins (date, then id). A revoke outranks an older merge; a LATER merge
// legitimately outranks an older revoke ("content grew, verdict flipped").
//
// Cycle-freedom (reference aliasMap): live merges are replayed into a
// disjoint-set forest whose survivor of a union is the LEXICOGRAPHICALLY
// SMALLER slug. The survivor depends only on the slug SET, never on row order
// or dates, so re-running consolidation cannot flip which page survives.
// A->B plus B->A cannot close a loop: both point at one survivor.
//
// Pure and deterministic: same ledger in, byte-identical map out (input order
// irrelevant). stdlib-only, no store, no product imports (core discipline,
// cf. core/see-also.js).

const crypto = require('crypto');

// Canonical unordered pair key; "" when unusable (missing/self pair).
function pairKey(a, b) {
  if (!a || !b || a === b) return '';
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

// Stable row id: replaying the same decision appends nothing new (same
// formula as the reference person-alias.js, so replayed rows keep their ids).
const aliasRowId = (kind, a, b) =>
  crypto
    .createHash('md5')
    .update(kind + '|' + a + '|' + b)
    .digest('hex')
    .slice(0, 12);

/** Alias verdict rows only, oldest first; ties broken by id for determinism. */
function aliasRows(rows) {
  return (Array.isArray(rows) ? rows : [])
    .filter(
      (r) =>
        r &&
        typeof r === 'object' &&
        (r.kind === 'alias' || r.kind === 'alias_revoke') &&
        r.old &&
        r.new &&
        r.old !== r.new,
    )
    .slice()
    .sort(
      (a, b) =>
        String(a.date || '').localeCompare(String(b.date || '')) ||
        String(a.id || '').localeCompare(String(b.id || '')),
    );
}

/**
 * Latest verdict per pair, newest row winning (date, then id). Returns
 * Map "a|b" -> { stamp, verdict: 'merge'|'revoke', from, to }. A revoke
 * outranks an older merge; a later merge outranks an older revoke.
 */
function aliasVerdicts(rows) {
  const best = new Map();
  for (const r of aliasRows(rows)) {
    const key = pairKey(r.old, r.new);
    if (!key) continue;
    const stamp = `${String(r.date || '')}|${r.kind === 'alias_revoke' ? '1' : '0'}|${String(r.id || '')}`;
    const prev = best.get(key);
    if (!prev || stamp >= prev.stamp) {
      best.set(key, {
        stamp,
        verdict: r.kind === 'alias_revoke' ? 'revoke' : 'merge',
        from: r.old,
        to: r.new,
      });
    }
  }
  return best;
}

/**
 * slug -> canonical slug, resolving whole chains. Built by replaying every
 * LIVE merge verdict (one not later revoked) into a disjoint-set forest, then
 * flattening. CYCLE-FREE (the survivor of a union is the lexicographically
 * smaller slug; both endpoints end up pointing at it) and STABLE (the
 * survivor depends only on the slug SET, never on row order or dates).
 */
function aliasMap(rows) {
  const parent = new Map();
  const find = (x) => {
    let root = x;
    let guard = 0;
    while (parent.has(root) && parent.get(root) !== root && guard++ < 64) root = parent.get(root);
    // Path compression, bounded by the guard above (cycle-proof).
    let cur = x,
      steps = 0;
    while (parent.has(cur) && parent.get(cur) !== cur && steps++ < 64) {
      const nxt = parent.get(cur);
      parent.set(cur, root);
      cur = nxt;
    }
    return root;
  };
  const union = (a, b) => {
    const ra = find(a),
      rb = find(b);
    if (ra === rb) return;
    const [keep, drop] = ra < rb ? [ra, rb] : [rb, ra]; // deterministic survivor
    parent.set(drop, keep);
  };
  for (const [, v] of aliasVerdicts(rows)) {
    if (v.verdict === 'revoke') continue; // revoked: no edge added
    if (!parent.has(v.from)) parent.set(v.from, v.from);
    if (!parent.has(v.to)) parent.set(v.to, v.to);
    union(v.from, v.to);
  }
  const out = new Map();
  for (const s of parent.keys()) out.set(s, find(s));
  return out;
}

/**
 * resolveSlug(rows, slug) -> canonical slug (itself when no live alias
 * touches it). Belt-and-braces hop guard on top of the cycle-free map:
 * follows at most MAX_HOPS edges with a visited set; anything pathological
 * falls back to the input slug (degrade, never hang).
 */
const MAX_HOPS = 64;
function resolveSlug(rows, slug) {
  if (!slug || typeof slug !== 'string') return slug;
  const m = aliasMap(rows);
  if (!m.has(slug)) return slug;
  let cur = slug;
  const visited = new Set([cur]);
  let hops = 0;
  while (m.has(cur) && m.get(cur) !== cur && hops++ < MAX_HOPS) {
    cur = m.get(cur);
    if (visited.has(cur)) return slug; // pathological: fall back to the input
    visited.add(cur);
  }
  return cur;
}

/** Canonical slug for one slug (itself when no live alias touches it). Pure. */
function canonicalOf(rows, slug) {
  const m = aliasMap(rows);
  return m.has(slug) ? m.get(slug) : slug;
}

/** Every distinct canonical winner among these raw row slugs. Pure. */
function canonicalSlugs(slugs, rows) {
  const m = aliasMap(rows);
  const seen = new Set(),
    out = [];
  for (const s of slugs || []) {
    const c = m.has(s) ? m.get(s) : s;
    if (!seen.has(c)) {
      seen.add(c);
      out.push(c);
    }
  }
  return out;
}

/** Slugs an absorbed (non-survivor) side of any live alias. Pure. */
function absorbedSlugs(rows) {
  const m = aliasMap(rows);
  const out = [];
  for (const [slug, canon] of m) if (slug !== canon) out.push(slug);
  return out.sort();
}

module.exports = {
  pairKey,
  aliasRowId,
  aliasRows,
  aliasVerdicts,
  aliasMap,
  resolveSlug,
  canonicalOf,
  canonicalSlugs,
  absorbedSlugs,
  MAX_HOPS,
};
