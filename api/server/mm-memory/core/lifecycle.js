'use strict';
// lifecycle.js — MM core card C4: the ledger lifecycle module.
//
// The five lifecycle actions (contract v1 §5.5 LifecycleAction) as PURE
// functions over contract-shaped data: rows in, rows/edges/page-patches out.
// No I/O, no storage, no product imports, no model calls (epic §2): persistence
// is the product's job, which is what makes this module work on both the
// markdown store and the document-database store.
//
// Spec sources (normative): docs/design/mm-epic-core.md §1 (ledger semantics,
// lifecycle rules, attestation discipline) and contract v1 mm-contract-v1.md
// §4.2 (id tuples), §4.3 (bi-temporal fields), §5.1 (LedgerRow), §5.5
// (LifecycleAction semantics).
//
// Conventions follow core/wiki-format.js: stdlib-only requires, config via env
// JSON (MEMORY_LIFECYCLE_CONFIG), degrade-not-throw on bad config.
//
// Zero-LLM mode: this module never calls a model. Attestation verification is
// an INPUT (state.verification, shaped like the contract's IngestionBatch
// verification object); the module applies the verdict, it does not produce one.

const crypto = require('crypto');

// ── Config (env JSON, neutral defaults, degrade-not-throw) ──────────────────
const DEFAULT_CONFIG = Object.freeze({
  idLength: 12, // hex chars of derived ids (contract allows 6-32)
  moveMarker: 'moved to:', // relocation marker on tombstone reasons (narrow match)
  forgetMarker: 'forgotten:', // MM-119: audit marker on a forgotten row's reason
});

function loadConfig() {
  const raw = process.env.MEMORY_LIFECYCLE_CONFIG;
  if (!raw) return { ...DEFAULT_CONFIG };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') throw new Error('not an object');
    return { ...DEFAULT_CONFIG, ...parsed };
  } catch (_) {
    return { ...DEFAULT_CONFIG }; // malformed config degrades, never throws
  }
}

// ── Id derivation (contract §4.2: input tuples; algorithm is an impl detail) ─
function digest(parts, cfg) {
  return crypto.createHash('md5').update(parts.join('|')).digest('hex').slice(0, cfg.idLength);
}
const lessonId = (conv, lesson, cfg) => digest(['lesson', conv, lesson], cfg);
const scopeId = (scope, statement, cfg) =>
  digest(['scope', scope, String(statement).toLowerCase()], cfg);
const supersedeEdgeId = (loserSlug, winnerStatement, cfg) =>
  digest(['supersede', loserSlug, String(winnerStatement).toLowerCase()], cfg);
const factRejectId = (factId, date, cfg) => digest(['fact_reject', factId, date], cfg);
// statusDecisionId was removed (defined/exported but never called; doReject
// emits fact_reject only). If a status-decision audit row is ever wanted, add
// it to doReject deliberately.
// Salted id for rows that must not collide with the row they replace or move
// (correct/refile): scoped to target+date so the same operation twice stays
// one row (idempotent replay) while a different target yields a new id.
const saltedId = (baseId, salt, target, date, cfg) =>
  digest([baseId, 'salt', String(target).toLowerCase(), date], cfg);

// ── Timestamps (contract §4.3) ───────────────────────────────────────────────
function nowRfc3339() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}
function dateOr(action, fallback) {
  return (action && action.date) || fallback;
}

// ── Attestation discipline (epic §1; contract §4.4, §5.6) ───────────────────
/**
 * attestationCheck(action, verification) -> { ok, reason }
 * "Attested" provenance requires the user's verbatim words AND a verified
 * match against the source. Unproven sources are material to summarise, never
 * truth: an attested claim with an unverified (or absent) quote does NOT
 * attest. "user" and "inferred" provenance carry no quote obligation.
 * verification is IngestionBatch-shaped: { quote_verified, verifier }.
 */
function attestationCheck(action, verification) {
  const att = (action && action.attestation) || {};
  if (att.type !== 'attested')
    return { ok: true, reason: `provenance "${att.type || 'none'}" carries no quote obligation` };
  // MM-117: the review UI's owner attestation. The authenticated user IS the
  // source; their click on Confirm is the attestation, so no transcript quote
  // is required and the verifier is the owner, not a verbatim match. This is
  // a THIRD legitimate attested path alongside the two below; it exists only
  // for the ui channel (the route sets verifier 'owner-attested (review UI)'
  // and the tools layer never lets an agent reach it).
  const v0 = verification || {};
  if (v0.verifier === 'owner-attested (review UI)' && v0.quote_verified === true) {
    return { ok: true, reason: 'owner attestation (review UI, authenticated user)' };
  }
  if (!action.quote) return { ok: false, reason: 'attested provenance requires a verbatim quote' };
  const v = verification || {};
  if (v.quote_verified === true && v.verifier === 'verbatim-match')
    return { ok: true, reason: 'quote verified against the source' };
  return {
    ok: false,
    reason: 'quote not verified against the source (unproven source is never truth)',
  };
}

// ── Two-source promotion rule (epic §1; contract §5.5 confirm) ──────────────
/**
 * twoSourcePromotion({ attested, quoteVerified, seenIn }) -> { promote, reason }
 * assumption -> confirmed when:
 *   - >= 2 DISTINCT conversations have seen the statement (two-source rule), OR
 *   - the statement is attested (the user's own words, quote verified).
 * Recurrence in a second independent conversation promotes without attestation.
 * seenIn is a list of conversation ids (may contain repeats; distinctness is
 * what counts).
 */
function twoSourcePromotion({ attested = false, quoteVerified = false, seenIn = [] } = {}) {
  const distinct = [...new Set((seenIn || []).filter(Boolean))];
  if (attested && quoteVerified)
    return { promote: true, reason: "attested (user's own words, verified)" };
  if (distinct.length >= 2) return { promote: true, reason: 'two-source' };
  return {
    promote: false,
    reason: distinct.length === 1 ? 'single source, no attestation' : 'no source',
  };
}

// ── Tombstone doctrine (epic §1; contract §5.1 invariants) ──────────────────
function isTombstone(row) {
  return !!row && row.lifecycle === 'tombstone';
}
function _isRelocationTombstone(row) {
  return isTombstone(row) && String(row.reason || '').startsWith(loadConfig().moveMarker);
}

/** Token-set similarity for re-offer matching (language-neutral: word tokens). */
function tokenSet(text) {
  return new Set(
    String(text || '')
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((t) => t.length > 2),
  );
}
function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}
const SIM_PROMOTE = 0.6; // narrow on purpose: the gate only ever narrows

/**
 * tombstoneNeverResurrects(tombstones, statement, opts) -> { blocked, reason, corroborates }
 * The durable-rejection gate: an unattested re-statement of a REFUTED claim is
 * blocked (the algorithmic door; the user's own attested words may still
 * override — that is a correct/confirm action, not a re-offer). Narrowed ONLY
 * by an explicit relocation marker ("moved to: ..."): a move is not a refutation
 * and keeps no eternal veto. A tombstone never corroborates another fact.
 * opts.corroboration: ask whether the statement counts as corroborated by a
 * tombstone (always false for tombstones).
 */
function tombstoneNeverResurrects(tombstones, statement, opts = {}) {
  const t = tokenSet(statement);
  const cfg = loadConfig();
  for (const row of tombstones || []) {
    if (!isTombstone(row)) continue;
    if (jaccard(tokenSet(row.lesson), t) < SIM_PROMOTE) continue;
    if (opts.corroboration)
      return { blocked: false, corroborates: false, reason: 'tombstones are never evidence' };
    if (String(row.reason || '').startsWith(cfg.moveMarker)) {
      return { blocked: false, corroborates: false, reason: 'relocation, not refutation' };
    }
    return {
      blocked: true,
      corroborates: false,
      reason: `refuted (${row.id}); re-offers never resurrect`,
    };
  }
  return { blocked: false, corroborates: !!opts.corroboration, reason: 'no matching tombstone' };
}

/**
 * supersedeKeepsBoth(loserPatch, winnerPatch) -> boolean
 * A supersede is complete only when BOTH pages survive: the loser keeps every
 * fact and gains lifecycle "superseded" + a superseded_by edge; the winner
 * carries the supersedes edge.
 */
function supersedeKeepsBoth(loserPatch, winnerPatch) {
  if (!loserPatch || !winnerPatch) return false;
  const loserOk =
    loserPatch.lifecycle === 'superseded' &&
    Array.isArray(loserPatch.facts) &&
    loserPatch.facts.length > 0 &&
    (loserPatch.see_also || []).some(
      (l) => l.type === 'superseded_by' && l.to === winnerPatch.slug,
    );
  const winnerOk = (winnerPatch.see_also || []).some(
    (l) => l.type === 'supersedes' && l.to === loserPatch.slug,
  );
  return loserOk && winnerOk;
}

// ── Row helpers ─────────────────────────────────────────────────────────────
function findTargetRow(rows, id) {
  const row = (rows || []).find((r) => r.id === id);
  if (!row) throw new Error(`lifecycle: no ledger row with id "${id}"`);
  return row;
}
function clone(row) {
  return JSON.parse(JSON.stringify(row));
}

function provenanceFrom(action, attested, _cfg) {
  const att = action.attestation || {};
  if (attested) return { type: 'attested', ...(att.name ? { name: att.name } : {}) };
  if (att.type === 'user') return { type: 'user', ...(att.name ? { name: att.name } : {}) };
  return { type: 'inferred', ...(att.name ? { name: att.name } : {}) };
}

// ── The five actions ────────────────────────────────────────────────────────
// Each returns { rows, edges?, pagePatch? } — rows are the FULL new ledger
// state (input rows with the action applied, plus any appended bookkeeping /
// relocation rows). Products persist the diff; the module never writes.

function doConfirm(action, state, _cfg) {
  const rows = (state.rows || []).map(clone);
  const row = findTargetRow(rows, action.id);
  if (isTombstone(row))
    throw new Error(
      `lifecycle: confirm on tombstoned row ${action.id} refused (tombstones never resurrect)`,
    );
  const seenIn = (state.seenIn && state.seenIn[action.id]) || [row.conv];
  const att = attestationCheck(action, state.verification);
  const promo = twoSourcePromotion({
    attested: att.ok && (action.attestation || {}).type === 'attested',
    quoteVerified: !!(state.verification && state.verification.quote_verified),
    seenIn,
  });
  if (!promo.promote) return { rows, decision: { promoted: false, reason: promo.reason } };
  row.lifecycle = 'confirmed';
  if (att.ok && (action.attestation || {}).type === 'attested') {
    row.attested = true;
    if (action.quote) row.quote = action.quote;
    if ((action.attestation || {}).name) row.attested_from = action.attestation.name;
  }
  return { rows, decision: { promoted: true, reason: promo.reason } };
}

function doReject(action, state, cfg) {
  const rows = (state.rows || []).map(clone);
  const row = findTargetRow(rows, action.id);
  const date = dateOr(action, new Date().toISOString().slice(0, 10));
  row.lifecycle = 'tombstone';
  row.invalid_at = nowRfc3339();
  if (action.reason) row.reason = action.reason;
  // Audit rows (contract §5.1): fact_reject + status-decision. A relocation is
  // not a refutation and emits no fact_reject.
  const appended = [
    {
      id: factRejectId(row.id, date, cfg),
      kind: 'fact_reject',
      fact_id: row.id,
      slug: (row.entity && row.entity.slug) || '',
      date,
      ...(action.reason ? { reason: action.reason } : {}),
    },
  ];
  return {
    rows: rows.concat(appended),
    edges: appended,
    decision: { tombstoned: row.id },
  };
}

function doCorrect(action, state, cfg) {
  if (!action.new_text)
    throw new Error("lifecycle: correct requires new_text (the user's own wording)");
  const rows = (state.rows || []).map(clone);
  const row = findTargetRow(rows, action.id);
  const date = dateOr(action, new Date().toISOString().slice(0, 10));
  row.lifecycle = 'tombstone';
  row.invalid_at = nowRfc3339();
  row.reason = row.reason || 'corrected';
  const att = attestationCheck(action, state.verification);
  const attested = att.ok && (action.attestation || {}).type === 'attested';
  const fresh = clone(row);
  delete fresh.invalid_at;
  delete fresh.reason;
  fresh.id = saltedId(row.id, 'corrected', action.new_text, date, cfg);
  fresh.lesson = action.new_text;
  fresh.conv = action.conv || row.conv;
  fresh.date = date;
  fresh.lifecycle = attested ? 'confirmed' : 'assumption';
  fresh.valid_from = nowRfc3339();
  fresh.provenance = provenanceFrom(action, attested, cfg);
  if (attested) {
    fresh.attested = true;
    if (action.quote) fresh.quote = action.quote;
    if ((action.attestation || {}).name) fresh.attested_from = action.attestation.name;
  } else {
    delete fresh.attested;
    delete fresh.attested_from;
    if (action.quote) fresh.quote = action.quote;
  }
  return {
    rows: rows.concat([fresh]),
    decision: { corrected: row.id, newRow: fresh.id, attested },
  };
}

function doRefile(action, state, cfg) {
  if (!action.title) throw new Error('lifecycle: refile requires title (the target subject)');
  const rows = (state.rows || []).map(clone);
  const row = findTargetRow(rows, action.id);
  const date = dateOr(action, new Date().toISOString().slice(0, 10));
  const target = action.title;
  row.lifecycle = 'tombstone';
  row.invalid_at = nowRfc3339();
  row.reason = `${cfg.moveMarker} ${target}`; // relocation marker: no eternal veto
  const moved = clone(row);
  delete moved.invalid_at;
  delete moved.reason;
  moved.lifecycle = row.attested ? 'confirmed' : 'assumption'; // a move revives the fact, it does not kill it
  moved.id = saltedId(row.id, 'refiled', target, date, cfg);
  moved.entity = Object.assign({}, moved.entity, { subject: target });
  moved.date = date;
  moved.valid_from = nowRfc3339();
  return { rows: rows.concat([moved]), decision: { refiled: row.id, to: target } };
}

// ── MM-119: forget and resurrect ────────────────────────────────────────────
//
// FORGET: a fact can be factually correct but unwanted or irrelevant. Reject
// is too strong (it stamps an eternal veto). Forget is a delete operation:
// the row is stamped lifecycle 'forgotten' and excluded from every live view
// (search, review, projections). NO veto: a similar finding in a future
// conversation may be suggested again — that is the point. The ledger is
// append-only for AUDIT, so the row is never physically deleted; the
// 'forgotten' stamp + a fact_forget audit row are the deletion record.
// Erik's ruling 2026-12-17: "Basically this is a delete operation. Reject is
// too strong. ... Since they are deleted a similar find in a future
// conversation might be suggested again."
function doForget(action, state, cfg) {
  const rows = (state.rows || []).map(clone);
  const row = findTargetRow(rows, action.id);
  const date = dateOr(action, new Date().toISOString().slice(0, 10));
  // MM-119 CHANGE (Erik's ruling 2026-12-17: "I think I want delete"): forget
  // is PHYSICAL DELETION, not a stamp. The row leaves the ledger entirely:
  // the lesson text, the verbatim quote and the context are GONE. The stamp
  // version retained the content forever (backups, dumps, any view leak) —
  // wrong shape for the actual use case (a personnummer or address typed into
  // a chat without thinking). Erasure is not satisfiable by hiding a row.
  //
  // AUDIT without content: a fact_forget row records the DERIVED fact id (a
  // content hash, not the text) and the date. The reason string NEVER travels
  // into the audit row: the reason could itself carry the sensitive text.
  // NO veto: a similar future finding may be suggested again.
  const appended = [
    {
      id: digest(['fact_forget', row.id, date], cfg),
      kind: 'fact_forget',
      fact_id: row.id,
      slug: (row.entity && row.entity.slug) || '',
      date,
    },
  ];
  // The target row is DELETED from the returned set. The product layer
  // (resolve_assumption) physically deletes the stored documents; the core
  // returns the post-deletion row set so the caller's persistence diff sees
  // the removal.
  const remaining = rows.filter((r) => r.id !== row.id);
  return {
    rows: remaining.concat(appended),
    edges: appended,
    decision: { forgotten: row.id },
  };
}

// RESURRECT: tombstone review. Users make mistakes; something rejected on
// false grounds must be recoverable. The row's own veto is lifted: the
// tombstone stamp is removed, invalid_at cleared, and the lifecycle restored
// (confirmed when the row was attested, else assumption — it re-enters review
// as an unconfirmed statement the owner can confirm). A fact_resurrect audit
// row records the decision. This is an OWNER action on a specific row, not a
// re-offer: tombstoneNeverResurrects gates algorithmic re-statements, never
// the owner's explicit decision on their own tombstone.
function doResurrect(action, state, cfg) {
  const rows = (state.rows || []).map(clone);
  const row = findTargetRow(rows, action.id);
  if (!isTombstone(row))
    throw new Error(
      `lifecycle: resurrect on non-tombstoned row ${action.id} refused (nothing to resurrect)`,
    );
  const date = dateOr(action, new Date().toISOString().slice(0, 10));
  const wasAttested = row.attested === true;
  delete row.invalid_at;
  // The rejection reason is no longer a live veto; keep the audit trail in
  // the resurrect row instead.
  delete row.reason;
  row.lifecycle = wasAttested ? 'confirmed' : 'assumption';
  row.valid_from = nowRfc3339();
  const appended = [
    {
      id: digest(['fact_resurrect', row.id, date], cfg),
      kind: 'fact_resurrect',
      fact_id: row.id,
      slug: (row.entity && row.entity.slug) || '',
      date,
      ...(wasAttested ? { attested: true } : {}),
    },
  ];
  return {
    rows: rows.concat(appended),
    edges: appended,
    decision: { resurrected: row.id, attested: wasAttested },
  };
}

function doSupersede(action, state, cfg) {
  if (!action.new_text || !action.title) {
    throw new Error('lifecycle: supersede requires new_text and title (contract §5.5)');
  }
  const rows = (state.rows || []).map(clone);
  // The action id names the LOSER page slug (resolution is product-side; here
  // the loser slug is the id itself).
  const loserSlug = action.id;
  const date = dateOr(action, new Date().toISOString().slice(0, 10));
  const winnerSlug = slugify(action.title);
  const edge = {
    id: supersedeEdgeId(loserSlug, action.new_text, cfg),
    kind: 'supersede',
    old: loserSlug,
    new: winnerSlug,
    date,
    ...(action.attestation && action.attestation.type === 'attested' ? { attested: true } : {}),
    ...(action.attestation && action.attestation.name
      ? { attested_from: action.attestation.name }
      : {}),
  };
  // Page patches: the loser keeps EVERY fact, gains lifecycle superseded +
  // superseded_by edge + hidden-by-default retrieval semantics; the winner
  // gains the supersedes edge. Both pages survive (supersedeKeepsBoth).
  const pages = (state.pages || []).map(clone);
  const patches = [];
  const loser = pages.find((p) => p.slug === loserSlug);
  const winner = pages.find((p) => p.slug === winnerSlug);
  if (loser) {
    loser.lifecycle = 'superseded';
    loser.see_also = (loser.see_also || []).filter((l) => l.type !== 'superseded_by');
    loser.see_also.push({ type: 'superseded_by', to: winnerSlug });
    loser.hidden_by_default = true; // expressed in the patch; products enforce in retrieval
    patches.push(loser);
  }
  if (winner) {
    winner.see_also = (winner.see_also || []).filter((l) => l.type !== 'supersedes');
    winner.see_also.push({ type: 'supersedes', to: loserSlug });
    patches.push(winner);
  }
  return {
    rows: rows.concat([edge]),
    edges: [edge],
    pagePatch: { pages: patches },
    decision: { superseded: loserSlug, by: winnerSlug },
  };
}

// Slug derivation: neutral, contract-shaped ([a-z0-9][a-z0-9-]{0,59}).
function slugify(name) {
  return (
    String(name || '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .replace(/[\s-]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60) || 'page'
  );
}

// ── Dispatcher ──────────────────────────────────────────────────────────────
const ACTIONS = {
  confirm: doConfirm,
  reject: doReject,
  correct: doCorrect,
  refile: doRefile,
  supersede: doSupersede,
  forget: doForget, // MM-119
  resurrect: doResurrect, // MM-119
};

/**
 * applyAction(action, state) -> { rows, edges?, pagePatch?, decision }
 * action: contract LifecycleAction (schemas/lifecycle-action.schema.json).
 * state:  { rows: LedgerRow[],
 *           seenIn?: { [rowId]: string[] },      // conversation ids per row (recurrence)
 *           verification?: { quote_verified, verifier }, // attestation verdict (input, never produced here)
 *           pages?: PageProjection[] }           // for supersede page patches
 * Pure: no I/O, no storage, no model. state.rows is never mutated.
 */
function applyAction(action, state) {
  if (!action || !ACTIONS[action.action]) {
    throw new Error(
      `lifecycle: unknown action "${action && action.action}" (enum: ${Object.keys(ACTIONS).join('|')})`,
    );
  }
  return ACTIONS[action.action](action, state || {}, loadConfig());
}

module.exports = {
  applyAction,
  twoSourcePromotion,
  attestationCheck,
  tombstoneNeverResurrects,
  supersedeKeepsBoth,
  doForget, // MM-119
  doResurrect, // MM-119
  // id derivation (contract §4.2 tuples), exported for products that need to
  // pre-derive ids before calling applyAction:
  ids: { lessonId, scopeId, supersedeEdgeId, factRejectId, saltedId },
  slugify,
};
