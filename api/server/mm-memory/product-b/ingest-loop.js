'use strict';
// ingest-loop.js — the ingestion loop (handover 2026-12, Part B):
//   readConversations -> proposeLessons -> persist (store.appendRow) -> pointers.
//
// Persistence rules (handover §3B.3-4):
//   - Proposals become lesson rows with lifecycle "assumption" and
//     attested:false. Nothing is ever auto-confirmed; the review UI is the
//     gate. (The ledger-row contract carries no verification_status field;
//     lifecycle=assumption + attested=false IS the unverified state, and
//     resolve_assumption flips it.)
//   - Row ids are deterministic hashes of (conversationId, lowercased
//     lesson): re-running ingestion is idempotent via appendRow's
//     (userId,id) uniqueness.
//   - Pointers advance ONLY for conversations whose batches were fully
//     processed (all rows persisted, or zero rows / explicit skip). A failed
//     appendRow leaves that conversation's pointer untouched: the next run
//     re-reads it and covers the gap.
//   - Per-user isolation: every read and write carries userId.
//
// MM-39 (BE-2): the double-loop (agent-improvement) and personal-learning
// passes run here alongside the extraction pass, behind per-pass toggles
// (memory.mm.ingest.passes.{extraction,agentImprovement,personalLearning},
// booleans, default true each; config is injected like coexistence.js's,
// `config` at construction). A disabled pass is skipped with reason code
// 'pass-disabled' in the run summary: zero model calls, zero cost. The
// extraction pass's behavior is UNCHANGED: with no config, no promptStore
// and no passes option, the loop runs exactly the extraction pass as before.
//
// New-pass persistence discipline (identical to extraction): proposals go
// through the SAME proposalToRow + store.appendRow path (lifecycle=assumption,
// attested=false, verbatim quote, deterministic row id per (conversationId,
// lesson)). A conversation counts as fully processed only when EVERY enabled
// pass over it succeeded (no failed row, no pass error); pointers advance
// under that same rule, per user.
//
// MM-58: the extraction call carries the per-user 'memory-extraction' prompt
// hash in the memo key, same discipline as the BE-2 passes: editing the
// extraction prompt (prompt-store appendRevision) rotates the key and
// invalidates cached extraction verdicts. Resolved per user from the injected
// promptStore; with no promptStore injected (pre-MM-39 wiring) the call
// carries no promptHash and the key is byte-identical to before.
//
// MM-48: per-user ingestion pass preferences. The deployment config stays
// the ADMIN CEILING; a user may opt out (or in) per pass on top of it. The
// loop consults the effective state (ceiling AND user pref) per user via the
// optional `passPrefs` option: an object with getEffective(userId), or a
// plain { userId -> {extraction, agentImprovement, personalLearning} } map.
// Absent (the default): pass enablement is exactly the MM-39 config toggle,
// behaviour unchanged. Minimal-diff choice (documented): the resolver is
// wrapped in per-pass proxies at the top of each user iteration, so every
// downstream enablement check reads the SAME passEnabled[passName] flags it
// always did; no control flow below the per-user loop changed.
//
// DISTILL FOLDING (design decision, MM-39): the distill sub-pass folds only
// when a conversation produced >= 2 agent-improvement lessons (the live
// distill runs over accumulated pages; per-conversation folding below two
// lessons has nothing to merge). runDistillSubPass is all-or-nothing: a
// refused or failed fold keeps every lesson.
//
// MM-138 (nightly relink, docs/design/2026-12-18-mm-129-nightly-relink-
// design.md): runLinkPassOnly({ userId?, userIds?, force?, budgetMs?,
// dryRun? }) runs ONE link pass over the whole graph through the EXISTING
// link-growth mechanism (candidate generation + judge + verdict memory, no
// new algorithm) plus the MM-110 surgical republish of the touched slugs,
// WITHOUT touching conversation ingest. Whole-graph nightly is the default
// (old-system faithful, work-graph.js:2016); force stays manual-only.
// Resumable: verdict memory makes decided pairs free, so a cut run resumes
// at the next undecided pair. The relink timer knob is
// memory.mm.relinkIntervalHours (SEPARATE from ingest.intervalHours, Erik
// ruling 2026-12-18); product-b/scheduler.js drives it.

const crypto = require('crypto');
const path = require('path');
// MM-65 (BE-12): the nightly link-growth pass (cooccur + token-overlap links).
const { createLinkGrowth } = require('./link-growth.js');
// MM-101: shared per-turn content hygiene (the combined call site cleans each
// turn before shaping, same discipline as ingest.js and ingest-passes.js).
const hygiene = require('./hygiene.js');
// MM-104: the combined extraction+personal call (MM-103 design).
const { buildCombinedMessages, combinedPromptHash } = require('./combined-prompt.js');
const { _userQuoteOk } = require('./ingest-passes.js');
// MM-161f: the ENTITY-REUSE CONTEXT feeders (design §2.6/§4.6). The original
// memory MCP feeds the extractor the existing entities/subjects before the
// call so the model can REUSE what already exists; the port fed it nothing.
// Read-only over the store; an empty catalogue renders "" (nothing appended).
const { ledgerEntities, formatEntityContext, subjectCatalogue } = require('./entity-context.js');
// MM-161e: the EVIDENCE GATES port (design §2.5/§4.5). The original memory
// MCP verifies every extracted lesson before it becomes a row (verbatim
// quote containment, log-shape, work-graph-self, subject_free). The gate
// runs over flattened extraction proposals BEFORE proposalToRow/persistRow;
// drops are recorded as reasons in the run summary (cost-meter honesty).
const { verifyExtractionEvidence } = require('./evidence-gate.js');
// MM-140 Layer 1: the ingest-time similarity gate reuses the Layer-2
// similarity math (republish.js) — one tokenizer, one metric, no duplicate.
const {
  lessonTokenSet: mm140TokenSet,
  lessonSimilarity: mm140Similarity,
  MM_140_SIMILARITY_THRESHOLD: MM140_DEFAULT_THRESHOLD,
  // MM-147: publish-on-ingest reuses the EXISTING publish primitive (full
  // projection: facts, see_also, domains, lifecycle, embeddings). Never
  // hand-roll a projection.
  republishPage,
} = require('./republish.js');

const KIND_TO_ENTITY_TYPE = {
  fact: 'fact',
  preference: 'preference',
  correction: 'correction',
  project: 'project',
};
const SCOPES = new Set(['collaboration', 'person', 'context']);

function slugify(text) {
  const s = String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return s || 'lesson';
}

// MM-161c: the ORIGINAL's slugify (standalone-memory/core/wiki-format.js):
// 60-char cap, the contract v1 slug pattern's own limit
// (^[a-z0-9][a-z0-9-]{0,59}$). The port's 40-char slugify truncated the
// model's exact-slug reuse ('verify-runtime-structures-before-patching', 42
// chars -> 40), breaking entity identity. The stable-slug path (entity slug,
// subject slug) uses this; the legacy 40-char slugify stays for the
// name-fallback base and back-compat of existing callers/tests.
function slugify60(text) {
  const s = String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return s || 'lesson';
}

// MM-158: derive a subject from a lesson when the model omits one.
// Conservative: only complete sentences (terminal punctuation) >= 40 chars.
// The subject is the first clause (split on sentence boundary or comma),
// trimmed, max 60 chars. Returns null when no honest derivation is possible.
function deriveSubjectFromLesson(lesson) {
  const text = String(lesson || '').trim();
  if (text.length < 40) return null;
  // Must end with terminal punctuation (complete sentence).
  if (!/[.!?…]$/.test(text)) return null;
  // First clause: split on sentence boundary or comma, take the first part.
  const clause = text.split(/[.!?…]|,/)[0].trim();
  if (clause.length < 10) return null;
  return clause.slice(0, 60);
}

// MM-146: the combined path's extraction items carry the model's subject as
// a TOP-LEVEL field (transport normalizeItems passes it through additively),
// while proposalToRow reads hint.subject. This lifts a top-level subject into
// the entity_hint so the combined extraction path reaches the SAME stable
// slug + entity.subject rule as the proposeLessons path (mapProposal builds
// entity_hint.subject). Additive: an existing entity_hint.subject wins;
// anything absent degrades to the pre-MM-146 subjectless behavior.
function normalizeExtractionHint(p) {
  if (!p || typeof p !== 'object') return p;
  if (
    typeof p.subject === 'string' &&
    p.subject.trim() &&
    !(
      p.entity_hint &&
      typeof p.entity_hint === 'object' &&
      typeof p.entity_hint.subject === 'string'
    )
  ) {
    return {
      ...p,
      entity_hint: {
        name: p.entity_hint && p.entity_hint.name,
        type: p.entity_hint && p.entity_hint.type,
        scope: p.scope || (p.entity_hint && p.entity_hint.scope),
        subject: p.subject,
      },
    };
  }
  return p;
}

function rowId(convId, lesson) {
  return crypto
    .createHash('sha256')
    .update(`${convId}\u0000${String(lesson).toLowerCase()}`)
    .digest('hex')
    .slice(0, 16);
}

// MM-104 (D2/D5/D8): a combined call FAILED when it errored or returned an
// unparseable TOTAL failure (disabled verdict). A section-level partial is NOT
// a failure: one good section persists and the call is not retried.
function combinedCallFailed(res) {
  const v = res && res.verdict;
  return !v || v.disabled === true || !v.sections || typeof v.sections !== 'object';
}

// MM-104 (D8): exactly ONE immediate retry per failed combined call, no
// sleep. The second failure returns the degraded verdict: the caller records
// the errors entry and does NOT advance the pointer (the next nightly
// re-reads at combined price). No fallback to separate passes anywhere.
async function callCombinedOnce(modelLayer, req) {
  // D8: exactly ONE immediate retry per failed combined call, no sleep.
  // The retry is decided by the FIRST attempt's own result (before any memo
  // state is consulted): the second failure, if it comes, is the degraded
  // verdict that stands. No fallback to separate passes anywhere.
  const first = await modelLayer.call('combined', req);
  if (!combinedCallFailed(first)) return first;
  // A CONFIG gap (zero-LLM, no model id) is not retryable: the second call
  // would degrade identically. Only call/parse failures get the retry.
  const firstReason = (first.verdict && first.verdict.reason) || '';
  if (/no model transport configured|no model id/i.test(firstReason)) return first;
  // The retry happened: flag the request so the model layer does NOT cache
  // the degraded verdict (D8: the next nightly must re-attempt at combined
  // price via the pointer mechanism, not serve a memo hit).
  req.__mm104RetryProbe = true;
  const second = await modelLayer.call('combined', req);
  if (combinedCallFailed(second)) {
    // Mark the degraded verdict as a CALL failure (distinct from a config
    // gap) so the loop records an errors entry and does NOT advance the
    // pointer: the next nightly re-reads at combined price (D8).
    return {
      ...second,
      verdict: {
        ...(second.verdict || {}),
        disabled: true,
        reason: 'combined-call-failed',
        reason_detail:
          (second.verdict && second.verdict.reason) || firstReason || 'combined call failed',
      },
    };
  }
  return second;
}

// MM-104 (D5): personal-section proposals -> contract Proposal objects with
// the personal-pass gates applied post-hoc (the same gates
// createPersonalLearningPass applies): statement, subject and the verbatim
// userQuoteOk quote gate. Items failing a gate yield a reason, not a row.
function personalSectionProposals(section, cleanedTurns) {
  const proposals = [];
  const reasons = [];
  for (const p of (section && section.proposals) || []) {
    if (!p || typeof p !== 'object') continue;
    const statement = String(p.statement != null ? p.statement : p.lesson || '')
      .replace(/\s+/g, ' ')
      .trim();
    const quote = String(p.quote || '')
      .replace(/\s+/g, ' ')
      .trim();
    const subject = String(p.subject || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!statement || statement.length < 8) {
      reasons.push('malformed:no-statement');
      continue;
    }
    if (!subject) {
      reasons.push('malformed:no-subject');
      continue;
    }
    if (!_userQuoteOk(quote, cleanedTurns)) {
      reasons.push('malformed:quote-not-in-user-turns');
      continue;
    }
    const scope = p.scope === 'context' ? 'context' : 'person';
    proposals.push({
      lesson: statement,
      quote,
      verification_status: 'unverified',
      provenance: { type: 'inferred' },
      entity_hint: { name: subject, type: 'fact', scope },
    });
  }
  return { proposals, reasons };
}

// ── MM-140 Layer 1: the ingest-time similarity gate ─────────────────────────
// PREVENTION layer: a reworded restatement of an existing fact must not
// accumulate as a new row. Before a proposed row is appended, it is checked
// against the user's existing live lesson rows with the MM-99 token-overlap
// SET ratio (shared tokens / min(|A|,|B|), the same math as link-growth's
// pair pre-filter, via republish.js' lessonSimilarity — the Layer-2 collapse
// reuses the identical function). Conservative: only a hit at ratio >=
// threshold collapses; below it the row appends exactly as before MM-140
// (zero behavior change). Exact-text duplicates never reach the gate:
// rowId(convId, lesson) idempotency already dedupes them; this gate handles
// the REWORDED case only.
//
// MERGE-VS-SUPERSEDE (documented decision, option (b) from the MM-140 card):
// a near-duplicate hit runs the EXISTING MM-130-era lifecycle path —
// resolve.js' `correct` action (core/lifecycle.js doCorrect): the old wording
// is TOMBSTONED (link_invalidate audit row + in-place replacement, the
// established retire/replace pattern) and the NEW wording is stored as a
// fresh row carrying the newest attestation's conv. This is the card's
// option (b) "supersede the old wording with the new": wording replacement
// through the existing lifecycle semantics, never a new state machine.
//
// WHY NOT OPTION (a) (recurrence merge): the recurrence pattern (resolve.js
// ledgerState) only fans out across rows with IDENTICAL statement text —
// siblings share the lesson exactly. A reworded restatement is not a
// recurrence sibling, so (a) would require inventing a new merge semantic
// (append a sibling with different text + in-place wording update without a
// lifecycle transition), which the provenance rules forbid ("never invent
// new state semantics"). `correct` is the established wording-replacement
// path: tombstone + fresh row, both auditable, no fabricated owner ruling
// (the action carries no attestation: provenance stays 'inferred').
// MM-154: two-source promotion is now automatic at ingestion (the original
// memory MCP behavior, restored). The merge gate itself still never
// auto-promotes (a wording replacement is not a recurrence), but the
// two-source rule fires separately after the append: when the subject
// group reaches 2+ distinct conversations, the row is promoted to
// lifecycle='confirmed', attested=false.
//
// WHY NOT MM-130 SUPEREDE: supersede is typed PAGE-replacement semantics
// (the loser page gains lifecycle superseded + a typed edge; both pages
// survive). A reworded fact on the SAME page is not a page replacement;
// using supersede here would fabricate page-level edges the owner never
// decided.
//
// EVIDENCE: the tombstoned old row keeps its conv; the fresh row carries the
// incoming conv. The two-source rule counts DISTINCT conversations across
// recurrence siblings sharing the statement text — a rewording does not
// fabricate a second source for the OLD text, and the new text starts its
// own evidence trail. That is the honest accounting.
//
// TARGET GROUPING: proposalToRow derives the entity slug from the lesson
// text (slugify(lesson)-hash6), so a reworded restatement lands on a
// DIFFERENT slug than the original. The gate therefore groups candidate
// rows by the stable subject key: entity.subject when present, else
// entity.name. A candidate WITHOUT a subject key never merges (conservative:
// never fuzzy-match subjectless rows).

/**
 * The stable grouping key for the gate; null when the row has none.
 * MM-141: extracted to core/subject-key.js so listAssumptions (evidence
 * counting) and the gate share ONE provenance pattern with no circular
 * require. The body is byte-identical to the pre-MM-141 local function.
 */
const mm140SubjectKey = require(path.resolve(__dirname, '..', 'core', 'subject-key.js')).subjectKey;

/**
 * mm140FindMergeTarget({ rows, candidate, threshold }) -> { row, ratio } | null
 * Pure: the best (highest-ratio) live lesson row of the candidate's subject
 * group whose token-overlap ratio with the candidate is >= threshold.
 * rows: the user's existing live lesson rows (store.listRows).
 * candidate: the proposed row (proposalToRow output).
 */
function mm140FindMergeTarget({ rows, candidate, threshold }) {
  const key = mm140SubjectKey(candidate);
  if (!key) return null;
  const candTokens = mm140TokenSet(candidate.lesson);
  if (!candTokens.size) return null;
  let best = null;
  for (const r of rows || []) {
    if (!r || r.lesson === undefined) continue;
    if (mm140SubjectKey(r) !== key) continue;
    const ratio = mm140Similarity(candTokens, mm140TokenSet(r.lesson));
    if (ratio >= threshold && (!best || ratio > best.ratio)) best = { row: r, ratio };
  }
  return best;
}

/** Map one contract proposal (post-mapProposal) to a ledger lessonRow. */
// MM-120: the producing prompt's DOMAIN. The ingestion loop knows which pass
// produced each row, so the domain is stamped at append time (same discipline
// as lifecycle). Legacy rows carry no domain: the review UI shows them under
// an 'unsegmented' bucket rather than guessing (inference dressed as data).
const DOMAINS = Object.freeze(['personal', 'reflection', 'world']);

function proposalToRow(proposal, batch, domain) {
  const lesson = String((proposal && proposal.lesson) || '').trim();
  if (!lesson) return null;
  const convId = (batch && batch.source && batch.source.conversation_id) || 'unknown';
  const hint =
    proposal.entity_hint && typeof proposal.entity_hint === 'object' ? proposal.entity_hint : {};
  const scopeRaw = hint.scope || proposal.scope;
  const name = String(hint.name || slugify(lesson).slice(0, 30) || 'lesson');
  const subject = typeof hint.subject === 'string' ? hint.subject.trim() : '';
  // MM-141 Layer 2: SLUG STABILITY. A row whose subject is a real noun phrase
  // (personal-learning / extraction rows) gets a STABLE slug: slugify(subject),
  // no batch/lesson hash, so the same subject recurring across conversations
  // lands on ONE page instead of spawning a fragment per conversation. The
  // hash suffix stays for rows without a real subject (conservative, matches
  // the MM-140 gate rule: subjectless rows never fuzzy-match). The
  // agent-improvement pass's subject is a concrete/general LABEL, not a page
  // subject; those rows keep the hardcoded name ('agent-improvement') in the
  // slug base and the hash suffix, preserving the existing bucket behavior.
  // MM-146: a LABELLED_SUBJECT ('concrete'/'general'/'disputed', any case) is
  // NOT a page subject. It is treated as ABSENT end to end: no entity.subject
  // and no stable slug, so the row keeps the hash-slug bucket and the
  // agent-improvement bucket cannot be corrupted by a model emitting a label
  // as its subject.
  const LABELLED_SUBJECTS = new Set(['concrete', 'general', 'disputed']);
  let realSubject = subject && !LABELLED_SUBJECTS.has(subject.toLowerCase()) ? subject : '';
  // MM-158: DERIVE a subject when the model omits one. The original memory
  // MCP derived subjects from the lesson text; the port left subjectless rows
  // to fragment (1,409 subjectless lesson rows in the live store, each on its
  // own hash-slug page). The derivation is conservative: only when the lesson
  // is a complete sentence (ends with terminal punctuation) and long enough to
  // name a subject (>= 40 chars). The derived subject is the first clause of
  // the lesson (split on sentence boundary or comma), trimmed, max 60 chars.
  // This is the same discipline as MM-146B's deriveSubject in republish.js,
  // applied at ingestion time so the row carries the subject from the start
  // (no republish needed to group it). The derived subject is marked with a
  // domain_provenance-style marker? No: the subject is a page key, not a
  // domain. It rides as entity.subject like any model-emitted subject. The
  // gate and the review queue see it as a real subject.
  if (!realSubject) {
    const derived = deriveSubjectFromLesson(lesson);
    if (derived) realSubject = derived;
  }
  // MM-161c: ENTITY-NAME-BASED SLUG DERIVATION (design §4.3). The original
  // memory MCP's identity chain is entity name -> slugify(name) -> slug ->
  // page; the port derived the slug from the LESSON TEXT, so every distinct
  // lesson minted its own slug (11k one-fact pages vs the original's 302
  // named-entity pages). The slug now comes from the NAMED ENTITY when one
  // exists (hint.name: the transport's flattened entity items and the
  // original's extractor both carry it), then the person subject, then the
  // MM-158 derived subject as a fallback. The hash suffix survives ONLY for
  // entity-less, subject-less fallback rows (the MM-140 gate rule: those
  // rows never fuzzy-match). The model's own slug (hint.slug, the original's
  // exact-slug reuse rule) wins when present: reuse-existing-entity means
  // the page identity is the slug the extractor copied from the existing
  // entity list.
  const entitySlugRaw = typeof hint.slug === 'string' && hint.slug.trim() ? hint.slug.trim() : '';
  const entityName = typeof hint.name === 'string' && hint.name.trim() ? hint.name.trim() : '';
  const stableSlug =
    (entitySlugRaw && slugify60(entitySlugRaw)) ||
    (entityName && slugify60(entityName)) ||
    (realSubject && slugify60(realSubject)) ||
    null;
  const slugBase = stableSlug || slugify(lesson);
  // MM-159: EXACT-RECURRENCE SLUG STABILITY. When a row's lesson text is
  // IDENTICAL to an existing live row (exact recurrence), the new row should
  // land on the SAME slug as the existing row, not a new hash-slug fragment.
  // The current code gives subjectless rows a hash suffix based on batch_id,
  // so the same lesson from a different conversation gets a different slug
  // and a different page. The original memory MCP merged exact recurrences
  // onto one page (the merge IS the recurrence). Fix: check if an existing
  // live row has the same lesson text (exact, lowercased). If so, reuse its
  // slug. This is the slug-level counterpart of the MM-140 Layer 1 gate
  // (which merges the ROWS); this merges the PAGES.
  let slug = stableSlug
    ? slugBase.slice(0, 60)
    : `${slugBase}-${rowId(batch && batch.batch_id, lesson).slice(0, 6)}`.slice(0, 60);
  // MM-179 gate-hygiene: the previous `rowForRecurrence` binding here was
  // dead (no reader anywhere in the module); removed under --max-warnings=0.
  const entity = {
    name,
    // MM-161c: the entity's own type (hint.type, the original's
    // task-type/tool/project/user) wins; the legacy kind mapping is the
    // fallback for flat proposals.
    type:
      (typeof hint.type === 'string' && hint.type.trim()) ||
      KIND_TO_ENTITY_TYPE[proposal.kind] ||
      'fact',
    slug,
    scope: SCOPES.has(scopeRaw) ? scopeRaw : 'collaboration',
  };
  if (realSubject) entity.subject = realSubject;
  // MM-161c: the entity's applies_when and keywords ride on the row (contract
  // v1 $defs.entity allows both), so the page projection and the merge layer
  // (MM-161d) can reuse the entity's identity without re-extracting it.
  if (typeof hint.applies_when === 'string' && hint.applies_when.trim())
    entity.applies_when = hint.applies_when.trim();
  if (Array.isArray(hint.keywords) && hint.keywords.length)
    entity.keywords = hint.keywords.filter((k) => typeof k === 'string' && k.trim());

  const row = {
    id: rowId(convId, lesson),
    conv: convId,
    date: (batch && batch.source && batch.source.date) || new Date().toISOString().split('T')[0],
    entity,
    lesson,
    lifecycle: 'assumption',
    // MM-120: the producing prompt's domain (personal | reflection | world).
    // Absent when the caller passes no domain (legacy/test callers).
    ...(DOMAINS.includes(domain) ? { domain } : {}),
    attested: false,
    provenance: { type: 'inferred' },
  };
  if (proposal.quote) row.quote = proposal.quote;
  // mapProposal already downgrades attested->inferred; keep any other typed
  // provenance (e.g. "user") but never "attested" at ingestion.
  if (proposal.provenance && proposal.provenance.type && proposal.provenance.type !== 'attested') {
    row.provenance = { type: proposal.provenance.type };
  }
  return row;
}

function createIngestionLoop({
  store,
  modelLayer,
  ingestAdapter,
  config,
  promptStore,
  passes,
  passPrefs,
  embedder: embedderOption,
  mm140Threshold: mm140ThresholdOption,
  mm140ResolveRunner: mm140ResolveRunnerOption,
} = {}) {
  if (!store || typeof store.appendRow !== 'function')
    throw new Error('ingest-loop: store with appendRow is required');
  if (!ingestAdapter) throw new Error('ingest-loop: ingestAdapter is required');

  // MM-39 (BE-2): per-pass toggles from module config (memory.mm.ingest.passes).
  // Booleans, default true each: a missing config or missing key enables the
  // pass. `passes` (option) overrides the config for tests.
  const mmCfg = (config && config.memory && config.memory.mm) || {};
  const passesCfg =
    (mmCfg.ingest && typeof mmCfg.ingest.passes === 'object' && mmCfg.ingest.passes) || {};
  const toggle = (key) => {
    if (passes && typeof passes[key] === 'boolean') return passes[key];
    return passesCfg[key] !== false;
  };

  // MM-161f: per-user entity-reuse context, built ONCE per runPass user
  // (the ledger only grows via this same loop's persistRow, so a per-run
  // snapshot is consistent within a run; the next run sees the new rows).
  // Both feeders are read-only and never throw: a failed read yields ""
  // (the prompt instruction stands alone; nothing is fabricated).
  const entityContextFor = async (uid) => {
    try {
      return formatEntityContext(await ledgerEntities(store, uid));
    } catch (_) {
      return '';
    }
  };
  const subjectCatalogueFor = async (uid) => {
    try {
      return await subjectCatalogue(store, uid);
    } catch (_) {
      return '';
    }
  };

  // MM-140 Layer 1: the ingest-time similarity gate threshold. Default the
  // MM-136 measurement (0.5, republish.js' MM_140_SIMILARITY_THRESHOLD);
  // override via options.mm140Threshold or config
  // memory.mm.ingest.mm140Threshold (number in (0, 1]). A non-number or an
  // out-of-range value falls back to the default (never silently disables).
  const mm140ThresholdRaw = (() => {
    if (typeof mm140ThresholdOption === 'number') return mm140ThresholdOption;
    if (mmCfg.ingest && typeof mmCfg.ingest.mm140Threshold === 'number')
      return mmCfg.ingest.mm140Threshold;
    return MM140_DEFAULT_THRESHOLD;
  })();
  const mm140Threshold =
    typeof mm140ThresholdRaw === 'number' && mm140ThresholdRaw > 0 && mm140ThresholdRaw <= 1
      ? mm140ThresholdRaw
      : MM140_DEFAULT_THRESHOLD;

  // MM-140 Layer 1: the resolve runner the gate uses for the `correct`
  // replacement. Injected via the `mm140ResolveRunner` option (the route and
  // the admin CLI construct it with the same store the loop uses); when
  // absent the gate degrades to plain append (never blocks ingestion, never
  // throws). Lazy-required to keep the module graph acyclic.
  let mm140ResolveRunner = mm140ResolveRunnerOption || null;
  const ensureMm140Resolve = () => {
    if (mm140ResolveRunner) return mm140ResolveRunner;
    try {
      const { createResolveRunner } = require('./resolve.js');
      mm140ResolveRunner = createResolveRunner({ store });
      return mm140ResolveRunner;
    } catch (e) {
      console.error(`[mm140-gate] resolve runner unavailable: ${e.message}`);
      return null;
    }
  };

  // MM-140 Layer 1: the ONE persistence path every proposed row goes
  // through. Appends via store.appendRow exactly as before MM-140, UNLESS
  // the row hits the similarity gate against the user's existing live rows
  // (same subject key, token-overlap ratio >= mm140Threshold), in which case
  // the old wording is REPLACED through the existing lifecycle path
  // (resolve.js `correct`: tombstone + fresh row — see the Layer-1 block
  // doc above). Returns { outcome: 'appended' | 'replaced', ... }.
  const persistRowInner = async (uid, row) => {
    const subjectKey = mm140SubjectKey(row);
    if (subjectKey && typeof store.listRows === 'function') {
      // The gate needs the existing rows of the row's subject group. The
      // entitySlug index filter does not fit (the slug is lesson-derived and
      // differs per rewording), so the query is userId-scoped and the JS
      // filter is the subject key. Only lesson rows, only live.
      const existing = await store.listRows(uid, {});
      const live = existing.filter(
        (r) => r.lesson !== undefined && r.lifecycle !== 'tombstone' && r.kind === undefined,
      );
      // Replay rule: a conversation that already has a row in this subject
      // group is a REPLAY, not a new attestation. Falling through to
      // appendRow makes the replay an idempotent no-op (deterministic rowId
      // for the exact wording; the tombstoned old wording keeps its id and
      // stays retired). Without this, a replay re-proposes BOTH wordings and
      // the gate corrects each against the other in an endless ping-pong.
      const convSeen = existing.some(
        (r) => r.kind === undefined && r.conv === row.conv && mm140SubjectKey(r) === subjectKey,
      );
      if (convSeen) {
        // The wording already live in this subject group? Skip: the fresh row
        // from a previous correct has a salted id, so appendRow would create a
        // second live copy. Otherwise appendRow is the deterministic-id no-op
        // (the tombstoned row keeps its id and stays retired).
        const replayLive = live.some(
          (r) => String(r.lesson || '').toLowerCase() === String(row.lesson || '').toLowerCase(),
        );
        if (replayLive) return { outcome: 'skipped', reason: 'replay-live' };
        // MM-153: the replay branch is NOT a similarity-gate bypass. The
        // anti-ping-pong rule exists for the EXACT-wording replay (the gate
        // correcting a replay against its own previous output, endlessly);
        // a REWORDED restatement from the same conv is a new wording and
        // must face the same gate as any other candidate. Measured live
        // 2026-12-28: a post-gate pair at ratio 0.82 escaped through this
        // branch (conv 5feea4e0). The exact-wording skip above already
        // returned; what remains here is a non-exact wording, so run the
        // same live-similarity check and route a hit through the same
        // correct path. The tombstoned-wording resurrection guard applies
        // too: a wording the gate already retired must not re-enter.
        const replayCandKey = String(row.lesson || '').toLowerCase();
        const replayDead = existing.filter(
          (r) => r.lesson !== undefined && r.lifecycle === 'tombstone' && r.kind === undefined,
        );
        const replayLiveHit = mm140FindMergeTarget({
          rows: live,
          candidate: row,
          threshold: mm140Threshold,
        });
        const replaySelfHit =
          replayLiveHit && String(replayLiveHit.row.lesson || '').toLowerCase() === replayCandKey;
        const replayDeadHit = mm140FindMergeTarget({
          rows: replayDead,
          candidate: row,
          threshold: mm140Threshold,
        });
        // Anti-ping-pong, replay branch: the candidate wording matches BOTH a
        // live row and a tombstoned row (the two wordings of a past correct,
        // re-proposed together by a full replay). Replacing would flip the
        // pair back and forth forever; the gate already retired one wording,
        // so the replay is skipped. This is the SAME rule the main gate path
        // applies (deadHit && !liveHit -> skip); here the pair case needs the
        // explicit skip because both hits exist.
        if (replayDeadHit && replayLiveHit && !replaySelfHit)
          return { outcome: 'skipped', reason: 'replay-pingpong' };
        if (!replaySelfHit && replayDeadHit && !replayLiveHit)
          return { outcome: 'skipped', reason: 'tombstoned' };
        if (replayLiveHit && !replaySelfHit) {
          const replayRunner = ensureMm140Resolve();
          if (replayRunner) {
            try {
              const res = await replayRunner.resolveAssumption({
                userId: uid,
                id: replayLiveHit.row.id,
                decision: 'correct',
                new_text: row.lesson,
                conv: row.conv,
              });
              return {
                outcome: 'replaced',
                targetId: replayLiveHit.row.id,
                newRowId: res.outcome && res.outcome.newRow,
              };
            } catch (e) {
              // A failed replacement must never fail the ingestion run:
              // fall through to the plain append (same contract as the
              // main gate path above).
              console.error(
                `[mm140-gate] replay correct failed for ${replayLiveHit.row.id}: ${e.message}; appending`,
              );
            }
          }
        }
        await store.appendRow(uid, row);
        return { outcome: 'appended', replay: true };
      }
      const candKey = String(row.lesson || '').toLowerCase();
      const dead = existing.filter(
        (r) => r.lesson !== undefined && r.lifecycle === 'tombstone' && r.kind === undefined,
      );
      const exactLive = live.some((r) => String(r.lesson || '').toLowerCase() === candKey);
      // Similarity against TOMBSTONES is the replay guard: a wording the gate
      // already retired must not resurrect. Exact live matches fall through to
      // appendRow idempotency (same conv => deterministic-id no-op; different
      // conv => the recurrence sibling append, the pre-MM-140 behavior).
      // A live similar match REPLACES; a tombstoned-wording match SKIPS
      // (the gate already retired that wording; re-appending would resurrect
      // it). Exact live matches fall through to appendRow idempotency.
      const deadHit = mm140FindMergeTarget({
        rows: dead,
        candidate: row,
        threshold: mm140Threshold,
      });
      // The candidate is NEVER its own replacement: doCorrect tombstones the
      // target and appends a fresh row, so a replay re-proposing the same
      // wording must fall through to appendRow idempotency (same conv =>
      // deterministic-id no-op), not re-tombstone the fresh row.
      const liveHit = mm140FindMergeTarget({
        rows: live,
        candidate: row,
        threshold: mm140Threshold,
      });
      const selfHit = liveHit && String(liveHit.row.lesson || '').toLowerCase() === candKey;
      const hit = exactLive || selfHit ? null : liveHit;
      if (!exactLive && !selfHit && deadHit && !liveHit)
        return { outcome: 'skipped', reason: 'tombstoned' };

      if (process.env.MM140_GATE_DEBUG) {
        console.error(
          `[mm140-gate] candidate="${String(row.lesson).slice(0, 40)}" key=${subjectKey} ` +
            `live=${live.length} hit=${hit ? hit.row.id.slice(0, 6) + '@' + hit.ratio.toFixed(2) : 'none'}`,
        );
      }
      const runner = hit ? ensureMm140Resolve() : null;
      if (hit && runner) {
        // Option (b): wording replacement through the EXISTING lifecycle
        // path — resolve.js `correct` (tombstone the old row with a
        // link_invalidate audit row, store the new wording as a fresh row).
        // No attestation is supplied: provenance stays inferred, nothing is
        // auto-promoted. The runner is injected (see ensureMm140Resolve);
        // without it the gate degrades to append (never blocks ingestion).
        try {
          const res = await runner.resolveAssumption({
            userId: uid,
            id: hit.row.id,
            decision: 'correct',
            new_text: row.lesson,
            // The incoming conversation travels as the action's conv: the
            // fresh row carries it (doCorrect: fresh.conv = action.conv ||
            // row.conv), so the new wording's evidence trail starts at the
            // conversation that attested it.
            conv: row.conv,
          });
          return {
            outcome: 'replaced',
            targetId: hit.row.id,
            newRowId: res.outcome && res.outcome.newRow,
          };
        } catch (e) {
          // A failed replacement must never fail the ingestion run: log and
          // fall through to the plain append (the redundancy regrows for this
          // one row; the ledger stays honest).
          console.error(`[mm140-gate] correct failed for ${hit.row.id}: ${e.message}; appending`);
        }
      }
    }
    // MM-159: EXACT-RECURRENCE SLUG STABILITY at persistence time. When a
    // row's lesson text is IDENTICAL to an existing live row (exact
    // recurrence), the new row should land on the SAME slug as the existing
    // row, not a new hash-slug fragment. The original memory MCP merged exact
    // recurrences onto one page (the merge IS the recurrence). The slug was
    // computed in proposalToRow without store access; here we have the store.
    // Check if an existing live row has the same lesson text (exact,
    // lowercased). If so, reuse its slug so the new row lands on the same
    // page. This is the slug-level counterpart of the MM-140 Layer 1 gate
    // (which merges the ROWS); this merges the PAGES.
    if (row.lesson !== undefined && row.entity && row.entity.slug) {
      const lessonKey = String(row.lesson).toLowerCase();
      // Fetch the rows here: the MM-159 check runs for every row, including
      // subjectless ones that skip the subjectKey block above.
      const allRows = await store.listRows(uid, {});
      const existingSame = allRows.find(
        (r) =>
          r.lesson !== undefined &&
          r.lifecycle !== 'tombstone' &&
          r.kind === undefined &&
          String(r.lesson).toLowerCase() === lessonKey,
      );
      if (existingSame && existingSame.entity && existingSame.entity.slug) {
        const sameSlug = existingSame.entity.slug;
        if (sameSlug !== row.entity.slug) {
          // Re-point the row to the existing slug. The row keeps its own id
          // (deterministic rowId(conv, lesson)); only the slug changes so the
          // page projection merges.
          row.entity = Object.assign({}, row.entity, { slug: sameSlug });
        }
      }
    }

    await store.appendRow(uid, row);

    // MM-154: automatic two-source promotion. The original memory MCP
    // (mcp/memory/lib/person.js) auto-confirms a fact seen in a second
    // conversation: "if (existing.lifecycle === 'assumption' && existing.conv
    // !== row.conv) { existing.lifecycle = 'confirmed'; }". The port had the
    // twoSourcePromotion rule in core/lifecycle.js but never applied it
    // automatically (the ingest-loop comment said "merge NEVER auto-promotes
    // — two-source promotion stays an owner decision"). Erik's ruling
    // 2026-12-28: "facts with two sources can be considered true and should
    // be treated as if I had confirmed them. If I object, I can always
    // reject or correct them. They need to be distinguishable from attested
    // truths, but they are no assumptions and should not be suggested for my
    // review."
    //
    // Promotion is IN-PLACE on the appended row (the ledger is append-only,
    // but lifecycle is a mutable field on the row, not a new row: the
    // original did the same). attested stays false: only the owner attests.
    // The row is distinguishable from attested truths by attested === false
    // + lifecycle === 'confirmed'. Erik's reject/correct override still
    // applies through resolve_assumption.
    if (subjectKey && row.lifecycle === 'assumption') {
      const afterRows = await store.listRows(uid, {});
      const groupConvs = new Set(
        afterRows
          .filter(
            (r) =>
              r.lesson !== undefined &&
              r.lifecycle !== 'tombstone' &&
              r.kind === undefined &&
              mm140SubjectKey(r) === subjectKey,
          )
          .map((r) => r.conv)
          .filter(Boolean),
      );
      if (groupConvs.size >= 2) {
        // In-place lifecycle transition through the existing gated surface
        // (replaceLedgerRow: the same path mcp-tools' replaceRow uses). The
        // ledger stays append-only for DECISIONS; a lifecycle stamp is a
        // state change on the same row, not a new decision. attested stays
        // false: only the owner attests.
        row.lifecycle = 'confirmed';
        if (typeof store.replaceLedgerRow === 'function') {
          await store.replaceLedgerRow(uid, row);
        }
        return { outcome: 'appended-promoted', promoted: true };
      }
    }

    return { outcome: 'appended' };
  };

  // MM-114: lazily constructed embedder cache (constructed once per loop,
  // reused across runs; null when embeddings are disabled or construction
  // fails). Injection via the `embedder` option overrides this.
  let _embedderCache = null;

  // MM-114/MM-147: the lazily constructed embedder, extracted from
  // republishTouchedSlugs so the ingest publish and the nightly surgical
  // republish share ONE construction (injection wins; otherwise built once
  // per loop and cached; disabled or failing construction degrades to null
  // = keyword-only, never fatal).
  const ensureMmEmbedder = () => {
    const injected = embedderOption || null;
    if (injected) return injected;
    if (!_embedderCache) {
      _embedderCache = { embedder: null };
      try {
        if (typeof store.db === 'function') {
          const { createSemanticLeg } = require('./embeddings.js');
          const leg = createSemanticLeg({ db: store.db(), appConfig: config });
          _embedderCache.embedder = leg ? leg.embedder : null;
        }
      } catch (_e) {
        _embedderCache.embedder = null; // degrade: no vectors, never fatal
      }
    }
    return _embedderCache.embedder;
  };

  // MM-147 (publish-on-ingest): after a row is persisted, republish its page
  // so the fact is immediately visible to search and UI. Before MM-147 the
  // only republish triggers were resolve decisions and the nightly link
  // pass, so a freshly ingested row had NO page projection until something
  // else touched its slug (measured: the Ella conversation's 14 rows had
  // zero page projections; correctly ingested facts were invisible).
  //
  // CHOICE: per-row republish on ingest. At current scale (hundreds of rows
  // per conversation) the per-row cost is acceptable, and republishPage is
  // idempotent, so a replay rewrites the projection, never duplicates it.
  //
  // MM-147 HARDENING (handover 2026-12-21): the per-row publish passes NO
  // embedder. MM-147 originally passed ensureMmEmbedder() inline, so every
  // persisted row did a synchronous HTTP fetch to the embeddings endpoint
  // before the projection was stored. Measured (MM-148 salvage): at bulk
  // scale the sequential fetches compound into a silent multi-minute stall
  // (1,398 slugs froze a run; the same work as two passes — republish
  // without embedder, then `mm-admin embed` — completed cleanly). The
  // per-row publish now stores the projection keyword-only (the fact is
  // findable by the keyword leg immediately); the vector is filled by the
  // END-OF-RUN vector sweep below (this run's unique persisted slugs,
  // embedded ONCE each) plus the nightly `mm-admin embed` backfill as the
  // safety net. The "immediately searchable" promise is satisfied by the
  // keyword leg at publish time and the semantic leg at the sweep. The
  // BOUNDED paths (republishTouchedSlugs, resolve-driven republish) KEEP
  // their inline embedder: single-page or small-set, and they benefit from
  // the vector.
  //
  // Best-effort: a thrown error (store or projection failure) is logged and
  // swallowed. Ingestion must never fail because of a publish.
  const publishOnIngest = async (uid, row) => {
    const slug = row && row.entity && row.entity.slug;
    if (!slug) return;
    try {
      // MM-147 hardening: NO embedder here (see the block comment). The
      // projection is stored keyword-only; the end-of-run sweep vectorizes.
      await republishPage(store, uid, slug, null);
      // MM-147 hardening: record the slug for the end-of-run vector sweep
      // (the MM-147 code comment's optimization path, taken for the VECTOR
      // only — the projection still publishes per-row, so MM-109's
      // per-conversation finalize semantics are untouched).
      runEmbedSlugs.add(`${uid}\u0000${slug}`);
    } catch (e) {
      console.error(`[mm147-publish] republish failed for slug "${slug}": ${e.message}`);
    }
  };

  // MM-147 hardening: this run's unique persisted slugs (uid+slug pairs),
  // embedded ONCE each by the end-of-run sweep. A Set keyed "uid\0slug":
  // N rows on one slug sweep once, not N times.
  const runEmbedSlugs = new Set();

  // MM-147: persistRow stays the ONE persistence entry point; the publish
  // wraps it so every PERSISTED outcome ('appended', 'replaced') publishes
  // the row's slug. 'skipped' outcomes persisted nothing this run: no
  // publish (backfilling pre-MM-147 rows is MM-148's scope, not a side
  // effect of ingestion).
  const persistRow = async (uid, row) => {
    const result = await persistRowInner(uid, row);
    if (result && result.outcome !== 'skipped') {
      await publishOnIngest(uid, row);
    }
    return result;
  };

  // MM-39 (BE-2): the two new pass factories, injected for tests; required
  // together with promptStore when a new pass is enabled (the loop cannot
  // construct them without a prompt store, and never silently degrades).
  const agentImprovementPass = (passes && passes.agentImprovementPass) || null;
  const personalLearningPass = (passes && passes.personalLearningPass) || null;
  const distillRunner = (passes && passes.runDistillSubPass) || null;

  // MM-65 (BE-12): the link-growth pass runs after the per-user conversation
  // passes, once per runPass. MM-112: the LLM pair judgment is the DEFAULT
  // decision path (judgeEnabled, default true). A growth failure never fails
  // the ingestion run: it is recorded in summary.linkGrowth and swallowed.
  // Toggle: memory.mm.ingest.passes.linkGrowth (or passes.linkGrowth),
  // DEFAULT OFF — the existing nightly behaviour is unchanged until the
  // deployment opts in (same discipline as the MM-39 pass toggles, but
  // inverted default: an un-wired new pass must not silently change runs).
  const linkGrowthPass = (passes && passes.linkGrowthPass) || null;
  // MM-112: the toggle accepts BOTH forms: boolean true (legacy, all
  // defaults) and the object block (enabled key inside, defaults for missing
  // keys). A plain `false` (or absent) still disables the pass.
  const linkGrowthCfg = () => {
    if (passes && typeof passes.linkGrowth === 'boolean') return { enabled: passes.linkGrowth };
    if (passes && passes.linkGrowth && typeof passes.linkGrowth === 'object')
      return passes.linkGrowth;
    const lg = passesCfg.linkGrowth;
    if (lg && typeof lg === 'object' && !Array.isArray(lg)) return lg;
    return { enabled: lg === true };
  };
  const linkGrowthEnabled = () => linkGrowthCfg().enabled === true;
  // MM-90: the LLM judge reads its prompt from the 'link-judge' prompt-store
  // slot, so the loop passes its prompt store through. Without one the judge
  // degrades VISIBLY (summary.link.degraded), never silently.
  // MM-108: optional tunables for the link pass, read from
  // memory.mm.ingest.passes.linkGrowth (object form; the boolean toggle
  // above still works: a boolean is not an object, so the tunables stay
  // at their module defaults). MM-112: the six knobs (candidateTopK,
  // candidateThreshold, maxNewPerPage, runBudget, judgeEnabled,
  // preFilterMinRareTokens) join the same block. The DEFAULT lives in
  // link-growth.js only.
  const ensureLinkGrowth = () => {
    if (linkGrowthPass) return linkGrowthPass;
    const lgCfg = linkGrowthCfg();
    const tunables = lgCfg && typeof lgCfg === 'object' && !Array.isArray(lgCfg) ? lgCfg : {};
    return createLinkGrowth({
      store,
      modelLayer,
      promptStore,
      // MM-112: the full module config rides through so the pass can build
      // the semantic leg itself (resolveEmbeddingsConfig reads
      // config.memory.mm.embeddings; embeddings off => visible degradation).
      appConfig: config,
      ...(Number.isFinite(tunables.noiseThreshold)
        ? { noiseThreshold: tunables.noiseThreshold }
        : {}),
      ...(Number.isFinite(tunables.overlapMin) ? { overlapMin: tunables.overlapMin } : {}),
      ...(Number.isFinite(tunables.overlapMinRatio)
        ? { overlapMinRatio: tunables.overlapMinRatio }
        : {}),
      ...(Number.isFinite(tunables.perSlugCap) ? { perSlugCap: tunables.perSlugCap } : {}),
      ...(Number.isFinite(tunables.runBudget) ? { runBudget: tunables.runBudget } : {}),
      ...(Number.isFinite(tunables.candidateTopK) ? { candidateTopK: tunables.candidateTopK } : {}),
      ...(Number.isFinite(tunables.candidateThreshold)
        ? { candidateThreshold: tunables.candidateThreshold }
        : {}),
      ...(Number.isFinite(tunables.maxNewPerPage) ? { maxNewPerPage: tunables.maxNewPerPage } : {}),
      ...(Number.isFinite(tunables.preFilterMinRareTokens)
        ? { preFilterMinRareTokens: tunables.preFilterMinRareTokens }
        : {}),
      ...(typeof tunables.judgeEnabled === 'boolean'
        ? { judgeEnabled: tunables.judgeEnabled }
        : {}),
      // MM-138: the pass-local wall-clock budget (yaml knob; the pass's own
      // PLACEHOLDER default stands when absent).
      ...(Number.isFinite(tunables.budgetMs) ? { budgetMs: tunables.budgetMs } : {}),
    });
  };

  // MM-67 (BE-13): the nightly alias/subject-cluster merge sub-pass (the
  // person-alias pattern). Deterministic (zero-LLM: exact normalized subject
  // match + low source count). Toggle: memory.mm.ingest.passes.aliasMerge
  // (or passes.aliasMerge), DEFAULT OFF - same discipline as linkGrowth: an
  // un-attended new writer must not silently change runs. A failure never
  // fails the ingestion run: it is recorded in summary.aliasMerge.
  const aliasMergePass = (passes && passes.aliasMergePass) || null;
  const aliasMergeEnabled = () => {
    if (passes && typeof passes.aliasMerge === 'boolean') return passes.aliasMerge;
    return passesCfg.aliasMerge === true;
  };
  const ensureAliasMerge = () => {
    if (aliasMergePass) return aliasMergePass;
    const { createAliasMerge } = require('./alias-merge.js');
    return createAliasMerge({ store });
  };

  // MM-161d: the nightly entity-merge sub-pass (port of the original's
  // mergeDuplicateEntities, work-graph.js:1033). Duplicate collaboration
  // pages absorb via an append-only kind:"alias" row (core/alias.js
  // doctrine). Toggle: memory.mm.ingest.passes.entityMerge (or
  // passes.entityMerge), DEFAULT OFF — same discipline as linkGrowth/
  // aliasMerge: an un-attended new writer must not silently change runs.
  // A failure never fails the ingestion run: recorded in summary.entityMerge.
  const entityMergePass = (passes && passes.entityMergePass) || null;
  const entityMergeEnabled = () => {
    if (passes && typeof passes.entityMerge === 'boolean') return passes.entityMerge;
    return passesCfg.entityMerge === true;
  };
  const ensureEntityMerge = () => {
    if (entityMergePass) return entityMergePass;
    // The pass is a function, not a factory: wrap it so the call site keeps
    // the runPass({ userId }) shape of the other passes. The embedder is the
    // loop's shared lazy construction (ensureMmEmbedder): disabled or
    // failing construction degrades to null = the pass's visible keyword
    // mode, never fatal.
    const { mergeDuplicateEntities } = require('./merge.js');
    return {
      runPass: async ({ userId }) =>
        mergeDuplicateEntities({ store, userId, embedder: ensureMmEmbedder() }),
    };
  };

  // MM-131 follow-up (Erik ruling 2026-12-18): the skill-promotion pass runs
  // at the END of the nightly session, after the growth passes and the
  // republish. Toggle: memory.mm.skillPromotion.enabled, DEFAULT OFF — same
  // discipline as linkGrowth/aliasMerge: an un-attended new writer must not
  // silently change runs. A failure NEVER fails the ingestion run: it is
  // recorded in summary.skillPromotion and swallowed (Erik ruling: the
  // nightly ingestion result is unaffected; drafts are a review artifact).
  const skillPromotionPass = (passes && passes.skillPromotionPass) || null;
  const skillPromotionEnabled = () => {
    if (passes && typeof passes.skillPromotion === 'boolean') return passes.skillPromotion;
    const sp = mmCfg.skillPromotion;
    if (sp && typeof sp === 'object' && !Array.isArray(sp)) return sp.enabled === true;
    return false;
  };
  const ensureSkillPromotion = () => {
    if (skillPromotionPass) return skillPromotionPass;
    const { createSkillPromotion } = require('./skill-promotion.js');
    const sp =
      mmCfg.skillPromotion && typeof mmCfg.skillPromotion === 'object' ? mmCfg.skillPromotion : {};
    return createSkillPromotion({
      store,
      modelLayer,
      promptStore,
      // The whole block rides as knobs: enabled + outDir are read by the
      // nightly block below; the maturity bars (minSources,
      // minRetrospective, minSourcesDelta) are consumed by the pass itself.
      knobs: sp,
    });
  };

  // MM-48: per-user pass preferences. `passPrefs` is optional; without it
  // the loop behaves exactly as before (config ceiling only). With it, the
  // effective state (ceiling AND user pref) is resolved per user at the top
  // of that user's iteration and applied through per-pass proxies, so the
  // existing passEnabled checks below stay the single enablement point.
  function prefsResolverFor(uid) {
    if (!passPrefs) return null;
    if (typeof passPrefs.getEffective === 'function') return passPrefs;
    if (passPrefs && typeof passPrefs === 'object')
      return { getEffective: async () => passPrefs[uid] || null };
    return null;
  }

  // MM-138: the MM-110 surgical republish of touched slugs, extracted
  // VERBATIM from runPass's republish block (same code, same semantics:
  // only EXISTING pages are touched, best-effort, byte-identical
  // projections) so runLinkPassOnly and runPass share ONE implementation.
  // summary must carry `republished: { ok: 0, failed: [] }` before the call.
  async function republishTouchedSlugs(summary, users) {
    const { republishPageSeeAlso } = require('./republish.js');
    // MM-114: refresh the touched pages' vectors best-effort while
    // republishing. MM-147: the lazy construction now lives in
    // ensureMmEmbedder (shared with the ingest publish; same semantics:
    // injection wins, otherwise constructed ONCE from the module config,
    // disabled or failing construction degrades to null = keyword-only).
    const mmEmbedder = ensureMmEmbedder();
    summary.republished = { ok: 0, failed: [] };
    for (const uid of [...new Set(users)]) {
      // Touched slugs: from this run's linkGrowth + aliasMerge entries.
      // Guard: a disabled pass records the disabled-object form (or an
      // error entry with no slugs); both are skipped.
      const touched = new Set();
      for (const entry of Array.isArray(summary.linkGrowth) ? summary.linkGrowth : []) {
        for (const slug of (entry && entry.slugs) || []) touched.add(slug);
      }
      for (const entry of Array.isArray(summary.aliasMerge) ? summary.aliasMerge : []) {
        for (const slug of (entry && entry.slugs) || []) touched.add(slug);
      }
      // MM-161d: the entity-merge pass's touched slugs (survivor + absorbed).
      for (const entry of Array.isArray(summary.entityMerge) ? summary.entityMerge : []) {
        for (const slug of (entry && entry.slugs) || []) touched.add(slug);
      }
      if (!touched.size) continue;
      // Deterministic order: sorted slugs.
      const slugs = [...touched].sort();
      try {
        const allRows = await store.listRows(uid, {});
        for (const slug of slugs) {
          try {
            const r = await republishPageSeeAlso(store, uid, slug, allRows, mmEmbedder);
            if (r) summary.republished.ok++; // null = no page: never created
          } catch (e) {
            summary.republished.failed.push({ slug, error: e.message });
          }
        }
      } catch (e) {
        summary.republished.failed.push({ userId: uid, error: e.message });
      }
    }
  }

  /**
   * runPass({ userId?, userIds? }) -> summary
   *   userIds given  -> exactly those users (manual trigger, tests).
   *   userId given   -> that one user (POST /ingest/run for the caller).
   *   neither        -> every user with conversations (the nightly schedule).
   */
  async function runPass(opts = {}) {
    let users = [];
    if (Array.isArray(opts.userIds) && opts.userIds.length) {
      users = opts.userIds.slice();
    } else if (typeof opts.userId === 'string' && opts.userId) {
      users = [opts.userId];
    } else if (typeof ingestAdapter.listUserIds === 'function') {
      users = await ingestAdapter.listUserIds();
    }

    // MM-89: the summary's meter is THIS RUN's meter. Reset at the start of
    // every runPass so the reported byPhase/disabledCalls reflect the passes
    // that ran now, not the process lifetime (the memo cache is untouched:
    // replays stay free, they just report cacheHits for this run).
    if (modelLayer && modelLayer.meter && typeof modelLayer.meter.resetRun === 'function') {
      modelLayer.meter.resetRun();
    }

    const summary = {
      users: [],
      proposals: 0,
      persisted: 0,
      failedRows: 0,
      conversationsProcessed: 0,
      // MM-109: honest run accounting. conversationsCompleted counts every
      // conversation fully processed this run; conversationsRemaining counts
      // the conversations that were read but NOT completed (budget cut, or a
      // failure); budgetExhausted is true only when the time budget stopped
      // the run.
      conversationsCompleted: 0,
      conversationsRemaining: 0,
      budgetExhausted: false,
      reasons: [],
      errors: [],
      passes: {},
    };

    // MM-109: optional per-run time budget. runPass({ budgetMs }) overrides
    // the config (memory.mm.ingest.budgetMs). When exceeded, the run stops
    // cleanly AFTER the current conversation finishes (never mid-conversation)
    // and returns normally with budgetExhausted: true.
    const budgetMs = (() => {
      if (Number.isFinite(opts.budgetMs) && opts.budgetMs > 0) return opts.budgetMs;
      if (Number.isFinite(mmCfg.ingest && mmCfg.ingest.budgetMs) && mmCfg.ingest.budgetMs > 0)
        return mmCfg.ingest.budgetMs;
      return null;
    })();
    const runStart = Date.now();
    const budgetExceeded = () => budgetMs != null && Date.now() - runStart >= budgetMs;

    // MM-39 (BE-2): pass enablement for this run (toggles + injection check).
    // A new pass that is enabled but un-injected degrades to disabled with an
    // explicit reason: the run stays honest, extraction is never affected.
    const passEnabled = {
      extraction: toggle('extraction'),
      agentImprovement: toggle('agentImprovement') && !!agentImprovementPass && !!promptStore,
      personalLearning: toggle('personalLearning') && !!personalLearningPass && !!promptStore,
    };
    if (!passEnabled.agentImprovement) {
      summary.passes.agentImprovement = {
        enabled: false,
        reason: toggle('agentImprovement')
          ? 'not-wired (no pass/promptStore injected)'
          : 'pass-disabled',
      };
    }
    if (!passEnabled.personalLearning) {
      summary.passes.personalLearning = {
        enabled: false,
        reason: toggle('personalLearning')
          ? 'not-wired (no pass/promptStore injected)'
          : 'pass-disabled',
      };
    }
    // MM-104 (D3): the combined extraction+personal call runs ONLY when
    // effective extraction AND effective personalLearning are both true
    // (admin ceiling AND user pref). Any other combination runs today's code
    // path untouched. agentImprovement is NOT in the merge.
    const combinedEnabled = passEnabled.extraction && passEnabled.personalLearning;
    if (combinedEnabled) {
      summary.passes.combined = { enabled: true };
    } else {
      summary.passes.combined = {
        enabled: false,
        reason: 'not-both-effective (requires extraction AND personalLearning)',
      };
    }

    for (const uid of [...new Set(users)]) {
      const userResult = {
        userId: uid,
        conversations: 0,
        proposals: 0,
        persisted: 0,
        failedRows: 0,
        pointersAdvanced: 0,
        conversationsCompleted: 0,
        conversationsRemaining: 0,
      };
      // MM-48: resolve this user's effective pass state (ceiling AND user
      // pref). No passPrefs (the default): passEnabled stays as computed
      // above, behaviour unchanged.
      let userPassEnabled = passEnabled;
      const prefs = prefsResolverFor(uid);
      if (prefs) {
        let eff = null;
        try {
          const r = await prefs.getEffective(uid);
          eff = r && (r.user || r);
        } catch (e) {
          summary.errors.push({ userId: uid, error: `pass-prefs lookup failed: ${e.message}` });
        }
        if (eff && typeof eff === 'object') {
          userPassEnabled = {
            extraction: passEnabled.extraction && eff.extraction !== false,
            agentImprovement: passEnabled.agentImprovement && eff.agentImprovement !== false,
            personalLearning: passEnabled.personalLearning && eff.personalLearning !== false,
          };
        }
      }
      // MM-48 discipline: the combined path follows the EFFECTIVE state.
      userPassEnabled.combined =
        combinedEnabled && userPassEnabled.extraction && userPassEnabled.personalLearning;
      // MM-58: the extraction prompt identity for this user's memo key.
      // No promptStore injected (pre-MM-39 wiring): undefined => the key is
      // the pre-MM-58 construction, behaviour unchanged.
      let extractionPromptHash;
      if (promptStore) {
        try {
          extractionPromptHash = await promptStore.promptHash(uid, 'memory-extraction');
        } catch (e) {
          summary.errors.push({
            userId: uid,
            error: `memory-extraction promptHash lookup failed: ${e.message}`,
          });
        }
      }
      // MM-109: declared OUTSIDE the try so the per-user remaining-count
      // reconciliation below can always see it.
      let byConv = new Map();
      // MM-109: conversations read but never finalized (a throw inside
      // proposeLessons, a budget cut, a failed pass). A conversation is
      // finalized exactly once (finalizeConv removes it from processedConvs).
      const readConvIds = new Set();
      // MM-109: conversations finalized per-conversation (pointer advanced,
      // counter bumped). Declared OUTSIDE the try so the remaining-count
      // reconciliation can always see it.
      const finalizedConvIds = new Set();
      try {
        const turns = await ingestAdapter.readConversations({ userId: uid, usePointers: true });
        // MM-109: every conversation read this run is tracked for the honest
        // remaining count, even if a later throw (e.g. inside proposeLessons)
        // prevents byConv from being built.
        for (const t of turns) readConvIds.add(t.conversationId);
        // MM-48 resolution happens ABOVE this point, so the combined routing
        // decision (D3) is known before any model call: with the combined
        // path active, proposeLessons (the extraction-tier call) is NOT run
        // at all — the combined call replaces it, and no extraction phase is
        // fabricated on the meter (D2).
        const processedConvs = new Set();
        // MM-109: conversations whose pointer was advanced per-conversation
        // (finalizeConv) in an EARLIER block. MM-104 (D8) semantics: a failed
        // pass removes the conversation from processedConvs, and a later pass
        // succeeding over it must NOT re-add it (the end-of-run sweep would
        // then advance a pointer that should stay put). The end-of-run
        // reconciliation revokes the counter for any conversation advanced
        // here whose LATER pass failed, so pointersAdvanced matches D8
        // exactly (test-ingest-passes "pointers: advance only for
        // fully-processed conversations").
        const advancedConvs = new Set();
        // MM-109: conversations finalized with the pointer DEFERRED (the
        // combined block: agentImprovement may still run and fail over them).
        // They stay in processedConvs; the end-of-run sweep advances them
        // only if no later pass failed (D8).
        const deferredFinals = new Set();
        // MM-109: conversations with a FAILED pass (row-append failure or a
        // pass throw). Their pointer must not move, even if an earlier block
        // already finalized them.
        const passFailedConvs = new Set();
        // MM-104 (D8): conversations whose COMBINED call failed after the one
        // retry. The pointer must NOT advance for them (the next nightly
        // re-reads at combined price), and no later pass (agentImprovement,
        // which still runs alongside combined per D3) may advance it either.
        const combinedBlocked = new Set();

        // MM-109: per-conversation finalize. A conversation that reached this
        // point fully processed (every enabled pass over it succeeded) has
        // its rows ALREADY persisted (appendRow is idempotent by (userId,id),
        // so a replay after a kill is safe); its pointer advances NOW, not at
        // the end of the run. A killed run then resumes from the last
        // completed conversation. MM-104 (D8): a combined-failed conversation
        // is never advanced, even if a later pass added it to processedConvs.
        const finalizeConv = async (cid, opts = {}) => {
          if (combinedBlocked.has(cid)) return;
          if (!processedConvs.has(cid)) return;
          // MM-109: the extraction driver finalizes BEFORE byConv is built,
          // so fall back to the raw turns for this conversation's pointer.
          const convTurns = byConv.get(cid) || turns.filter((t) => t.conversationId === cid);
          // MM-109 (MM-104 D8): the pointer advances only when the
          // conversation is FULLY processed. A block that is not the last
          // one over the conversation (e.g. the combined block, after which
          // agentImprovement may still run and fail) defers the advance:
          // the conversation STAYS in processedConvs for the end-of-run
          // safety-net sweep, which advances it only if no later pass failed.
          if (opts.deferPointer) {
            deferredFinals.add(cid);
            return;
          }
          processedConvs.delete(cid);
          finalizedConvIds.add(cid);
          advancedConvs.add(cid);
          await ingestAdapter.advancePointers(uid, convTurns);
          userResult.pointersAdvanced++;
          userResult.conversationsCompleted++;
          summary.conversationsProcessed++;
          summary.conversationsCompleted++;
        };

        let results = [];
        // MM-109: the extraction pass is driven PER CONVERSATION for
        // resumability: each conversation is proposed, persisted and finalized
        // (pointer advanced) before the next one starts, so a kill mid-run
        // loses only the current conversation. proposeLessons itself stays
        // byte-identical (other callers keep the batch shape); the loop calls
        // it with one conversation at a time. Its deterministic signal filter
        // still drops signal-poor conversations (no call, no batch); the
        // skip-reason re-application below is unchanged.
        // MM-109 regression fix: the gate is the EFFECTIVE extraction verdict
        // (ceiling AND user pref), exactly as the pre-MM-109 consumer gate was
        // (`userPassEnabled.extraction && !userPassEnabled.combined`). With
        // extraction disabled but personalLearning on, the ungated driver ran
        // proposeLessons anyway, persisting extraction rows and advancing a
        // pointer that must not move.
        if (userPassEnabled.extraction && !userPassEnabled.combined) {
          const convIds = [...new Set(turns.map((t) => t.conversationId))];
          for (const cid of convIds) {
            // MM-109: budget checked between conversations, never
            // mid-conversation (remaining counted by the reconciliation).
            if (budgetExceeded()) {
              summary.budgetExhausted = true;
              break;
            }
            const convTurns = turns.filter((t) => t.conversationId === cid);
            // MM-161f: the entity-reuse catalogue is built PER CONVERSATION
            // (the original's processBlock calls entityListFor inside the
            // per-block loop): a conversation processed earlier THIS run is
            // visible to the next one. Read-only, never throws ("" on
            // failure); empty catalogue => "" => byte-identical pre-MM-161f
            // construction.
            const mm161fEntityContext = await entityContextFor(uid);
            const res = await ingestAdapter.proposeLessons({
              modelLayer,
              userId: uid,
              conversations: convTurns,
              promptHash: extractionPromptHash,
              mm161fContext: mm161fEntityContext,
            });
            results.push(...res);
            // MM-149: the transport's quality gate drops clear mid-sentence
            // cuts inside normalizeItems; verdict.reasons carries them.
            // Record with the same pattern as every other gate reason.
            for (const { batch } of res) {
              for (const reason of batch.gate_reasons || []) {
                summary.reasons.push({
                  userId: uid,
                  conv: batch.source && batch.source.conversation_id,
                  reason,
                });
              }
            }
            // Persist + finalize THIS conversation now (the resumability fix).
            for (const { batch, reason } of res) {
              const batchCid = batch.source && batch.source.conversation_id;
              if (reason && (!batch.proposals || batch.proposals.length === 0)) {
                // Deterministic skip or zero-LLM: processed, no cost.
                summary.reasons.push({ userId: uid, conv: batchCid, reason });
                if (batchCid) {
                  processedConvs.add(batchCid);
                  await finalizeConv(batchCid);
                }
                continue;
              }
              let allOk = true;
              // MM-161e: EVIDENCE GATE before proposalToRow/persistRow. The
              // batch's turns are the transcript the model was shown; a
              // quoted proposal must verify against it (any-turn mode: the
              // port's extraction prompt asks for "exact words from a U or
              // A line", the original's makeQuoteCheck semantics). Drops
              // land in summary.reasons with the same pattern as the MM-149
              // gate reasons above.
              const evidence = verifyExtractionEvidence({
                proposals: batch.proposals || [],
                turns: batch.turns,
              });
              for (const { reason } of evidence.dropped) {
                summary.reasons.push({ userId: uid, conv: batchCid, reason });
              }
              for (const { proposal: pr } of evidence.kept) {
                // MM-120: the standalone extraction pass produces 'world'.
                const row = proposalToRow(pr, batch, 'world');
                if (!row) continue;
                userResult.proposals++;
                summary.proposals++;
                try {
                  await persistRow(uid, row); // MM-140 Layer 1: similarity gate
                  userResult.persisted++;
                  summary.persisted++;
                } catch (e) {
                  allOk = false;
                  userResult.failedRows++;
                  summary.failedRows++;
                  summary.errors.push({ userId: uid, conv: batchCid, error: e.message });
                }
              }
              if (batchCid && allOk) {
                processedConvs.add(batchCid);
                await finalizeConv(batchCid);
              }
              // MM-109: a failed row leaves the conversation unadvanced; the
              // next run re-reads it and covers the gap (reconciled at the end
              // of the user iteration).
            }
          }
        }

        // proposeLessons DROPS deterministically-filtered conversations from
        // its results entirely (no batch, no reason). Re-apply the same filter
        // here so the summary carries an honest skip reason for every
        // conversation that was read but not processed.
        const covered = new Set();
        for (const { batch } of results) {
          const cid = batch.source && batch.source.conversation_id;
          if (cid) covered.add(cid);
        }
        byConv = new Map();
        for (const t of turns) {
          if (!byConv.has(t.conversationId)) byConv.set(t.conversationId, []);
          byConv.get(t.conversationId).push(t);
        }
        // (With the combined path active, results is empty by design: every
        // conversation is covered by the combined block below, so the
        // skip-reason re-application does not run.)
        if (!userPassEnabled.combined) {
          for (const [cid, convTurns] of byConv) {
            if (covered.has(cid)) continue;
            const f = ingestAdapter._signalFilter(convTurns);
            if (f && f.skip) summary.reasons.push({ userId: uid, conv: cid, reason: f.reason });
          }
        }

        // ── MM-104 (D1-D8): the combined extraction+personal call ─────────
        // Runs ONLY when both passes are effective (D3). ONE call per
        // conversation carrying the HYGIENE-CLEANED shaped transcript once,
        // prebuilt messages from combined-prompt.js, memo identity per D6.
        // Sections route to the EXISTING consumers with the existing gates:
        // extraction -> proposalToRow path; personal -> the personal row
        // shape with userQuoteOk applied post-hoc (D5). Per-section reasons
        // surface in the summary (cost-meter honesty). Exactly ONE immediate
        // retry per failed call (D8); the second failure records an errors
        // entry and the pointer does NOT advance. NO fallback to separate
        // passes: when the combined verdict is disabled (unconfigured tier),
        // the conversation is processed-with-reason like every other
        // disabled verdict (D4), and the separate passes below stay off.
        if (userPassEnabled.combined) {
          const extractionText = await promptStore.getEffectiveText(uid, 'memory-extraction');
          const personalText = await promptStore.getEffectiveText(uid, 'personal-learning');
          const promptHash = combinedPromptHash(extractionText, personalText); // D6
          // MM-161f MEMO-IDENTITY DECISION: the per-conversation context
          // rides OUTSIDE the hashed material. combinedPromptHash stays the
          // two-text construction (prompt identity); the context is appended
          // to the assembled SYSTEM message (per-conversation data), and the
          // model-layer memo key still distinguishes calls because the
          // shaped INPUT (req.input) carries the context. A prompt edit
          // rotates the hash; a growing catalogue never invalidates the
          // prompt memo identity, it only changes the per-conversation key.
          // The catalogues are built ONCE per runPass user: a stable memo
          // key is the D6 contract the replay tests lock (test-mm104 "memo
          // cache serves the replay", test-ingest-loop "memoisation:
          // re-running the same transcript"). The catalogue reflects the
          // ledger at the START of the run; rows this run persists join it
          // on the NEXT run (the original's nightly cadence: the catalogue
          // is a run input, not a live view).
          const hygieneOpts = { maxTurnChars: hygiene.DEFAULT_MAX_TURN_CHARS };
          for (const [cid, rawTurns] of byConv) {
            // MM-109: the budget is checked BETWEEN conversations, never
            // mid-conversation: the current conversation always finishes.
            // Unprocessed conversations are counted as remaining by the
            // end-of-user reconciliation.
            if (budgetExceeded()) {
              summary.budgetExhausted = true;
              continue;
            }
            // MM-161f: per-conversation catalogues (same discipline as the
            // extraction block: the original rebuilds the entity list per
            // block; a conversation processed earlier THIS run is visible).
            const mm161fEntityContext = await entityContextFor(uid);
            const mm161fSubjectContext = await subjectCatalogueFor(uid);
            // MM-101 ordering guardrail: clean each turn BEFORE shaping, so
            // the combined call benefits from paste-stripping.
            const cleanedTurns = rawTurns.map((t) => ({
              ...t,
              content: hygiene.cleanTurn(t.content, hygieneOpts),
            }));
            const shaped = cleanedTurns
              .map(
                (t) =>
                  `[${t.role === 'user' ? 'User' : 'Agent'}]: ${String(t.content).replace(/\s+/g, ' ').trim()}`,
              )
              .join('\n');
            // MM-161f: the entity-reuse sections (built once per runPass
            // user above). Empty catalogue => "" => the assembly is
            // byte-identical to the pre-MM-161f construction.
            //   - the ENTITY section rides on the USER message (appended to
            //     the shaped transcript): the extraction prompt's "Reuse an
            //     existing entity from the list" reads against the data
            //     beside it;
            //   - the SUBJECT catalogue rides on the SYSTEM message
            //     (personalText extension): the personal prompt's "A section
            //     ## EXISTING SUBJECTS is appended after these instructions"
            //     is made literally true.
            // MEMO IDENTITY (D6): the memo key is (tier + shaped input +
            // promptHash). The entity section must NOT ride inside the
            // memo-keyed input: a replay of the same transcript must serve
            // the memo hit (zero calls), even though the ledger grew between
            // runs. The entity section rides as a SEPARATE field the
            // transport appends to the USER message at the WIRE level (a memo
            // HIT never reaches the transport). The subject catalogue rides on
            // the SYSTEM message (personalText extension), which the memo key
            // does not read; combinedPromptHash stays pure prompt identity.
            const messages = buildCombinedMessages({
              extractionText,
              personalText: personalText + (mm161fSubjectContext || ''),
              transcript: shaped,
            });
            const res = await callCombinedOnce(modelLayer, {
              input: shaped,
              messages,
              userId: uid,
              promptHash,
              mm161fContext: mm161fEntityContext || '',
            });
            const verdict = res && res.verdict;
            if (verdict && verdict.disabled) {
              // D4: visible degradation, no cost. A CONFIG-gap disable
              // (zero-LLM, no model id) is processed like every other
              // disabled verdict: pointer may advance, disabledCalls is the
              // signal. A CALL failure after the D8 retry is different:
              // errors entry, pointer does NOT advance (next nightly
              // re-reads at combined price).
              if (verdict.reason === 'combined-call-failed') {
                summary.errors.push({
                  userId: uid,
                  conv: cid,
                  pass: 'combined',
                  error: verdict.reason_detail || 'combined call failed after one retry',
                });
                combinedBlocked.add(cid);
              } else {
                summary.reasons.push({
                  userId: uid,
                  conv: cid,
                  pass: 'combined',
                  reason: verdict.reason || 'zero-llm-no-transport',
                });
                processedConvs.add(cid);
                // MM-109: a disabled verdict is fully processed (zero cost,
                // no gap possible): persist nothing, advance now.
                await finalizeConv(cid);
              }
              userResult.conversations++;
              continue;
            }
            if (verdict && verdict.skipped) {
              summary.reasons.push({
                userId: uid,
                conv: cid,
                pass: 'combined',
                reason: verdict.reason,
              });
              processedConvs.add(cid);
              await finalizeConv(cid);
              userResult.conversations++;
              continue;
            }
            const firstTs = (cleanedTurns[0] && cleanedTurns[0].createdAt) || new Date();
            const date = (firstTs instanceof Date ? firstTs : new Date(firstTs))
              .toISOString()
              .split('T')[0];
            const batchRef = {
              source: { conversation_id: cid, date },
              batch_id: `combined-${cid}`,
            };

            let allOk = true;
            // Extraction section -> the proposalToRow path (same consumer).
            // MM-120: the extraction section produces 'world'.
            // MM-149: the transport's quality gate drops clear mid-sentence
            // cuts inside normalizeItems; the section carries the reason,
            // recorded here with the same pattern as the personal gates.
            for (const reason of (verdict.sections.extraction &&
              verdict.sections.extraction.reasons) ||
              []) {
              summary.reasons.push({
                userId: uid,
                conv: cid,
                pass: 'combined',
                section: 'extraction',
                reason,
              });
            }
            // MM-161e: EVIDENCE GATE over the whole extraction section BEFORE
            // proposalToRow/persistRow (design §4.5). This REPLACES the MM-143
            // per-item user-turn quote gate (reconciled, not double-gated):
            // the new gate is a superset — the same normalized verbatim
            // containment (user mode here: the combined path keeps the MM-143
            // speaker-role ruling, row 27fd194c068b: a quote must be proven
            // by a USER turn, an agent turn echoing web content must not
            // launder text in), plus the log-shape, self-referential and
            // subject_free rules. The MM-143 UNQUOTED-LESSON RULING stands:
            // proposals WITHOUT a quote are kept (provenance 'inferred',
            // attested=false via proposalToRow, never attested at ingestion).
            // Drops are recorded as reasons (cost-meter honesty) with the
            // section stamp, mirroring the personal section's gate reasons.
            const evidence = verifyExtractionEvidence({
              proposals:
                (verdict.sections.extraction && verdict.sections.extraction.proposals) || [],
              turns: cleanedTurns,
              quoteMode: 'user',
            });
            for (const { reason } of evidence.dropped) {
              summary.reasons.push({
                userId: uid,
                conv: cid,
                pass: 'combined',
                section: 'extraction',
                reason,
              });
            }
            for (const { proposal: rawP } of evidence.kept) {
              // MM-146: lift the item's top-level subject into entity_hint so
              // proposalToRow applies the stable-slug rule end to end.
              const p = normalizeExtractionHint(rawP);
              const row = proposalToRow(p, batchRef, 'world');
              if (!row) continue;
              userResult.proposals++;
              summary.proposals++;
              try {
                await persistRow(uid, row); // MM-140 Layer 1: similarity gate
                userResult.persisted++;
                summary.persisted++;
              } catch (e) {
                allOk = false;
                userResult.failedRows++;
                summary.failedRows++;
                summary.errors.push({
                  userId: uid,
                  conv: cid,
                  pass: 'combined',
                  section: 'extraction',
                  error: e.message,
                });
              }
            }
            // Personal section -> the personal row shape, gates post-hoc (D5).
            const personal = personalSectionProposals(verdict.sections.personal, cleanedTurns);
            for (const reason of personal.reasons) {
              summary.reasons.push({
                userId: uid,
                conv: cid,
                pass: 'combined',
                section: 'personal',
                reason,
              });
            }
            for (const p of personal.proposals) {
              // MM-120: the personal section produces 'personal'.
              const row = proposalToRow(p, batchRef, 'personal');
              if (!row) continue;
              userResult.proposals++;
              summary.proposals++;
              try {
                await persistRow(uid, row); // MM-140 Layer 1: similarity gate
                userResult.persisted++;
                summary.persisted++;
              } catch (e) {
                allOk = false;
                userResult.failedRows++;
                summary.failedRows++;
                summary.errors.push({
                  userId: uid,
                  conv: cid,
                  pass: 'combined',
                  section: 'personal',
                  error: e.message,
                });
              }
            }
            // Section-level reasons must surface (D2/D5 honesty).
            for (const section of ['extraction', 'personal']) {
              const sec = verdict.sections[section];
              if (sec && sec.reason) {
                summary.reasons.push({
                  userId: uid,
                  conv: cid,
                  pass: 'combined',
                  section,
                  reason: sec.reason,
                });
              }
            }
            if (allOk) {
              processedConvs.add(cid);
              // MM-109: agentImprovement may still run over this conversation
              // and fail (MM-104 D8: a failed pass blocks the pointer), so
              // the advance is DEFERRED to the end-of-run sweep below.
              await finalizeConv(cid, { deferPointer: true });
            }
            // MM-109: a failed row leaves the conversation unadvanced; the
            // next run re-reads it and covers the gap. The per-user remaining
            // count is reconciled once at the end of the user iteration.
            userResult.conversations++;
          }
        }

        // MM-109: the extraction consumer block moved INTO the per-conversation
        // driver above (propose + persist + finalize per conversation), so a
        // kill mid-run loses only the current conversation. `results` stays
        // empty on this path by design; the skip-reason re-application above
        // and the BE-2 block below are unchanged.

        // ── MM-39 (BE-2): the two new passes over the SAME conversations ──
        // Same persistence path as extraction (proposalToRow + appendRow),
        // same pointer discipline: a conversation is fully processed only
        // when every enabled pass over it succeeded.
        // MM-104 (D3): agentImprovement is NOT in the combined merge, so it
        // STILL runs when the combined path is active. Only personalLearning
        // is replaced by the combined call (it would otherwise be double-
        // spent). D4: with combinedModel unconfigured there is no fallback,
        // so personalLearning is suppressed for a combined-covered conversation
        // (the combined verdict degrades visibly instead).
        if (
          userPassEnabled.agentImprovement ||
          (userPassEnabled.personalLearning && !userPassEnabled.combined)
        ) {
          for (const [cid, convTurns] of byConv) {
            // MM-104 (D8): a conversation whose combined call failed is blocked;
            // the pointer must not advance, so no pass runs over it this run.
            if (combinedBlocked.has(cid)) continue;
            // MM-109: budget checked between conversations, never
            // mid-conversation (remaining counted by the reconciliation).
            if (budgetExceeded()) {
              summary.budgetExhausted = true;
              continue;
            }
            for (const passName of ['agentImprovement', 'personalLearning']) {
              // MM-104: personalLearning is carried by the combined call when
              // combined is active; running it separately would double-spend.
              if (passName === 'personalLearning' && userPassEnabled.combined) continue;
              if (!userPassEnabled[passName]) continue; // recorded once in summary.passes above
              const pass =
                passName === 'agentImprovement' ? agentImprovementPass : personalLearningPass;
              try {
                const res = await pass.run({
                  userId: uid,
                  conversationId: cid,
                  turns: convTurns,
                  modelLayer,
                });
                for (const r of (res && res.reasons) || []) {
                  summary.reasons.push({
                    userId: uid,
                    conv: cid,
                    pass: passName,
                    phase: r.phase,
                    reason: r.reason,
                  });
                }
                let lessons = ((res && res.proposals) || []).map((p) => p.lesson);
                // Distill fold (design decision): fold only when the
                // conversation produced >= 2 agent-improvement lessons.
                if (passName === 'agentImprovement' && lessons.length >= 2 && distillRunner) {
                  // MM-89: the distill fold is keyed on the agent-improvement
                  // prompt identity (same slot the moment tier memoises on):
                  // the fold verdict rotates when that prompt is revised.
                  let ph;
                  try {
                    ph = await promptStore.promptHash(uid, 'agent-improvement');
                  } catch (_) {
                    ph = undefined;
                  } // no identity: the pre-MM-89 key construction
                  const folded = await distillRunner({
                    userId: uid,
                    lessons,
                    modelLayer,
                    promptHash: ph,
                  });
                  if (folded && Array.isArray(folded.lessons)) {
                    summary.reasons.push({
                      userId: uid,
                      conv: cid,
                      pass: passName,
                      phase: 'distill',
                      reason: folded.reason || 'distill-done',
                    });
                    lessons = folded.lessons;
                  }
                }
                const kept = new Set(lessons);
                let allOk = true;
                const firstTs = (convTurns[0] && convTurns[0].createdAt) || new Date();
                const date = (firstTs instanceof Date ? firstTs : new Date(firstTs))
                  .toISOString()
                  .split('T')[0];
                // MM-120: the pass name IS the domain. agentImprovement
                // produces 'reflection' (the system reflecting on how it
                // works); personalLearning produces 'personal'.
                const passDomain = passName === 'agentImprovement' ? 'reflection' : 'personal';
                for (const p of (res && res.proposals) || []) {
                  if (!kept.has(p.lesson)) continue; // folded away: not persisted
                  const row = proposalToRow(
                    p,
                    {
                      source: { conversation_id: cid, date },
                      batch_id: `${passName}-${cid}`,
                    },
                    passDomain,
                  );
                  if (!row) continue;
                  userResult.proposals++;
                  summary.proposals++;
                  try {
                    await persistRow(uid, row); // MM-140 Layer 1: similarity gate
                    userResult.persisted++;
                    summary.persisted++;
                  } catch (e) {
                    allOk = false;
                    userResult.failedRows++;
                    summary.failedRows++;
                    summary.errors.push({
                      userId: uid,
                      conv: cid,
                      pass: passName,
                      error: e.message,
                    });
                  }
                }
                if (allOk) {
                  processedConvs.add(cid);
                  // MM-109: every enabled pass over this conversation has
                  // succeeded and its rows are persisted: advance NOW.
                  await finalizeConv(cid);
                } else {
                  processedConvs.delete(cid);
                  // MM-109: a failed pass blocks the conversation for the
                  // rest of the run (MM-104 D8 semantics under per-conversation
                  // finalization).
                  passFailedConvs.add(cid);
                }
              } catch (e) {
                processedConvs.delete(cid);
                passFailedConvs.add(cid);
                summary.errors.push({ userId: uid, conv: cid, pass: passName, error: e.message });
              }
            }
          }
        }

        // MM-109: pointers advance PER CONVERSATION inside the pass blocks
        // (finalizeConv), so a kill mid-run resumes from the last completed
        // conversation. The end-of-run sweep below is the SAFETY NET for any
        // conversation that reached processedConvs without being finalized
        // (e.g. a BE-2 pass that succeeded over a conversation an earlier
        // block had already marked processed). MM-104 (D8): a combined-failed
        // conversation is never advanced, even if a later pass added it to
        // processedConvs.
        for (const cid of combinedBlocked) processedConvs.delete(cid);
        for (const cid of passFailedConvs) processedConvs.delete(cid);
        // MM-109: pointersAdvanced counts pointers of FULLY-processed
        // conversations. A conversation finalized per-conversation (counter
        // already bumped) whose LATER pass failed is not fully processed:
        // revoke its count so the summary matches MM-104 D8 (test-ingest-
        // passes "pointers: advance only for fully-processed conversations").
        // The rows already persisted stay; appendRow dedup makes the replay
        // on the next run safe.
        for (const cid of advancedConvs) {
          if (passFailedConvs.has(cid) || combinedBlocked.has(cid)) {
            advancedConvs.delete(cid);
            finalizedConvIds.delete(cid);
            userResult.pointersAdvanced--;
          }
        }
        if (processedConvs.size) {
          const processedTurns = turns.filter((t) => processedConvs.has(t.conversationId));
          await ingestAdapter.advancePointers(uid, processedTurns);
          userResult.pointersAdvanced += processedConvs.size;
          summary.conversationsProcessed += processedConvs.size;
          summary.conversationsCompleted += processedConvs.size;
          // MM-109: deferred finalizations (combined block) that survived
          // every later pass count as completed here, exactly once.
          for (const cid of deferredFinals) {
            if (processedConvs.has(cid)) {
              deferredFinals.delete(cid);
              finalizedConvIds.add(cid);
              userResult.conversationsCompleted++;
              summary.conversationsCompleted++;
            }
          }
        }
      } catch (e) {
        summary.errors.push({ userId: uid, error: e.message });
      }
      // MM-109: conversations that were read but never finalized (a throw
      // inside proposeLessons, a budget cut, a failed pass) are counted as
      // remaining, so the summary is honest about what the next run still
      // has to do.
      for (const cid of readConvIds) {
        if (!finalizedConvIds.has(cid)) userResult.conversationsRemaining++;
      }
      summary.conversationsRemaining += userResult.conversationsRemaining;
      summary.users.push(userResult);
    }

    // MM-65 (BE-12): the nightly link-growth pass (all requested users).
    // Append-only ledger writes through store.appendRow; idempotent replays.
    // Default off: disabled runs record the reason and touch nothing.
    if (users.length && linkGrowthEnabled()) {
      summary.linkGrowth = [];
      for (const uid of [...new Set(users)]) {
        try {
          const g = await ensureLinkGrowth();
          // MM-70: the per-user pass pref (linkJudge) overrides the yaml
          // judgeEnabled ceiling for this run. No passPrefs (the default):
          // the ceiling stands, behaviour unchanged.
          let judgeEnabledForUser;
          const lgPrefs = prefsResolverFor(uid);
          if (lgPrefs) {
            try {
              const r0 = await lgPrefs.getEffective(uid);
              const eff0 = r0 && (r0.user || r0);
              if (eff0 && typeof eff0 === 'object' && typeof eff0.linkJudge === 'boolean') {
                judgeEnabledForUser = eff0.linkJudge;
              }
            } catch (e) {
              summary.errors.push({
                userId: uid,
                error: `link-judge pass-pref lookup failed: ${e.message}`,
              });
            }
          }
          const r = await g.runPass({ userId: uid, judgeEnabled: judgeEnabledForUser });
          summary.linkGrowth.push({
            userId: uid,
            cooccur: r.cooccur,
            link: r.link,
            // MM-110: the slugs this pass appended rows for (surgical
            // republish input below).
            slugs: r.slugs || [],
            errors: r.errors,
          });
        } catch (e) {
          summary.linkGrowth.push({ userId: uid, error: e.message });
        }
      }
    } else if (users.length) {
      summary.linkGrowth = {
        enabled: false,
        reason: 'pass-disabled (default off; enable via memory.mm.ingest.passes.linkGrowth)',
      };
    }

    // MM-175 ARBITRATION RULING (owner, 2026-12-26, M-R3 expanded): entityMerge
    // (evidence: identity+lesson cosine) now runs BEFORE aliasMerge (heuristic:
    // subject equality), so strong evidence stamps every pair both mechanisms
    // could propose (shared content-derived alias ids dedupe at appendRow; the
    // heuristic's negative memory then refuses re-proposal). Operator path with
    // capture-and-attribution: product-b/merge-arbitration.js via
    // scripts/mm175-s4-merge.js. Both toggles remain DEFAULT OFF.
    // MM-161d: the nightly entity-merge sub-pass (all requested users).
    // Appends kind:"alias" rows through store.appendRow; idempotent replays
    // (deterministic row ids + decided-pair negative memory). Default off:
    // disabled runs record the reason and touch nothing.
    if (users.length && entityMergeEnabled()) {
      summary.entityMerge = [];
      for (const uid of [...new Set(users)]) {
        try {
          const em = await ensureEntityMerge();
          const r = await em.runPass({ userId: uid });
          summary.entityMerge.push({
            userId: uid,
            mode: r.mode,
            merged: r.merged,
            skipped: r.skipped,
            // MM-110 discipline: the slugs this pass touched (survivor +
            // absorbed of every merge), so the surgical republish below
            // re-projects exactly the pages the pass changed.
            slugs: (r.merged || []).flatMap((m) => [m.survivor, m.absorbed]),
            errors: r.errors,
          });
        } catch (e) {
          summary.entityMerge.push({ userId: uid, error: e.message });
        }
      }
    } else if (users.length) {
      summary.entityMerge = {
        enabled: false,
        reason: 'pass-disabled (default off; enable via memory.mm.ingest.passes.entityMerge)',
      };
    }

    // MM-67 (BE-13): the nightly alias-merge sub-pass (all requested users).
    // Runs SECOND per the MM-175 arbitration ruling (consumes entityMerge verdicts
    // through its own decided-pair filter). Append-only; idempotent; default off.
    if (users.length && aliasMergeEnabled()) {
      summary.aliasMerge = [];
      for (const uid of [...new Set(users)]) {
        try {
          const am = await ensureAliasMerge();
          const r = await am.runPass({ userId: uid });
          summary.aliasMerge.push({
            userId: uid,
            proposed: r.proposed,
            merged: r.merged,
            skipped: r.skipped,
            // MM-110: the slugs this pass appended alias rows for.
            slugs: r.slugs || [],
            errors: r.errors,
          });
        } catch (e) {
          summary.aliasMerge.push({ userId: uid, error: e.message });
        }
      }
    } else if (users.length) {
      summary.aliasMerge = {
        enabled: false,
        reason: 'pass-disabled (default off; enable via memory.mm.ingest.passes.aliasMerge)',
      };
    }

    // MM-110: surgical see_also republish of the pages the growth passes
    // TOUCHED. linkGrowth (MM-65) and aliasMerge (MM-67) append ledger rows
    // but historically left page see_also stale until the next rebuild or a
    // resolve-driven republish. This block re-projects ONLY the touched
    // pages, right here in the nightly, using the SAME core projection
    // (buildSeeAlso + mergeSeeAlso via product-b/republish.js) as the
    // rebuild's step-5 loop and republishPage — so the projection is
    // byte-identical to the rebuild path for the same ledger state, and a
    // republish over unchanged state is a byte-identical no-op (no stamps:
    // the write is exactly {...page, see_also: links}, mirroring rebuild
    // step 5). Only EXISTING pages are touched; a touched slug without a
    // page is never created. Best-effort: a failing page is recorded in
    // summary.republished.failed and never fails the run.
    if (users.length && (linkGrowthEnabled() || aliasMergeEnabled() || entityMergeEnabled())) {
      // MM-138: the block moved VERBATIM into republishTouchedSlugs (one
      // implementation shared with runLinkPassOnly); the call site keeps
      // the same gate and the same summary shape.
      await republishTouchedSlugs(summary, users);
    }

    // MM-147 hardening: the END-OF-RUN vector sweep. The run's unique
    // persisted slugs (recorded by publishOnIngest) are embedded ONCE each,
    // AFTER every conversation is finalized, so the sweep never touches the
    // MM-109 pointer/finalize semantics (the handover's trap: batching the
    // PROJECTION per conversation would; batching only the VECTOR does not
    // — the projection is already stored per-row, keyword-only). Best-effort:
    // the sweep runs through the production embedder (createEmbeddingStore);
    // a per-page failure is recorded in summary.embedSweep.failed and never
    // fails the run (the page keeps its old vector or none — keyword-only is
    // the honest degraded state). Idempotent: the (userId, slug) unique key
    // means a replay replaces, never duplicates. When embeddings are disabled
    // or construction fails, the sweep is skipped with a reason (the nightly
    // `mm-admin embed` / MM-110 surgical republish remain the backfill).
    summary.embedSweep = { ok: 0, failed: [], skipped: undefined };
    if (runEmbedSlugs.size) {
      try {
        const { createEmbeddingStore, resolveEmbeddingsConfig } = require('./embeddings.js');
        const embCfg = resolveEmbeddingsConfig(config);
        if (!embCfg) {
          summary.embedSweep.skipped = 'embeddings-disabled (nightly mm-admin embed backfills)';
        } else {
          const sweepEmbedder = createEmbeddingStore(
            Object.assign({ db: store.db(), enabled: true }, embCfg),
          );
          // Deterministic order: group by uid, slugs sorted.
          const byUser = new Map();
          for (const key of runEmbedSlugs) {
            const sep = key.indexOf('\u0000');
            const uid = key.slice(0, sep);
            const slug = key.slice(sep + 1);
            if (!byUser.has(uid)) byUser.set(uid, []);
            byUser.get(uid).push(slug);
          }
          for (const [uid, slugs] of byUser) {
            for (const slug of slugs.sort()) {
              try {
                const page = await store.getPage(uid, { slug });
                if (!page) continue; // nothing to embed (publish failed earlier)
                await sweepEmbedder.upsertPage(uid, page);
                summary.embedSweep.ok++;
              } catch (e) {
                summary.embedSweep.failed.push({ userId: uid, slug, error: e.message });
              }
            }
          }
        }
      } catch (e) {
        summary.embedSweep.failed.push({ error: e.message });
      }
      runEmbedSlugs.clear();
    } else {
      summary.embedSweep.skipped = 'no-persisted-slugs';
    }

    // MM-131 follow-up (Erik ruling 2026-12-18): the skill-promotion pass
    // runs at the END of the nightly session — after the growth passes and
    // the surgical republish, before the meter snapshot. Per-user (the pass
    // is strictly per-user), drafts to the yaml outDir, checkpoints in
    // mm_skill_promotion_state. A failure never fails the run: recorded in
    // summary.skillPromotion and swallowed (Erik ruling).
    if (users.length && skillPromotionEnabled()) {
      summary.skillPromotion = [];
      for (const uid of [...new Set(users)]) {
        try {
          const sp = await ensureSkillPromotion();
          const spCfg =
            mmCfg.skillPromotion && typeof mmCfg.skillPromotion === 'object'
              ? mmCfg.skillPromotion
              : {};
          const r = await sp.runPass({
            userId: uid,
            ...(typeof spCfg.outDir === 'string' && spCfg.outDir ? { outDir: spCfg.outDir } : {}),
          });
          // The full draft text rides in r.candidates[].text (the mm-admin
          // retrieval path); the nightly summary carries the counts plus the
          // draft paths, so a nightly log stays readable.
          summary.skillPromotion.push({
            userId: uid,
            drafted: r.drafted,
            declined: r.declined,
            invalid: r.invalid,
            errors: r.errors,
            outDir: r.outDir,
            degraded: r.degraded || null,
            drafts: (r.candidates || [])
              .filter((c) => c.outcome === 'drafted')
              .map((c) => ({ slug: c.slug, draftPath: c.draftPath })),
          });
        } catch (e) {
          summary.skillPromotion.push({ userId: uid, error: e.message });
        }
      }
    } else if (users.length) {
      summary.skillPromotion = {
        enabled: false,
        reason: 'pass-disabled (default off; enable via memory.mm.skillPromotion.enabled)',
      };
    }

    // MM-179 (Erik ruling on card, 2026-12-27): "This must be part of every
    // ingestion, rebuild or nightly run." The retrospective auto-confirm
    // sweep (two-conversation corroboration + charter alignment -> lifecycle
    // confirmed, attested NEVER touched; owner ruling 2026-12-27 verbatim in
    // product-b/autoconfirm.js). Runs at the END of the session like the
    // other auxiliary passes, per-user. DEFAULT ON (the ruling says every
    // run): opt-out via memory.mm.ingest.passes.autoConfirm=false or the
    // test `passes` override. Idempotent by construction (a promoted row is
    // outside the candidate pool; deterministic audit ids dedup replays).
    // A failure never fails the run: recorded in summary.autoConfirm.
    const autoConfirmEnabled = () => toggle('autoConfirm');
    if (users.length && autoConfirmEnabled()) {
      summary.autoConfirm = [];
      for (const uid of [...new Set(users)]) {
        try {
          const { runAutoConfirmSweep } = require('./autoconfirm.js');
          const r = await runAutoConfirmSweep(store, uid, { embedder: ensureMmEmbedder() });
          summary.autoConfirm.push(r);
          // Republished pages carry fresh `updated` stamps; keep the run's
          // vector-sweep set blind to them (vectors already written inside
          // the sweep when an embedder was available).
        } catch (e) {
          summary.autoConfirm.push({ userId: uid, error: e.message });
        }
      }
    } else if (users.length) {
      summary.autoConfirm = {
        enabled: false,
        reason: 'pass-disabled (default on; disable via memory.mm.ingest.passes.autoConfirm)',
      };
    }

    if (modelLayer && modelLayer.meter) summary.meter = modelLayer.meter.snapshot();

    // MM-92: persist THIS RUN's meter as a timestamped snapshot (the same
    // per-run numbers summary.meter reports; MM-89 reset semantics make them
    // this-run-only). Append-only, one write per run, never hot-path. A
    // snapshot write failure is recorded in the summary and swallowed: cost
    // visibility is observability and must never fail the run.
    if (summary.meter) {
      const { appendCostEvent } = require('./cost-events.js');
      const snap = await appendCostEvent(store, {
        runKind: 'nightly',
        userId: users.length === 1 ? users[0] : null, // multi-user run: null
        meter: summary.meter,
      });
      if (!snap.ok) {
        summary.costSnapshotError = snap.error;
      } else {
        summary.costSnapshot = { ts: snap.ts.toISOString() };
      }
    }
    return summary;
  }

  /**
   * MM-138: runLinkPassOnly({ userId?, userIds?, force?, budgetMs?, dryRun? })
   *   -> { linkGrowth: [...], republished: { ok, failed }, errors: [...] }
   *
   * ONE link pass over the whole graph through the EXISTING link-growth
   * mechanism (ensureLinkGrowth -> runPass: candidate generation + judge +
   * verdict memory; no new algorithm) plus the MM-110 surgical republish of
   * the touched slugs. Conversation ingest is NOT touched: no readConversations,
   * no proposeLessons, no pointer advance. Whole-graph nightly is the
   * default (old-system faithful, work-graph.js:2016); force re-litigates
   * decided pairs and bypasses the wall-clock budget (manual-only, the
   * mm-admin.js link-run --force surface). A cut run resumes at the next
   * undecided pair: every verdict persists immediately (verdict memory),
   * so no cursor is needed (design doc §4).
   *
   * Enablement: the linkGrowth pass toggle (memory.mm.ingest.passes.linkGrowth)
   * governs the pass as everywhere; a disabled toggle records the same
   * reason object runPass records. The per-user linkJudge pref applies
   * exactly as in runPass (MM-70).
   */
  async function runLinkPassOnly(opts = {}) {
    let users = [];
    if (Array.isArray(opts.userIds) && opts.userIds.length) {
      users = opts.userIds.slice();
    } else if (typeof opts.userId === 'string' && opts.userId) {
      users = [opts.userId];
    } else if (ingestAdapter && typeof ingestAdapter.listUserIds === 'function') {
      users = await ingestAdapter.listUserIds();
    }

    const summary = {
      linkGrowth: [],
      republished: { ok: 0, failed: [] },
      errors: [],
      // MM-138: honest cut accounting at the loop level too (the pass-level
      // fields live on each linkGrowth entry's link summary).
      budgetExhausted: false,
      dryRun: opts.dryRun === true,
    };
    const runStart = Date.now();

    if (!users.length) {
      summary.reason = 'no-users (nothing to relink)';
      return summary;
    }
    if (!linkGrowthEnabled()) {
      summary.linkGrowth = {
        enabled: false,
        reason: 'pass-disabled (enable via memory.mm.ingest.passes.linkGrowth)',
      };
      return summary;
    }

    for (const uid of [...new Set(users)]) {
      try {
        const g = await ensureLinkGrowth();
        // MM-70: the per-user pass pref (linkJudge) overrides the yaml
        // judgeEnabled ceiling for this run, same resolution as runPass.
        let judgeEnabledForUser;
        const lgPrefs = prefsResolverFor(uid);
        if (lgPrefs) {
          try {
            const r0 = await lgPrefs.getEffective(uid);
            const eff0 = r0 && (r0.user || r0);
            if (eff0 && typeof eff0 === 'object' && typeof eff0.linkJudge === 'boolean') {
              judgeEnabledForUser = eff0.linkJudge;
            }
          } catch (e) {
            summary.errors.push({
              userId: uid,
              error: `link-judge pass-pref lookup failed: ${e.message}`,
            });
          }
        }
        const r = await g.runPass({
          userId: uid,
          judgeEnabled: judgeEnabledForUser,
          ...(opts.force === true ? { force: true } : {}),
          ...(Number.isFinite(opts.budgetMs) && opts.budgetMs > 0
            ? { budgetMs: opts.budgetMs }
            : {}),
          ...(opts.dryRun === true ? { dryRun: true } : {}),
        });
        summary.linkGrowth.push({
          userId: uid,
          cooccur: r.cooccur,
          link: r.link,
          slugs: r.slugs || [],
          errors: r.errors,
        });
        if (r.link && r.link.budgetExhausted) summary.budgetExhausted = true;
      } catch (e) {
        summary.linkGrowth.push({ userId: uid, error: e.message });
      }
    }

    // MM-110 surgical republish of the touched slugs (the SAME projection
    // the nightly republish block uses; a dry run writes nothing).
    if (!summary.dryRun && Array.isArray(summary.linkGrowth)) {
      await republishTouchedSlugs(summary, users);
    } else {
      summary.republished = { ok: 0, failed: [], skipped: summary.dryRun ? 'dry-run' : undefined };
    }
    summary.wallClockMs = Date.now() - runStart;
    return summary;
  }

  return { runPass, runLinkPassOnly, proposalToRow };
}

module.exports = {
  createIngestionLoop,
  proposalToRow,
  normalizeExtractionHint,
  rowId,
  slugify,
  slugify60, // MM-161c: the original's 60-char slugify (contract limit)
  // MM-141: the shared subject key (core/subject-key.js), re-exported so
  // existing callers/tests keep one import path.
  mm140SubjectKey,
  _personalSectionProposals: personalSectionProposals,
  _combinedCallFailed: combinedCallFailed,
};
