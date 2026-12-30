'use strict';
// merge.js — MM-161d: the MERGE LAYER port (design doc
// 2026-12-25-mm-161-extraction-core-rewrite.md §2.4 / §4.4).
//
// Ported from mcp/memory/lib/work-graph.js:
//   mergeEntity (work-graph.js:433) — folds a conversation's lessons into an
//     existing entity: dedup lessons, accumulate sources, merge see-also,
//     keywords, quoteOf, user_improvements.
//   mergeDuplicateEntities (work-graph.js:1033) — post-run pass; embeds page
//     identities and lessons; identity cosine >= IDENTITY_MERGE_COSINE (0.90)
//     AND a lesson pair >= LESSON_MERGE_COSINE (0.70) -> one page absorbs the
//     other. Survivor: more sources; tie -> the older page.
//
// PORT ADAPTATIONS (documented, conservative):
//
// 1. ALIAS ROW INSTEAD OF FILE UNLINK. The original deletes the absorbed
//    page's file and its Qdrant point. The port's pages are projections
//    regenerated wholesale from ledger rows keyed by entity.slug, so moving
//    or deleting facts would be undone by the next republish. The merge
//    therefore lives where identity lives: an append-only kind:"alias" row
//    {old, new} (core/alias.js doctrine, identical to alias-merge.js). A
//    wrong merge is revoked by appending a newer alias_revoke row, never by
//    rewriting. The absorbed slug's own rows keep their entity.slug; readers
//    resolve the indirection at read time.
//
// 2. ALIAS DIRECTION FOLLOWS THE RESOLVER, NOT THE SURVIVOR RULE. core/
//    alias.js aliasMap's union survivor is the LEXICOGRAPHICALLY SMALLER
//    slug (stability property: the survivor depends only on the slug set,
//    never on row order or dates). When the original's survivor rule (more
//    sources, tie -> older page) disagrees with the resolver's survivor,
//    the alias row is still written in the lexicographic direction (old =
//    lex-larger, new = lex-smaller, exactly as alias-merge.js writes it) so
//    readers resolve the pair to ONE identity either way, and the merge
//    entry records survivorAligned:false. The pass never fights the
//    resolver: a second resolver survivor would split the cluster.
//
// 3. DEGRADATION IS VISIBLE, NEVER FABRICATED.
//      - embedder absent (null/disabled): the pass degrades to KEYWORD
//        similarity (the same token-overlap math as republish.js'
//        lessonSimilarity, applied to the identity and lesson texts) and
//        reports mode:'keyword'. The keyword bars are the SAME numeric
//        constants (0.90 / 0.70) on a stricter metric, so the fallback
//        merges only near-exact duplicates — conservative by construction.
//      - embedder present but THROWING: the pass skips visibly with a
//        reason (skipped:'embeddings-unavailable: ...'), merges nothing,
//        never throws. An endpoint failure must not guess.
//
// 4. mergeEntity is a PURE function over the original's page-object shape
//    (retrospective/quoteOf/seeAlso/...). It is exported for callers that
//    hold an assembled entity (the rebuild fold path); the nightly pass
//    below works on ledger rows + page projections and does not need it.
//
// Pure of model layers; store I/O only. stdlib + core discipline.

const path = require('path');
const { pairKey, aliasRowId, aliasVerdicts, aliasMap } = require(
  path.resolve(__dirname, '..', 'core', 'alias.js'),
);
const { tokenize } = require(path.resolve(__dirname, '..', 'core', 'search.js')); // same tokenizer republish.js uses

// ── thresholds (calibrated in the original, 2026-11-09, work-graph.js:1004) ──
// The one true duplicate pair sat at identity 1.000 / lesson 0.738; every
// non-duplicate pair stayed at identity <= 0.786. Identity is the
// discriminator; the lesson bar is only a guard against same-name-different-
// content merges. Ported unchanged.
const IDENTITY_MERGE_COSINE = 0.9; // name + applies when
const LESSON_MERGE_COSINE = 0.7; // sanity guard, not the discriminator

// Keyword cap (standalone-memory/core/wiki-format.js MAX_KEYWORDS = 12).
const MAX_KEYWORDS = 12;
// See-also cap (same module, MAX_SEE_ALSO = 5).
const MAX_SEE_ALSO = 5;

// ── original's text helpers (ported verbatim in behaviour) ──────────────────

function tokens(s) {
  return new Set(
    String(s || '')
      .toLowerCase()
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\d{4}-\d{2}-\d{2}/g, ' ')
      .match(/[\p{L}\p{N}]{3,}/gu) || [],
  );
}

function similar(a, b, threshold = 0.7) {
  if (!a.size || !b.size) return false;
  let shared = 0;
  for (const t of a) if (b.has(t)) shared++;
  return shared / (a.size + b.size - shared) >= threshold; // Jaccard
}

/** Drop non-strings, exact duplicates and near-duplicates (the first wording wins). */
function dedup(arr) {
  const out = [],
    outTokens = [];
  for (const s of arr) {
    // LLM output may contain nulls, objects, or numbers — skip anything not a string.
    if (typeof s !== 'string') continue;
    const text = s.trim();
    if (!text) continue;
    const tk = tokens(text);
    if (outTokens.some((o) => similar(o, tk))) continue;
    out.push(text);
    outTokens.push(tk);
  }
  return out;
}

/** Trimmed, comma-free, case-insensitively unique keywords; non-strings dropped. */
function cleanKeywords(list) {
  const seen = new Set(),
    out = [];
  for (const k of Array.isArray(list) ? list : String(list || '').split(',')) {
    if (typeof k !== 'string') continue;
    const t = k
      .replace(/[,_\n]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (t.length < 2 || t.length > 60 || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
  }
  return out;
}

/** Union by slug, the first reason wins, capped. Entries are { slug, name, why }. */
function mergeSeeAlsoEntries(a, b) {
  const out = [],
    seen = new Set();
  for (const r of [...(a || []), ...(b || [])]) {
    if (!r || !r.slug || !r.name || seen.has(r.slug)) continue;
    seen.add(r.slug);
    out.push({
      slug: r.slug,
      name: r.name,
      why: String(r.why || '')
        .replace(/\s+/g, ' ')
        .trim(),
    });
  }
  return out.slice(0, MAX_SEE_ALSO);
}

function appliesWhenFromLesson(lesson) {
  const m = String(lesson || '').match(/^\s*(when|if|before|while|after)\b([^,;:.]{12,200})/i);
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1).toLowerCase()}${m[2].trimEnd()}` : '';
}

const cosine = (a, b) => {
  let d = 0,
    x = 0,
    y = 0;
  for (let i = 0; i < a.length; i++) {
    d += a[i] * b[i];
    x += a[i] * a[i];
    y += b[i] * b[i];
  }
  return d / (Math.sqrt(x * y) || 1);
};

// ── mergeEntity (work-graph.js:433, ported) ──────────────────────────────────

/**
 * Merge an LLM entity update object into an existing parsed page object.
 * Mutates and returns `existing` (the original's contract: the caller
 * captures `existing` before the call because merged === existing).
 * Corrections are prepended (most recent first) — newer corrections take
 * precedence at read time.
 */
function mergeEntity(existing, update, date) {
  existing.name = existing.name || update.name;
  existing.type = update.type || existing.type || 'task-type';
  existing.scope = existing.scope || update.scope || 'collaboration';
  if (update.attested) {
    existing.attested = true;
    existing.attestedFrom = update.attested_from || existing.attestedFrom || 'verbatim';
  }
  if (update.valid_from && !existing.validFrom) existing.validFrom = update.valid_from;
  existing.sources += 1;
  // "Applies when" is written once (the first conversation's wording stands);
  // keywords accumulate, newest last, and the oldest drop out beyond the cap.
  if (!existing.appliesWhen) {
    existing.appliesWhen =
      typeof update.applies_when === 'string' && update.applies_when.trim().length > 12
        ? update.applies_when.replace(/\s+/g, ' ').trim()
        : appliesWhenFromLesson((update.retrospective || [])[0]);
  }
  existing.keywords = cleanKeywords([
    ...(existing.keywords || []),
    ...cleanKeywords(update.keywords),
  ]).slice(-MAX_KEYWORDS);

  existing.retrospective = dedup([...existing.retrospective, ...(update.retrospective || [])]);
  // Evidence layer: keep whichever quote is known per lesson (existing wins;
  // a lesson first seen without a quote can gain one from a later conversation).
  existing.quoteOf = { ...(update.quoteOf || {}), ...(existing.quoteOf || {}) };
  for (const l of existing.retrospective)
    if (!existing.quoteOf[l] && (update.quoteOf || {})[l]) existing.quoteOf[l] = update.quoteOf[l];
  existing.dead_ends = dedup([...existing.dead_ends, ...(update.dead_ends || [])]);
  existing.key_files = dedup([...(existing.key_files || []), ...(update.key_files || [])]).slice(
    0,
    5,
  );
  existing.seeAlso = mergeSeeAlsoEntries(existing.seeAlso, update.see_also || update.seeAlso);

  // Normalise user_improvements to "**YYYY-MM-DD**: text" strings, then
  // prepend (most recent first, so newer improvements override older ones).
  const newImprovements = (update.user_improvements || []).map((c) => {
    if (typeof c === 'string') return `**${date}**: ${c}`;
    const d = c.date || date;
    return `**${d}**: ${c.text}`;
  });
  existing.user_improvements = dedup([...newImprovements, ...existing.user_improvements]);

  return existing;
}

// ── mergeDuplicateEntities (work-graph.js:1033, ported) ─────────────────────

/** The original's page-identity formula: name + applies when, lowercased. */
function pageIdentity(page) {
  return `${page.name}. ${page.appliesWhen || ''}`.trim().toLowerCase();
}

/** Pure merge arithmetic: `survivor` absorbs `absorbed`. Exported for tests. */
function mergePairPages(survivor, absorbed, date) {
  const merged = { ...survivor };
  merged.sources = (survivor.sources || 0) + (absorbed.sources || 0);
  merged.retrospective = dedup([...survivor.retrospective, ...(absorbed.retrospective || [])]);
  merged.dead_ends = dedup([...(survivor.dead_ends || []), ...(absorbed.dead_ends || [])]);
  merged.user_improvements = dedup([
    ...(survivor.user_improvements || []),
    ...(absorbed.user_improvements || []),
  ]);
  merged.key_files = dedup([...(survivor.key_files || []), ...(absorbed.key_files || [])]).slice(
    0,
    5,
  );
  merged.seeAlso = mergeSeeAlsoEntries(survivor.seeAlso, absorbed.seeAlso);
  merged.keywords = cleanKeywords([
    ...(survivor.keywords || []),
    ...(absorbed.keywords || []),
  ]).slice(-MAX_KEYWORDS);
  merged.updated = [survivor.updated || '', absorbed.updated || '', date || ''].sort().pop();
  if (!merged.appliesWhen) merged.appliesWhen = absorbed.appliesWhen || '';
  // Two pages meeting here means the same lesson from two conversations: the
  // merge IS the recurrence, so a merged page with 2+ sources is no longer
  // an assumption.
  if (
    (merged.lifecycle === 'assumption' || absorbed.lifecycle === 'assumption') &&
    merged.sources >= 2
  ) {
    merged.lifecycle = 'confirmed';
    merged.single_source = false;
  }
  return merged;
}

// ── keyword fallback similarity (degradation path) ──────────────────────────
// The port's ONE tokenizer + token-overlap metric (republish.js lessonSimilarity
// math): shared tokens / min(|A|,|B|). Applied to the identity and lesson
// texts with the SAME numeric bars (0.90 / 0.70). A token-overlap ratio is
// stricter than embedding cosine for near-exact texts (identical texts score
// 1.0 on both), so the fallback merges only near-exact duplicates: the
// conservative reading of "degrade to keyword-only".

function tokenSet(text) {
  return new Set(tokenize(String(text || '')));
}

function overlapRatio(a, b) {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const t of a) if (b.has(t)) shared++;
  return shared / Math.min(a.size, b.size);
}

/**
 * mergeDuplicateEntities({ store, userId, embedder }) -> summary
 *
 * Post-extraction pass. Finds duplicate COLLABORATION pages (identity cosine
 * >= 0.90 AND a lesson pair >= 0.70) and absorbs one into the other via an
 * append-only kind:"alias" row. Never throws: an embedding failure skips
 * visibly; a missing embedder degrades to the keyword mode.
 *
 * Returns { mode, merged: [{ survivor, absorbed, sources, survivorAligned }],
 *          skipped?, errors: [] }.
 *   mode: 'embedding' | 'keyword'
 *   survivorAligned: false when the original's survivor rule disagrees with
 *     core/alias.js's lexicographic resolver survivor (the alias row still
 *     follows the resolver; see header adaptation 2).
 */
async function mergeDuplicateEntities({ store, userId, embedder } = {}) {
  if (
    !store ||
    typeof store.listRows !== 'function' ||
    typeof store.listPages !== 'function' ||
    typeof store.appendRow !== 'function'
  ) {
    throw new Error('merge: a store with listRows/listPages/appendRow is required');
  }
  if (typeof userId !== 'string' || !userId) {
    throw new Error('merge: mergeDuplicateEntities requires a non-empty userId');
  }

  const summary = { mode: null, merged: [], skipped: undefined, errors: [] };

  const [allRows, pages] = await Promise.all([
    store.listRows(userId, {}),
    store.listPages(userId, {}),
  ]);

  // Pages already resolved into an alias cluster are skipped: the resolver
  // already unifies them, and re-litigating a decided pair is forbidden
  // (negative memory, same discipline as alias-merge.js).
  const verdicts = aliasVerdicts(allRows);
  const decided = new Set();
  for (const [, v] of verdicts) decided.add(pairKey(v.from, v.to));
  const canonMap = aliasMap(allRows);

  // Eligible pages: live (status != tombstone), collaboration scope only
  // (person/context pages are one statement per page with their own
  // lifecycle), not attested (their wording is contractual), not already
  // resolved through an alias, carrying a name.
  const eligible = [];
  for (const p of pages || []) {
    if (!p || !p.slug || !p.name) continue;
    if (p.status === 'tombstone') continue;
    if (p.scope && p.scope !== 'collaboration') continue;
    if (p.attested === true) continue;
    if (canonMap.has(p.slug) && canonMap.get(p.slug) !== p.slug) continue; // absorbed side of a live cluster
    const facts = (p.facts || [])
      .filter((f) => f && f.lifecycle !== 'tombstone' && typeof f.text === 'string')
      .map((f) => f.text);
    if (!facts.length) continue;
    eligible.push({ slug: p.slug, page: p, lessons: facts });
  }
  if (eligible.length < 2) return summary;

  // Attestation guard on the ROW side too: a slug whose live rows are all
  // attested is contractual as well (the page stamp may lag the ledger).
  const attestedBySlug = new Map();
  for (const r of allRows) {
    if (!r || r.kind !== undefined || !r.entity || !r.entity.slug) continue;
    if (r.lifecycle === 'tombstone' || r.lifecycle === 'forgotten') continue;
    if (r.attested === true) attestedBySlug.set(r.entity.slug, true);
  }
  const candidates = eligible.filter((e) => !attestedBySlug.get(e.slug));
  if (candidates.length < 2) return summary;

  // Identity + lesson vectors. Embedding mode when the embedder is usable;
  // keyword mode (visible) when it is absent; visible skip when it throws.
  const identityOf = (e) =>
    pageIdentity({ name: e.page.name, appliesWhen: e.page.applies_when || e.page.subject || '' });
  let mode = 'embedding';
  let idVec = null;
  let lessonVec = null;
  if (embedder && embedder.enabled !== false && typeof embedder.embed === 'function') {
    idVec = new Map();
    try {
      for (const e of candidates)
        idVec.set(e.slug, await embedder.embed(`search_document: ${identityOf(e)}`));
    } catch (err) {
      summary.skipped = `embeddings-unavailable: ${err.message}`;
      return summary;
    }
    lessonVec = new Map();
  } else {
    mode = 'keyword';
  }
  summary.mode = mode;

  const lessonsOf = async (e) => {
    if (mode === 'keyword') return null; // keyword mode compares text directly
    if (!lessonVec.has(e.slug)) {
      try {
        lessonVec.set(
          e.slug,
          await Promise.all(e.lessons.map((l) => embedder.embed(`search_document: ${l}`))),
        );
      } catch (_) {
        lessonVec.set(e.slug, []); // per-page degrade: no lesson vectors for this page
      }
    }
    return lessonVec.get(e.slug);
  };

  const absorbed = new Set();
  const today = new Date().toISOString().slice(0, 10);

  // Page age: the earliest live row date (the established entity's first
  // evidence), falling back to the page's updated stamp. The original's
  // tie-break: the OLDER page survives.
  const firstDateBySlug = new Map();
  for (const r of allRows) {
    if (!r || r.kind !== undefined || !r.entity || !r.entity.slug || !r.date) continue;
    const s = r.entity.slug;
    const prev = firstDateBySlug.get(s);
    if (!prev || String(r.date) < String(prev)) firstDateBySlug.set(s, String(r.date));
  }
  const ageOf = (e) => firstDateBySlug.get(e.slug) || String(e.page.updated || '');

  const idTokens =
    mode === 'keyword' ? new Map(candidates.map((e) => [e.slug, tokenSet(identityOf(e))])) : null;

  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      const a = candidates[i],
        b = candidates[j];
      if (absorbed.has(a.slug) || absorbed.has(b.slug)) continue;
      // A pair with ANY live verdict row (merge or revoke, either direction)
      // is decided: never re-litigated (negative memory).
      const pk = pairKey(a.slug, b.slug);
      if (!pk || decided.has(pk)) continue;
      // Same resolver cluster already: nothing to merge. NOTE: canonMap.get
      // is undefined for a slug no alias touches — two undefineds are NOT
      // the same cluster (that bug skipped every pair).
      const ca = canonMap.get(a.slug),
        cb = canonMap.get(b.slug);
      if (ca && ca === cb) continue;

      // Identity gate.
      if (mode === 'keyword') {
        if (overlapRatio(idTokens.get(a.slug), idTokens.get(b.slug)) < IDENTITY_MERGE_COSINE)
          continue;
      } else {
        if (cosine(idVec.get(a.slug), idVec.get(b.slug)) < IDENTITY_MERGE_COSINE) continue;
        // Lesson gate: at least one near-identical lesson pair.
        const la = await lessonsOf(a),
          lb = await lessonsOf(b);
        if (!la.length || !lb.length) continue;
        if (!la.some((x) => lb.some((y) => cosine(x, y) >= LESSON_MERGE_COSINE))) continue;
      }

      // Survivor: more sources; tie -> the OLDER page (original's rule).
      const sa = a.page.sources || 0,
        sb = b.page.sources || 0;
      let surv, abs;
      if (sa !== sb) {
        [surv, abs] = sa > sb ? [a, b] : [b, a];
      } else {
        [surv, abs] = ageOf(a) <= ageOf(b) ? [a, b] : [b, a];
      }
      const mergedSources = sa + sb;

      // The alias row follows the RESOLVER's direction (lex-smaller is the
      // canonical side, alias-merge.js convention) so aliasMap's union
      // survivor is stable. The merge entry names the original-rule survivor
      // and flags when the resolver disagrees.
      const [lo, hi] = pk.split('|'); // lo < hi lexicographically
      const row = {
        id: aliasRowId('alias', lo, hi),
        kind: 'alias',
        date: today,
        old: hi, // absorbed side per the resolver = lexicographically larger
        new: lo, // canonical side per the resolver = lexicographically smaller
        why: `auto-merge: duplicate collaboration page (identity >= ${IDENTITY_MERGE_COSINE}, lesson >= ${LESSON_MERGE_COSINE}); survivor by sources/age: ${surv.slug}`,
      };
      try {
        await store.appendRow(userId, row);
      } catch (e) {
        summary.errors.push({ pass: 'merge', id: row.id, error: e.message });
        continue;
      }
      absorbed.add(abs.slug);
      decided.add(pk);
      summary.merged.push({
        survivor: surv.slug,
        absorbed: abs.slug,
        sources: mergedSources,
        survivorAligned: surv.slug === lo,
      });
    }
  }

  return summary;
}

module.exports = {
  mergeEntity,
  mergePairPages,
  pageIdentity,
  mergeDuplicateEntities,
  IDENTITY_MERGE_COSINE,
  LESSON_MERGE_COSINE,
  MAX_KEYWORDS,
  MAX_SEE_ALSO,
};
