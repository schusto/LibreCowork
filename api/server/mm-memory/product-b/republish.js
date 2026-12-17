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

const path = require('path');
const { buildSeeAlso, mergeSeeAlso } = require(path.resolve(__dirname, '..', 'core', 'see-also.js'));
const { resolveSlug } = require(path.resolve(__dirname, '..', 'core', 'alias.js')); // MM-67 (BE-13)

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

  // One fact per distinct statement (recurrence rows are the same fact
  // seen twice; the page shows the fact once, with the strongest state).
  const byText = new Map();
  for (const r of live) {
    const key = String(r.lesson || '').toLowerCase();
    const prev = byText.get(key);
    if (
      !prev ||
      (r.lifecycle === 'confirmed' && prev.lifecycle !== 'confirmed') ||
      r.attested === true
    ) {
      byText.set(key, r);
    }
  }
  const facts = [];
  for (const r of byText.values()) {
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
  const derived =
    canon !== slug
      ? (buildSeeAlso(allRows)[canon] || []).filter((e) => e && e.to !== slug)
      : buildSeeAlso(allRows)[slug] || [];
  // MM-81: the merge itself lives in core/see-also.js (mergeSeeAlso) and is
  // shared with the rebuild's republish loop, so both paths produce
  // byte-identical projections for the same ledger state.
  // MM-115: derived-edge whitelist — explicit related/cooccur entries
  // without a ledger row are purged (the reference REPLACED seeAlso).
  const derivedKeys = new Set(derived.map((e) => `${e.type}|${e.to}`));
  const links = mergeSeeAlso(existing, derived, slug, derivedKeys);
  // One stamp per republish: top-level and front_matter mirror agree.
  const page_updated = new Date().toISOString();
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
    ...(live.some(
      (r) =>
        r.kind === undefined &&
        r.lesson &&
        (r.lifecycle === 'assumption' || r.lifecycle === undefined),
    )
      ? { lifecycle: 'assumption' }
      : live.length
        ? { lifecycle: 'confirmed' }
        : {}),
    ...(live.some((r) => r.attested === true) ? { attested: true } : {}),
    // MM-120: the SET of domains the page's live facts carry (a page can
    // hold facts from several domains). Absent when no live row is stamped
    // (legacy): the review UI's 'unsegmented' bucket. Derived, never
    // accumulated (the projection is rebuilt from the ledger each republish).
    ...(
      [...new Set(live.map((r) => r.domain).filter(Boolean))].length
        ? { domains: [...new Set(live.map((r) => r.domain).filter(Boolean))].sort() }
        : {}
    ),
    facts,
    see_also: links,
    // MM-67 (BE-13): additive projection field - present only when the page
    // IS an alias (the absorbed slug names its canonical identity).
    ...(canon !== slug ? { aliasOf: canon } : {}),
    sources: Math.max(convs.size, live.length ? 1 : 0),
    fact_count: facts.length,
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

module.exports = { projectSeeAlso, republishPage, republishPageSeeAlso, republishAllPages };
