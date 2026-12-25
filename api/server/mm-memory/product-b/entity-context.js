'use strict';
// entity-context.js — MM-161f: the ENTITY-REUSE CONTEXT feeders (design doc
// 2026-12-25-mm-161-extraction-core-rewrite.md §2.6 / §4.6).
//
// The original memory MCP FEEDS the extractor the existing entities and
// subjects before the model call, so the model can REUSE what already
// exists instead of minting a new identity per conversation:
//   ledgerEntities(cfg, limit=80) (mcp/memory/lib/work-graph.js:2498) —
//     existing entities from the ledger, most lessons first.
//   formatEntityContext (work-graph.js:319) — the "## EXISTING ENTITIES IN
//     THE WIKI" prompt section with the exact-slug reuse instruction.
//   subjectCatalogue(cfg) (mcp/memory/lib/person.js:1350) — clustered,
//     ranked existing subjects; title-shaped subjects deliberately excluded
//     ("never copy or re-create those shapes": a conversation-title subject
//     is a SINK that attracts every loosely related fact, measured
//     2026-11-28).
// The port fed the extractor NOTHING (design §2.6): the prompts instruct
// "Reuse an existing entity from the list" / "A section ## EXISTING SUBJECTS
// is appended after these instructions" but no list was ever appended. This
// module ports the feeders; ingest-loop.js wires them into the three
// extraction paths at call time.
//
// READ-ONLY: these are queries over the existing ledger (store.listRows).
// No writes, no schema change. Conservative on ambiguity: an EMPTY catalogue
// renders "" — the prompt instruction stands alone, nothing is fabricated.
//
// DEFERRAL (design §4.6 "if cheap"): relevantPagesFor (the 3 closest
// existing pages in full) is NOT ported: it needs the embedding leg wired
// into the ingestion call sites, which is not cheap there. Deferred over a
// fragile integration; revisit when the embedding config is threaded through
// the loop (config.memory.mm.embeddings) as link-growth does.
//
// No personal content anywhere (C8 gate): generic prompts, synthetic
// identifiers only. The title-prefix list below is a MECHANISM constant
// (the original's personal config lives outside the port; the structural
// fallback decides for anything not listed).

// Most lessons first, capped (the original's default limit).
const DEFAULT_ENTITY_LIMIT = 80;
// The original's CATALOGUE_MAX (person.js): the cap keeps the pages most
// worth joining when the store outgrows the prompt budget.
const CATALOGUE_MAX = 60;

// Title-shaped sinks (person.js isTitleShapedSubject, 2026-11-28): a
// conversation-title subject ("MATCHA: …", "COWORK: …") attracts every
// loosely related fact from unrelated chats. The port has no personal
// titlePrefixes config; the structural fallback decides: a leading word
// followed by a separator (colon or space), or a parenthesised date suffix.
const TITLE_DATE_SUFFIX = /[(（]\d{4}-\d{2}(-\d{2})?[)）]\s*$/i;
function isTitleShapedSubject(s) {
  const str = String(s || '');
  // Structural fallback (person.js): a leading word followed by a COLON
  // ("MATCHA: …"), or a parenthesised date suffix. The colon-only form is
  // the port's deliberate tightening: the original's broader leading-word-
  // plus-SPACE rule flags ordinary durable phrases ("Build Verification
  // Practice"), which the port's subject layer depends on. A port-specific
  // titlePrefixes list can be added here when the personal config arrives.
  if (/^\s*\S+[\s]*:[\s]/.test(str)) return true;
  return TITLE_DATE_SUFFIX.test(str);
}

/**
 * True when the subject is the MM-158 DERIVED fallback (the first clause of
 * the lesson text, split on sentence boundary or comma, <=60 chars) rather
 * than a model-named subject. Mirrors ingest-loop.js deriveSubjectFromLesson:
 * a derived clause is not a subject identity, so the row still offers its
 * entity in the entity list.
 */
function isDerivedLessonClause(subject, lesson) {
  const text = String(lesson == null ? '' : lesson).trim();
  if (!text) return false;
  const clause = text.split(/[.!?…]|,/)[0].trim();
  return clause === subject && clause.length <= 60;
}

/**
 * ledgerEntities(store, userId, limit) — existing entities from the ledger
 * (most lessons first), so the extractor reuses their names.
 *
 * The port's ledger rows carry entity:{name,type,slug,scope,subject?,
 * applies_when?,keywords?}; bookkeeping rows carry a `kind` and are NOT
 * lessons (the original's supersede-edge/cooccur rows never count). Rows
 * without an entity are skipped before any .entity access.
 *
 * Returns [{ slug, name, type, appliesWhen, n }] sorted by n desc.
 * Read-only; never throws on a missing/empty store (returns []).
 */
async function ledgerEntities(store, userId, limit = DEFAULT_ENTITY_LIMIT) {
  if (!store || typeof store.listRows !== 'function' || typeof userId !== 'string') return [];
  let rows;
  try {
    rows = await store.listRows(userId, {});
  } catch (_) {
    return []; // conservative: a failed read feeds nothing, never fabricates
  }
  const by = new Map();
  for (const r of rows || []) {
    // Bookkeeping rows (cooccur, audit) carry a kind and no lesson: skip.
    if (!r || r.kind !== undefined) continue;
    // Rows without a LESSON are not lessons (the original counts lessons per
    // entity): skip before any .entity access.
    if (!r.entity || !r.entity.slug) continue;
    if (typeof r.lesson !== 'string' || !r.lesson.trim()) continue;
    // Rows whose identity IS a person/context SUBJECT are the SUBJECT
    // catalogue's domain (person.js clusters subjects separately); the
    // entity list offers method entities. The test is structural: scope
    // person/context (the person rows' own scopes). A collaboration-scoped
    // row with a subject stamp (an extraction row carrying a subject) still
    // offers its entity: the entity list is the extraction prompt's reuse
    // surface, and a subject stamp on a collaboration row is metadata, not
    // a person identity.
    const scope = r.entity.scope;
    if (scope === 'person' || scope === 'context') continue;
    const e =
      by.get(r.entity.slug) ||
      {
        slug: r.entity.slug,
        name: r.entity.name,
        type: r.entity.type,
        appliesWhen: r.entity.applies_when,
        n: 0,
      };
    e.n++;
    by.set(r.entity.slug, e);
  }
  return [...by.values()].sort((a, b) => b.n - a.n).slice(0, limit);
}

/**
 * formatEntityContext(existingEntities) — the "## EXISTING ENTITIES IN THE
 * WIKI" prompt section (the original's formatEntityContext, work-graph.js:
 * 319). Returns "" when there are no existing entities: the prompt's
 * reuse instruction stands alone; nothing is fabricated.
 */
function formatEntityContext(existingEntities) {
  if (!existingEntities || existingEntities.length === 0) return '';
  const list = existingEntities
    .map(
      (e) =>
        `- slug "${e.slug}" (${e.type}): ${e.name}${
          e.appliesWhen ? ` — applies when: ${String(e.appliesWhen).slice(0, 160)}` : ''
        }`,
    )
    .join('\n');
  return (
    '\n\n## EXISTING ENTITIES IN THE WIKI\n\n' +
    'Map new observations to one of these when its name (and the "applies when" text after the dash) describes the lesson. Use the exact slug.\n' +
    'Only create a new entity when none of these is a reasonable match.\n\n' +
    list
  );
}

/**
 * subjectCatalogue(store, userId) — the "## EXISTING SUBJECTS" prompt
 * section (the original's subjectCatalogue, person.js:1350, de-alias-simplified).
 *
 * Clustering: the port clusters by entity.subject (the stable page key the
 * MM-141/158 layers maintain; the original clusters through the alias
 * module's clusterSummaries, which the port does not carry). Rows without a
 * subject carry no subject identity and are skipped. Title-shaped subjects
 * are SINKS and are excluded BEFORE ranking ("never copy or re-create those
 * shapes"); the exclusion note counts them so the omission is visible.
 * Ranked by corroboration (distinct conversations), then row count, then
 * name; capped at CATALOGUE_MAX.
 *
 * Returns "" when the store is empty or holds no durable subject: the
 * prompt's copy rule stands alone (byte-identical on a first-ever run).
 */
async function subjectCatalogue(store, userId) {
  if (!store || typeof store.listRows !== 'function' || typeof userId !== 'string') return '';
  let rows;
  try {
    rows = await store.listRows(userId, {});
  } catch (_) {
    return ''; // conservative: a failed read feeds nothing
  }
  const clusters = new Map();
  for (const r of rows || []) {
    if (!r || r.kind !== undefined) continue; // bookkeeping, not a lesson
    if (!r.entity || !r.entity.slug) continue;
    // Only person/context-scoped rows carry subject identities (the
    // person rows' own scopes); a collaboration row's subject stamp is
    // metadata, not a person subject.
    const scope = r.entity.scope;
    if (scope !== 'person' && scope !== 'context') continue;
    const subject = typeof r.entity.subject === 'string' ? r.entity.subject.trim() : '';
    if (!subject) continue; // no subject identity: never offered
    // A DERIVED subject (MM-158: the first clause of the lesson) is a
    // fragment, not a durable subject name: never offered (it would invite
    // the model to copy a sentence fragment as a page identity).
    if (isDerivedLessonClause(subject, r.lesson)) continue;
    const c = clusters.get(subject) || { subject, scope, facts: 0, convs: new Set() };
    c.facts++;
    if (r.conv) c.convs.add(r.conv);
    clusters.set(subject, c);
  }
  if (!clusters.size) return '';
  // Sinks excluded BEFORE ranking: they neither hold facts correctly nor
  // earn a slot (person.js, measured 2026-11-28).
  const durable = [...clusters.values()].filter((c) => !isTitleShapedSubject(c.subject));
  const hidden = clusters.size - durable.length;
  const top = durable
    .sort(
      (a, b) =>
        b.convs.size - a.convs.size ||
        b.facts - a.facts ||
        String(a.subject).localeCompare(String(b.subject)),
    )
    .slice(0, CATALOGUE_MAX);
  if (!top.length) {
    // Every subject is title-shaped: nothing to offer, but the model is told
    // the shapes exist and must never be re-created (the original's note).
    return (
      '\n\n## EXISTING SUBJECTS: reuse one verbatim when your fact belongs here\n\n' +
      `(${hidden} conversation-title-shaped subject(s) deliberately not offered — never copy or re-create those shapes)\n`
    );
  }
  const more = durable.length - top.length;
  const notes = [];
  if (more > 0) notes.push(`${more} smaller subject(s) omitted`);
  if (hidden > 0)
    notes.push(
      `${hidden} conversation-title-shaped subject(s) deliberately not offered — never copy or re-create those shapes`,
    );
  return (
    '\n\n## EXISTING SUBJECTS: reuse one verbatim when your fact belongs here\n\n' +
    top.map((c) => `- ${c.subject} [${c.scope}]`).join('\n') +
    (notes.length ? `\n(${notes.join('; ')})` : '') +
    '\n'
  );
}

module.exports = {
  ledgerEntities,
  formatEntityContext,
  subjectCatalogue,
  isTitleShapedSubject,
  DEFAULT_ENTITY_LIMIT,
  CATALOGUE_MAX,
};
