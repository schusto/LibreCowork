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
// Pure of model layers; store I/O only. stdlib + core discipline.

const { buildSeeAlso, mergeSeeAlso } = require('../core/see-also.js');
const { resolveSlug } = require('../core/alias.js');

/**
 * projectSeeAlso(page, slug, allRows) -> links[]
 * The derived+merged see_also for one page. Pure (no store): allRows is the
 * caller's ledger snapshot, computed once per run, never per page.
 */
function projectSeeAlso(page, slug, allRows) {
  const canon = resolveSlug(allRows, slug);
  const derivedMap = buildSeeAlso(allRows);
  const derived =
    canon !== slug
      ? (derivedMap[canon] || []).filter((e) => e && e.to !== slug)
      : derivedMap[slug] || [];
  // MM-115: the derived-edge whitelist. Explicit related/cooccur entries
  // survive only when the ledger backs them, so a republish purges stale
  // token-overlap-era edges (the reference REPLACED, never accumulated).
  const derivedKeys = new Set(derived.map((e) => `${e.type}|${e.to}`));
  return mergeSeeAlso(page, derived, slug, derivedKeys);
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
async function republishPageSeeAlso(store, userId, slug, allRows, embedder) {
  const page = await store.getPage(userId, { slug });
  if (!page) return null;
  const links = projectSeeAlso(page, slug, allRows);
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
  const out = { ok: 0, failed: [], edges: 0 };
  // Deterministic order: listPages already sorts by slug; sort again so the
  // contract holds even if the store's ordering ever changes.
  const slugs = pages.map((p) => p.slug).sort();
  for (const slug of slugs) {
    try {
      const r = await republishPageSeeAlso(store, userId, slug, allRows, embedder);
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

module.exports = { projectSeeAlso, republishPageSeeAlso, republishAllPages };
