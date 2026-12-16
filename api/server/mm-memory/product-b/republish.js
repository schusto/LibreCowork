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
  return mergeSeeAlso(page, derived, slug);
}

/**
 * republishPageSeeAlso(store, userId, slug, allRows) -> { slug, links, edges }
 * Reads the current page, projects it, writes {...page, see_also: links}.
 * Returns null when the page does not exist (the surgical path NEVER creates
 * pages). Throws on store errors: the caller records them, never fatals.
 */
async function republishPageSeeAlso(store, userId, slug, allRows) {
  const page = await store.getPage(userId, { slug });
  if (!page) return null;
  const links = projectSeeAlso(page, slug, allRows);
  await store.upsertPage(userId, Object.assign({}, page, { see_also: links }));
  return { slug, links, edges: links.length };
}

/**
 * republishAllPages(store, userId) -> { ok, failed, edges }
 * Standalone projection over EVERY page of one user (scripts/mm-admin.js
 * `republish`): same per-page rule, deterministic slug order. Best-effort
 * per page: a failing page is recorded in failed[], never fatal.
 */
async function republishAllPages(store, userId) {
  const allRows = await store.listRows(userId, {});
  const pages = await store.listPages(userId, {});
  const out = { ok: 0, failed: [], edges: 0 };
  // Deterministic order: listPages already sorts by slug; sort again so the
  // contract holds even if the store's ordering ever changes.
  const slugs = pages.map((p) => p.slug).sort();
  for (const slug of slugs) {
    try {
      const r = await republishPageSeeAlso(store, userId, slug, allRows);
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
