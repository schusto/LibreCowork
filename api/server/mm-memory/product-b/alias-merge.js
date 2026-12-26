'use strict';
// alias-merge.js — MM-67 (card BE-13): the nightly subject-cluster merge
// sub-pass (person-alias pattern, ported from mcp/memory/lib/person-alias.js
// mergePersonClusters — the DETECTION half only).
//
// WHY AN ALIAS ROW AND NOT A PAGE MERGE
// A page is regenerated wholesale from ledger rows keyed by entity.slug, so
// moving facts between pages would be undone by the next republish. The merge
// lives in the ledger: a kind:"alias" row {old, new} saying "slug old is read
// as slug new". core/alias.js resolves every reader through it; a wrong alias
// is revoked by appending a newer alias_revoke row, never by rewriting.
//
// DETECTION (deterministic, zero-LLM — the reference's embedding + model
// identity judge is deliberately NOT ported; the card scopes this pass to an
// exact-match detector):
//   candidate pair = two LIVE page projections with the SAME normalized
//   subject (trim + lowercase + whitespace collapse) and the SAME scope,
//   where the cluster's ANCHOR (most sources) sits STRICTLY BELOW
//   MAX_SOURCES. Threshold ported from the reference: the production
//   measurement that motivated the pass — the stuck duplicate clusters each
//   sat at ONE source, "so neither can ever reach confirmed while the
//   evidence for one subject is split across two identities". MAX_SOURCES=3
//   keeps that door open (a 2-source split still merges) while a cluster
//   whose strongest page already carries 3 conversations of real recurrence
//   is a human decision, never an auto-merge.
//
// CANONICAL (deterministic): the lexicographically SMALLER slug is the
// canonical side, exactly matching core/alias.js aliasMap's union survivor
// rule (the reference's stability property: the survivor depends only on the
// slug SET, never on row order or dates, so re-running consolidation cannot
// flip which page survives and reshuffle the review queue nightly). The
// source-count threshold gates WHO is a candidate, not who wins: the row is
// written old=absorbed (lexicographically larger), new=canonical.
//
// MERGE SEMANTICS (append-only): a merge APPENDS a row; it never moves or
// rewrites rows. The absorbed slug's own lesson rows keep their entity.slug
// (the ledger is append-only); readers resolve the indirection at read time
// (core/alias.js). That is exactly the reference's doctrine: "Moving bullets
// between .md files would be undone by the very next republish. So the merge
// lives where identity lives."
//
// IDEMPOTENCY: the row id is deterministic (aliasRowId('alias', lo, hi),
// same formula as the reference), so appendRow dedupes on (userId, id); the
// pass ALSO pre-filters pairs that already have ANY verdict row (alias or
// alias_revoke, in either direction — negative memory: a revoked pair is not
// re-litigated nightly) and pairs already collapsed by a live alias chain.
// Re-running appends nothing.
//
// GATING (MM-39 discipline): the whole pass is wired into the nightly
// ingestion loop behind memory.mm.ingest.passes.aliasMerge, DEFAULT OFF —
// like MM-65's linkGrowth, an un-attended new writer must not silently
// change runs. This module itself is a pure library: createAliasMerge({
// store }).runPass({ userId }) writes only when called.
//
// Writes go through store.appendRow — the same append-only, contract-
// validated ledger discipline as link-growth.js.

const { pairKey, aliasRowId, aliasVerdicts, aliasMap } = require('../core/alias.js');

// Reference threshold: the stuck clusters each sat at 1 source; 2 keeps the
// merge door open for a split two-source evidence base without touching
// pages that already carry real recurrence.
const MAX_SOURCES = 3; // anchor must be STRICTLY below this (see header)

function normalizeSubject(text) {
  return String(text || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function createAliasMerge({ store } = {}) {
  if (
    !store ||
    typeof store.appendRow !== 'function' ||
    typeof store.listRows !== 'function' ||
    typeof store.listPages !== 'function'
  ) {
    throw new Error('alias-merge: a store with appendRow/listRows/listPages is required');
  }

  /**
   * runPass({ userId }) -> { proposed, merged, skipped, errors }
   * Idempotent: re-running produces the same row ids and appends zero new rows.
   */
  async function runPass(args) {
    const a = args || {};
    if (typeof a.userId !== 'string' || !a.userId) {
      throw new Error('alias-merge: runPass requires a non-empty userId');
    }
    const userId = a.userId;
    const summary = {
      proposed: 0,
      merged: 0,
      skipped: 0,
      // MM-110: touched-slug derivation. Every slug named by an alias /
      // alias_revoke row appended THIS run (row.old and row.new), so the
      // nightly loop can surgically re-project exactly the pages this pass
      // touched. Deduped by the caller.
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

    // Subject per slug: the page projection's `subject` when present, else
    // the entity.subject of the lesson rows under the slug (ingestion files
    // the subject on the ROW entity; the page projection may not mirror it).
    const subjectBySlug = new Map();
    for (const r of allRows) {
      if (!r || r.kind !== undefined || !r.entity || !r.entity.slug) continue;
      if (!subjectBySlug.has(r.entity.slug) && r.entity.subject) {
        subjectBySlug.set(r.entity.slug, r.entity.subject);
      }
    }

    // Source count per slug: the page projection's `sources` when present,
    // else the DISTINCT conversations carrying lesson rows under the slug
    // (the same recurrence count search_work_graph derives). Absent stays
    // unknown (0) and is treated as low: a page with no evidence yet is
    // exactly the split-evidence case this pass exists for.
    const convsBySlug = new Map();
    for (const r of allRows) {
      if (!r || r.kind !== undefined || !r.entity || !r.entity.slug || !r.conv) continue;
      if (!convsBySlug.has(r.entity.slug)) convsBySlug.set(r.entity.slug, new Set());
      convsBySlug.get(r.entity.slug).add(r.conv);
    }
    const sourceCount = (p) => {
      if (typeof p.sources === 'number') return p.sources;
      const set = convsBySlug.get(p.slug);
      return set ? set.size : 0;
    };

    // MM-175 arbitration hardening (owner ruling M-R3 expansion, 2026-12-26):
    // an ATTESTED side never rides a subject-coincidence merge. Same doctrine
    // as merge.js (whose page-side AND row-side guards this mirrors): the
    // wording of an attested statement is contractual (verbatim quote verified
    // or the owner's hand); auto-merging it away on normalized-subject equality
    // would erase contract language by coincidence. Before this guard existed,
    // attested rows arriving via the MM-161 step-3 quote transfer would have
    // been silently absorbable here.
    const attestedBySlug = new Set();
    for (const r of allRows) {
      if (!r || r.kind !== undefined || !r.entity || !r.entity.slug) continue;
      if (r.lifecycle === 'tombstone' || r.lifecycle === 'forgotten') continue;
      if (r.attested === true) attestedBySlug.add(r.entity.slug);
    }

    // Negative memory + stability: every pair that already has ANY verdict
    // row (merge or revoke, either direction) is decided and never re-checked.
    const decided = new Set(aliasVerdicts(allRows).keys());
    // Pairs already collapsed by a live alias chain are the same cluster:
    // comparing them again would re-litigate a settled merge.
    const canonMap = aliasMap(allRows);
    const canonical = (slug) => (canonMap.has(slug) ? canonMap.get(slug) : slug);

    // Candidate clusters: live pages (status != tombstone) with a normalized
    // subject, grouped by (canonical slug, scope, normalized subject).
    const groups = new Map(); // "canon|scope|subject" -> [{slug, sources}]
    for (const p of pages || []) {
      if (!p || !p.slug || p.status === 'tombstone') continue;
      const subject = normalizeSubject(p.subject || subjectBySlug.get(p.slug));
      if (!subject) continue; // no subject anywhere: nothing to match on, never merged
      const key = `${p.scope || ''}|${subject}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ slug: p.slug, subject, sources: sourceCount(p) });
    }

    // Deterministic candidate order: groups by key, members by slug.
    const groupKeys = [...groups.keys()].sort();
    // The group key is "scope|subject": the subject is the last field.
    const subjectOf = (key) => key.slice(key.indexOf('|') + 1);
    const today = new Date().toISOString().slice(0, 10);
    for (const key of groupKeys) {
      const members = groups
        .get(key)
        .slice()
        .sort((x, y) => x.slug.localeCompare(y.slug));
      // The low-source filter (reference semantics): the cluster's ANCHOR
      // (most sources) must sit STRICTLY BELOW the threshold. A pair where
      // the strongest page already carries real recurrence is not an
      // auto-merge candidate: that is a human decision, not this pass.
      const anchor = members.reduce((a, b) => (b.sources > a.sources ? b : a), members[0]);
      const weak = members.filter((m) => m.sources <= MAX_SOURCES);
      if (weak.length < 2 || anchor.sources >= MAX_SOURCES) {
        summary.skipped++;
        continue;
      }
      // Deterministic candidate order: members by slug.
      const ordered = weak.slice().sort((a, b) => a.slug.localeCompare(b.slug));
      for (let i = 0; i < ordered.length; i++) {
        for (let j = i + 1; j < ordered.length; j++) {
          const x = ordered[i].slug,
            y = ordered[j].slug;
          if (canonical(x) === canonical(y)) continue; // same live cluster already
          if (attestedBySlug.has(x) || attestedBySlug.has(y)) {
            summary.skippedAttested = (summary.skippedAttested || 0) + 1;
            continue; // attested wording is contractual: never subject-merged
          }
          const pk = pairKey(x, y);
          if (!pk || decided.has(pk)) continue; // decided: negative memory, free forever
          const [lo, hi] = pk.split('|'); // lo < hi: the deterministic survivor
          summary.proposed++;
          const row = {
            id: aliasRowId('alias', lo, hi),
            kind: 'alias',
            date: today,
            old: hi, // absorbed side = lexicographically larger
            new: lo, // canonical side = lexicographically smaller (aliasMap's rule)
            // Deterministic text (no timestamps, no page-order dependence):
            // the group key already carries the normalized subject.
            why: `auto-merge: same subject "${subjectOf(key)}", low source counts`,
          };
          try {
            await store.appendRow(userId, row);
            summary.merged++;
            // MM-110: both sides of an appended alias row are touched (the
            // absorbed slug republishes through its canonical identity).
            touchSlug(row.old);
            touchSlug(row.new);
            decided.add(pk); // no double row within this run either
          } catch (e) {
            summary.errors.push({ pass: 'alias-merge', id: row.id, error: e.message });
          }
        }
      }
    }

    return summary;
  }

  return { runPass };
}

module.exports = { createAliasMerge, MAX_SOURCES, normalizeSubject };
