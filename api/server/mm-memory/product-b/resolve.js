'use strict';
// resolve.js — MM-88 (M10-B, Card B): the resolve_assumption lifecycle path,
// decomposed out of createMcpTools' closure (product-b/mcp-tools.js).
//
// Behavior-preserving decomposition: the ~197-line resolveAssumption closure
// moved VERBATIM into per-decision handlers plus the shared row-mapping /
// attestation / persistence stages. No logic was rewritten; the golden-output
// suites (test-mcp-tools.js, test-resolve-quote-verify.js,
// test-mm87-republish-extraction.js, test-mm110/115/116) lock the surface.
//
// Structure (MM-88 card scope item 1):
//   - validateDecision: the decision-union + per-decision argument checks
//     (supersede new_text, move title), verbatim;
//   - resolveTargetRow: id-then-slug row resolution (userId-scoped), verbatim;
//   - ledgerState: target + recurrence siblings + tombstones + seenIn map,
//     verbatim (MM-119 per-row/fan-out rule intact);
//   - buildAttestation: the MM-77/MM-117 attestation + quote-verification
//     stage (verifyResolveQuote injected), verbatim;
//   - buildAction / supersedePagesFor: the core action payload and the
//     supersede page state, verbatim;
//   - applyDecision: the core applyAction call + the MM-54 move clone
//     re-slug, verbatim;
//   - persistForget: MM-119 physical-deletion fan-out (early return),
//     verbatim;
//   - promoteSiblings: the confirm recurrence fan-out, verbatim;
//   - persistLedgerDiff: the append-only diff loop (link_invalidate +
//     replaceRow, both injected), verbatim;
//   - reopenAcceptedPairs: MM-135, the link_invalidate writer port
//     (work-graph.js:1457-1469): a refuted fact reopens every currently
//     ACCEPTED link pair touching its slug (additive; the diff loop above is
//     untouched);
//   - republishAfterDecision / surfaceCorrectRowId / patchSupersedePages:
//     the per-decision tail stages, verbatim;
//   - resolveAssumption: the orchestrator wiring the stages in the original
//     order.
//
// Dependency direction: mcp-tools.js lazy-requires THIS module inside
// createMcpTools; THIS module requires the shared helpers (stripUserId,
// replaceRow, invalidateId, requireUserId, requireString) from mcp-tools.js
// at factory-call time. The helpers require nothing back, so the module
// graph stays acyclic. lifecycle and republish are required directly (the
// same modules mcp-tools.js uses).

const path = require('path');
const lifecycle = require(path.resolve(__dirname, '..', 'core', 'lifecycle.js'));
const republishMod = require(path.resolve(__dirname, 'republish.js'));
// MM-135: the link_invalidate writer (port of work-graph.js:1457-1469).
// Pure core function; the store boundary (appendRow) stays here.
const { linkInvalidateRows } = require(path.resolve(__dirname, '..', 'core', 'see-also.js'));

/**
 * createResolveRunner({ store, embedder, libDb, verifyResolveQuote })
 *   store:     a product-b store (createStore from store.js)
 *   embedder:  optional projection-side embedding writer (republish)
 *   libDb:     optional host db factory for quote verification (MM-77)
 *   verifyResolveQuote: the transcript quote-verification fn (mcp-tools.js)
 *   The other shared helpers (requireUserId, requireString, stripUserId,
 *   replaceRow, invalidateId) are required from mcp-tools.js here.
 */
function createResolveRunner(opts) {
  const o = opts || {};
  const store = o.store;
  const libDb = o.libDb;
  const verifyResolveQuote = o.verifyResolveQuote;
  const mcpTools = require(path.resolve(__dirname, 'mcp-tools.js'));
  const requireUserId = mcpTools.requireUserId;
  const requireString = mcpTools.requireString;
  const stripUserId = mcpTools.stripUserId;
  const replaceRow = mcpTools.replaceRow;
  const invalidateId = mcpTools.invalidateId;

  async function republishPage(userId, slug) {
    return republishMod.republishPage(store, userId, slug, o.embedder);
  }

  // ── validateDecision ─────────────────────────────────────────────────────
  // The decision-union check and the per-decision argument validation, moved
  // verbatim from resolveAssumption (MM-119/MM-130/MM-54 vocabulary).
  function validateDecision(a, decision) {
    // MM-119: forget (delete a true-but-unwanted fact, no veto) and resurrect
    // (lift a tombstone's veto) join the decision vocabulary.
    // MM-130: supersede joins too (contract v1 §5.5: the typed page-replacement
    // edge; both pages survive). Surface-wiring only: core/lifecycle.js
    // already implements doSupersede.
    if (
      ![
        'confirm',
        'reject',
        'correct',
        'refile',
        'move',
        'forget',
        'resurrect',
        'supersede',
      ].includes(decision)
    ) {
      throw new Error(
        `resolve_assumption: decision must be one of confirm|reject|correct|refile|move|forget|resurrect|supersede (got ${JSON.stringify(decision)})`,
      );
    }
    // MM-130: supersede targets exactly one row (the loser) and requires
    // new_text (the replacement wording, contract §5.5). target_slug names the
    // winner page; without it the winner slug derives from new_text.
    if (decision === 'supersede') {
      if (typeof a.new_text !== 'string' || a.new_text.trim().length === 0) {
        // Status stamped here: the wrapper below maps only a fixed regex set
        // onto 400, so an un-stamped throw would surface as 500.
        const err = new Error(
          `resolve_assumption: decision=supersede requires new_text (the replacement wording, contract v1 §5.5)`,
        );
        err.status = 400;
        throw err;
      }
    }
    // MM-54 (UI-8b): move is refile + slug relocation. It targets exactly the
    // row named by id (no recurrence fan-out; doctrine: per-row actions touch
    // exactly the targeted row) and REQUIRES a.title (the target page name).
    if (decision === 'move') {
      if (typeof a.title !== 'string' || a.title.trim().length === 0) {
        throw new Error(
          `resolve_assumption: decision=move requires title (the target page name, contract v1 §5.5)`,
        );
      }
    }
  }

  // ── resolveTargetRow ─────────────────────────────────────────────────────
  // Id-then-slug row resolution, scoped to userId: a foreign id is "not
  // found". Verbatim from resolveAssumption.
  async function resolveTargetRow(all, idOrSlug) {
    // Resolve the target row: by id first, then by slug (all lesson rows for
    // that slug, newest first). Scoped to userId: a foreign id is "not found".
    let target = all.find((r) => r.id === idOrSlug);
    if (!target) {
      const bySlug = all
        .filter(
          (r) =>
            r.kind === undefined &&
            r.entity &&
            r.entity.slug === idOrSlug &&
            r.lifecycle !== 'tombstone',
        )
        .sort((x, y) => String(y.date || '').localeCompare(String(x.date || '')));
      target = bySlug[0] || null;
    }
    if (!target) {
      throw new Error(
        `resolve_assumption: no ledger row found for "${idOrSlug}" for this userId (not found)`,
      );
    }
    return target;
  }

  // ── ledgerState ──────────────────────────────────────────────────────────
  // The target plus every live row sharing its statement (recurrence rows
  // ride the same decision) and the tombstones, plus the seenIn map.
  // Verbatim from resolveAssumption (MM-119 per-row/fan-out rule intact).
  function ledgerState(all, target, decision) {
    // Ledger state for the action: the target plus every live row sharing its
    // statement (recurrence rows ride the same decision) and the tombstones
    // (the core's resurrection gate needs them in state).
    // MM-119 CHANGE (owner ruling 2026-12-17): forget is PHYSICAL DELETION
    // and it FANS OUT across recurrence siblings — forgetting one occurrence
    // of a statement deletes ALL live rows carrying that text, or the fact
    // survives through its siblings and the erasure is cosmetic. Resurrect
    // stays PER-ROW (the owner lifts one row's veto, not the statement's).
    // MM-130: supersede is per-row (the targeted row is the loser; the
    // recurrence siblings are not the superseding statement).
    const perRow = decision === 'resurrect' || decision === 'supersede';
    const statementKey = String(target.lesson || '').toLowerCase();
    const siblings = perRow
      ? [target]
      : all.filter(
          (r) =>
            r.kind === undefined &&
            String(r.lesson || '').toLowerCase() === statementKey &&
            r.lifecycle !== 'tombstone',
        );
    const tombstones = all.filter((r) => r.kind === undefined && r.lifecycle === 'tombstone');
    const stateRows = perRow
      ? [target, ...tombstones.filter((t) => t.id !== target.id)]
      : [...siblings, ...tombstones];
    // seenIn per row: the DISTINCT conversations that carry the statement —
    // recurrence is what the two-source rule counts, so every sibling row
    // sees the full recurrence set, not just its own conversation.
    const allConvs = [...new Set(siblings.map((r) => r.conv).filter(Boolean))];
    const seenIn = {};
    for (const r of siblings) {
      seenIn[r.id] = allConvs;
    }
    return { siblings, tombstones, stateRows, seenIn };
  }

  // ── buildAttestation ─────────────────────────────────────────────────────
  // The MM-77/MM-117 attestation + transcript-verified quote stage. Verbatim
  // from resolveAssumption; verifyResolveQuote is injected.
  async function buildAttestation(a, decision, target) {
    // Attestation: the user's own words, VERIFIED against the transcript.
    // MM-77: supplying a quote string attests nothing by itself. A quote on
    // confirm/correct is checked against the conversation the row's `conv`
    // field names, through the ownership-checked reader (loadConversation):
    // verbatim match after whitespace normalization => attested; anything
    // else (miss, unloadable conversation, no reader injected, any error) =>
    // the non-attested path. The resolve response never throws on a
    // verification failure. Doctrine: an agent-supplied quote never confirms
    // anything.
    // MM-117: the review UI (authenticated route, channel='ui') is the user's
    // own hand. Confirm there is a PERSONAL ATTESTATION ("I, the owner, say
    // this is true") and must not be gated by the two-source rule. The MCP
    // channel keeps the gate: an agent-supplied statement is never truth on
    // its own (two-source rule or a transcript-verified quote).
    const channel = a.channel === 'ui' ? 'ui' : 'agent';
    const uiAttestation = channel === 'ui' && decision === 'confirm';
    const attestation = {
      type: uiAttestation ? 'attested' : 'user',
      // MM-117: name the attestation source so the row records WHO attested
      // (doConfirm copies attestation.name into row.attested_from).
      ...(uiAttestation ? { name: 'owner-attested (review UI)' } : {}),
    };
    const verification = {
      quote_verified: uiAttestation,
      verifier: uiAttestation ? 'owner-attested (review UI)' : 'none',
    };
    if (!uiAttestation && (decision === 'correct' || decision === 'confirm') && a.quote) {
      const verified = await verifyResolveQuote({
        libDb,
        userId: a.userId,
        conv: target.conv,
        quote: a.quote,
      });
      if (verified) {
        attestation.type = 'attested';
        verification.quote_verified = true;
        verification.verifier = 'verbatim-match';
      } else {
        verification.verifier = 'quote-mismatch';
      }
    }
    // refile (MM-42 / BE-4): no quote obligation. A move preserves the row's
    // own attestation state; the core carries it over to the moved row.
    return { attestation, verification };
  }

  // ── buildAction ──────────────────────────────────────────────────────────
  // The core action payload. Verbatim from resolveAssumption.
  function buildAction(a, decision, target, attestation) {
    const action = {
      id: target.id,
      // MM-54 (UI-8b): move runs the core's refile action (the core enum has no
      // "move"); the slug relocation happens product-side after applyAction.
      action: decision === 'move' ? 'refile' : decision,
      attestation,
      ...(a.new_text ? { new_text: a.new_text } : {}),
      ...(a.title ? { title: a.title } : {}),
      ...(a.quote ? { quote: a.quote } : {}),
      ...(a.reason ? { reason: a.reason } : {}),
      ...(typeof a.conv === 'string' && a.conv ? { conv: a.conv } : {}),
    };
    // The core decides for the TARGET row; recurrence rows sharing the
    // statement ride the same decision (the user answered about the fact,
    // not about one transcript occurrence). The core stays untouched: each
    // sibling gets its own applyAction call with the same state.
    // MM-54 (UI-8b): move runs the core REFILE action (same attestation
    // carry-over: the moved clone is confirmed when the row was attested),
    // but the state is the target row alone — a move is a per-row action and
    // recurrence siblings stay untouched (doctrine).
    // MM-130: supersede needs the page projections in state (the core patches
    // the loser/winner pages and emits the typed supersede ledger edge).
    return action;
  }

  // ── supersedePagesFor ────────────────────────────────────────────────────
  // MM-130: the winner/loser page projections for supersede, and the core
  // contract action-shape rewrite (id = loser slug, title = winner slug).
  // Verbatim from resolveAssumption; mutates `action` exactly as before.
  async function supersedePagesFor(a, decision, target, action) {
    let supersedePages;
    if (decision === 'supersede') {
      const loserSlug = (target.entity && target.entity.slug) || null;
      const winnerSlug =
        typeof a.target_slug === 'string' && a.target_slug.trim().length > 0
          ? a.target_slug.trim()
          : lifecycle.slugify(a.new_text.trim());
      const winnerPage = await store.getPage(a.userId, { slug: winnerSlug });
      supersedePages = winnerPage ? [winnerPage] : [];
      if (loserSlug && loserSlug !== winnerSlug) {
        const loserPage = await store.getPage(a.userId, { slug: loserSlug });
        if (loserPage) supersedePages.push(loserPage);
      }
      // Core contract shape (§5.5): id = loser page slug, title = winner name.
      action.id = loserSlug || target.id;
      action.title = winnerSlug;
    }
    return supersedePages;
  }

  // ── applyDecision ────────────────────────────────────────────────────────
  // The core applyAction call plus the MM-54 move clone re-slug. Verbatim
  // from resolveAssumption.
  function applyDecision(
    a,
    decision,
    target,
    action,
    verification,
    stateRows,
    seenIn,
    supersedePages,
    tombstones,
  ) {
    let result = lifecycle.applyAction(action, {
      rows: decision === 'move' ? [target, ...tombstones] : stateRows,
      seenIn,
      verification,
      ...(supersedePages ? { pages: supersedePages } : {}),
    });
    const outcome = result.decision || {};
    // MM-54 (UI-8b): the moved clone's page identity is the TARGET page, not
    // the source page. The core leaves entity.slug unchanged (doRefile only
    // replaces entity.subject); here the clone is re-slugged to the target
    // title BEFORE persistence, so the clone lands on the target page and
    // the source page loses the live fact. Same slug => no-op relabel: the
    // refile still runs (subject relabel), only the source page republishes.
    let movedClone = null;
    if (decision === 'move' && outcome.refiled === target.id) {
      const newSlug = lifecycle.slugify(a.title.trim());
      movedClone =
        result.rows.find((r) => r.id !== target.id && r.lesson === target.lesson) || null;
      if (movedClone) {
        movedClone.entity = Object.assign({}, movedClone.entity, { slug: newSlug });
        outcome.moved_to = newSlug;
      }
    }

    return { result, outcome, movedClone };
  }

  // ── persistForget ────────────────────────────────────────────────────────
  // MM-119: forget is physical deletion, fanning out across recurrence
  // siblings; early return with the deleted-ledger shape. Verbatim from
  // resolveAssumption (the MM-119 CHANGE comment travels with it).
  async function persistForget(a, decision, target, outcome, result, siblings) {
    // MM-119 CHANGE: forget is physical deletion. The core removed the target
    // from the row set and emitted the text-free fact_forget audit row. Here
    // the STORE documents are physically deleted (the target plus every
    // recurrence sibling carrying the same statement), then the audit row is
    // appended. The reason string NEVER travels into the audit row: it could
    // itself carry the sensitive text (the core's doForget already drops it).
    if (decision === 'forget' && outcome.forgotten === target.id) {
      const forgottenPersisted = { appended: [], invalidated: [], unchanged: 0, deleted: [] };
      for (const sib of siblings) {
        if (typeof store.deleteRow === 'function') {
          await store.deleteRow(a.userId, sib.id);
        }
        forgottenPersisted.deleted.push(sib.id);
      }
      outcome.forgotten_ids = siblings.map((r) => r.id);
      // Append the text-free audit row the core produced.
      const auditRow = result.rows.find((r) => r.kind === 'fact_forget');
      if (auditRow) {
        await store.appendRow(a.userId, stripUserId(auditRow));
        forgottenPersisted.appended.push(auditRow.id);
      }
      // Republish the page(s) so the projection loses the fact immediately.
      const slugs = [
        ...new Set(siblings.map((r) => (r.entity && r.entity.slug) || null).filter(Boolean)),
      ];
      for (const slug of slugs) await republishPage(a.userId, slug);
      return { outcome, persisted: forgottenPersisted };
    }
    return null;
  }

  // ── promoteSiblings ──────────────────────────────────────────────────────
  // The confirm recurrence fan-out: identical statements ride the same
  // decision. Verbatim from resolveAssumption.
  function promoteSiblings(
    decision,
    target,
    action,
    outcome,
    siblings,
    rowsAfterFirst,
    seenIn,
    verification,
  ) {
    const promotedSiblings = [];
    if (decision === 'confirm' && outcome.promoted === true) {
      for (const sib of siblings) {
        if (sib.id === target.id || sib.lifecycle !== 'assumption') continue;
        const sibAction = Object.assign({}, action, { id: sib.id });
        const sibResult = lifecycle.applyAction(sibAction, {
          rows: rowsAfterFirst,
          seenIn,
          verification,
        });
        if (sibResult.decision && sibResult.decision.promoted === true) {
          promotedSiblings.push(sib.id);
          // splice the updated sibling row into the working set
          const idx = rowsAfterFirst.findIndex((r) => r.id === sib.id);
          if (idx >= 0) rowsAfterFirst[idx] = sibResult.rows.find((r) => r.id === sib.id);
        }
      }
      if (promotedSiblings.length) outcome.promoted_ids = [target.id, ...promotedSiblings];
    }
  }

  // ── reopenAcceptedPairs ──────────────────────────────────────────────────
  // MM-135: the link_invalidate writer (port of work-graph.js:1457-1469,
  // appendFactRejectionEvents). Trigger, read off the reference: the writer
  // is called when a fact is REFUTED (tombstoned). In MM that is exactly the
  // two decisions whose core action tombstones the row: reject and correct
  // (doReject/doCorrect in core/lifecycle.js; refile/move/forget/resurrect/
  // supersede do not refute the statement and never call the writer, the
  // reference doctrine: "a move is not a refutation; a dismissal is not even
  // a removal from the store"). Every currently-ACCEPTED link pair touching
  // the refuted row's slug gets a kind:'link_invalidate' row appended: the
  // pair is UNDECIDED again (the relink pass may re-propose it) and the
  // projection drops the edge. Pure append through store.appendRow; the row
  // ids are content-derived (link_invalidate | pairKey | factId), so replays
  // dedupe. Behavior-additive: no existing decision output changes.
  async function reopenAcceptedPairs(a, decision, target, rowsBefore) {
    if (decision !== 'reject' && decision !== 'correct') return null;
    const slug = (target.entity && target.entity.slug) || '';
    if (!slug) return null;
    const date = new Date().toISOString().slice(0, 10);
    const invalRows = linkInvalidateRows(rowsBefore, target.id, slug, date);
    const appended = [];
    for (const row of invalRows) {
      await store.appendRow(a.userId, stripUserId(row));
      appended.push(row.id);
    }
    return { appended };
  }

  // ── persistLedgerDiff ────────────────────────────────────────────────────
  // The append-only ledger diff: link_invalidate audit rows + in-place
  // replacement. Verbatim from resolveAssumption (MM-130 supersede edge
  // append included); replaceRow/invalidateId injected.
  async function persistLedgerDiff(a, decision, stateRows, rowsAfterFirst, result) {
    const byId = new Map(stateRows.map((r) => [r.id, r]));
    const persisted = { appended: [], invalidated: [], unchanged: 0 };
    const today = new Date().toISOString().slice(0, 10);
    // MM-130: supersede NEVER edits the target row. The ledger record is the
    // typed supersede edge alone (the core's pagePatch output, persisted
    // below); running the correction-style retire/replace loop would record
    // the decision as a correction (link_invalidate + row replacement), which
    // is exactly what this card forbids. The edge row is appended directly.
    const diffRows = decision === 'supersede' ? [] : rowsAfterFirst;
    if (decision === 'supersede') {
      const edge = result.edges && result.edges[0];
      if (edge) {
        await store.appendRow(a.userId, stripUserId(edge));
        persisted.appended.push(edge.id);
      }
    }
    for (const row of diffRows) {
      const before = byId.get(row.id);
      if (!before) {
        await store.appendRow(a.userId, stripUserId(row));
        persisted.appended.push(row.id);
        byId.set(row.id, row);
        continue;
      }
      if (JSON.stringify(before) === JSON.stringify(row)) {
        persisted.unchanged++;
        continue;
      }
      // State changed: retire the old id with a link_invalidate audit row
      // (the resurrection veto), then replace the row in place under its
      // original id with the new state. The store surface has no update
      // method, so the replacement goes through the same driver the store
      // was built with (documented escape hatch; the audit row keeps the
      // ledger append-only honest).
      await store.appendRow(a.userId, {
        id: invalidateId(row.id, before.lifecycle, today),
        kind: 'link_invalidate',
        a: row.id,
        b: row.id,
        fact_id: row.id,
        date: today,
        reason: 'lifecycle ' + (before.lifecycle || 'none') + ' -> ' + row.lifecycle,
      });
      await replaceRow(store, a.userId, row);
      persisted.invalidated.push({ old_id: row.id, new_id: row.id });
      byId.set(row.id, row);
    }
    return persisted;
  }

  // ── republishAfterDecision ───────────────────────────────────────────────
  // The page-projection republish after the decision (MM-54 move republishes
  // both pages; MM-130 supersede skips it). Verbatim from resolveAssumption.
  async function republishAfterDecision(a, decision, target, movedClone) {
    // Republish the page projection (product-b §5: corrections republish
    // immediately, token-free): the page mirrors the ledger after the decision.
    // MM-54 (UI-8b): a move whose slug changed republishes BOTH pages — the
    // source page (the live fact left it) and the target page (it arrived).
    // MM-130: supersede skips the generic republish: the core pagePatch
    // (applied below) is the authoritative projection state; a republish of
    // the loser would rebuild it from the ledger and erase the superseded
    // lifecycle the patch just set.
    if (decision !== 'supersede' && target.entity && target.entity.slug) {
      await republishPage(a.userId, target.entity.slug);
      if (movedClone && movedClone.entity && movedClone.entity.slug !== target.entity.slug) {
        await republishPage(a.userId, movedClone.entity.slug);
      }
    }
  }

  // ── surfaceCorrectRowId ──────────────────────────────────────────────────
  // correct: surface the attested replacement row id. Verbatim.
  function surfaceCorrectRowId(a, decision, target, result, outcome) {
    if (decision === 'correct') {
      // Surface the attested replacement row id for the caller (the id it was
      // actually persisted under, which may be salted).
      const fresh = result.rows.find((r) => r.id !== target.id && r.lesson === a.new_text);
      if (fresh) outcome.new_row_id = fresh.id;
    }
  }

  // ── patchSupersedePages ──────────────────────────────────────────────────
  // MM-130: patch both page projections from the core pagePatch output.
  // Verbatim from resolveAssumption.
  async function patchSupersedePages(a, decision, result, outcome) {
    // MM-130: supersede persists the typed supersede ledger edge (appended by
    // the generic diff loop above) and patches BOTH page projections (the
    // loser gains lifecycle superseded + superseded_by; the winner gains
    // supersedes). The core stays pure; the page writes are product-side,
    // like every other page mutation here.
    if (decision === 'supersede' && result.pagePatch && result.pagePatch.pages) {
      for (const patch of result.pagePatch.pages) {
        await store.upsertPage(a.userId, patch);
      }
      outcome.page_patched = result.pagePatch.pages.map((p) => p.slug);
    }
  }

  // ── resolveAssumption (orchestrator) ─────────────────────────────────────
  /**
   * resolve_assumption({ userId, id|slug, decision, new_text?, quote?, reason?, title? })
   *   decision: confirm | reject | correct | refile | move | forget | resurrect | supersede
   *   -> { outcome: <core lifecycle decision>, persisted: {...} }
   *
   * Token-free by construction: the user's decision is applied deterministically
   * through core/lifecycle.js and persisted through the store. No model call.
   *
   * Attestation: confirm/correct carry the user's own answer. `correct` stores
   * new_text as the attested statement (the user's wording IS the attestation);
   * `confirm` with a verbatim `quote` attests too. Without either, confirm is
   * governed purely by the two-source rule.
   */
  async function resolveAssumption(args) {
    const a = args || {};
    requireUserId(a.userId, 'resolve_assumption');
    const idOrSlug = requireString(a.id || a.slug, 'id', 'resolve_assumption');
    const decision = a.decision;
    validateDecision(a, decision);

    // Resolve the target row: by id first, then by slug (all lesson rows for
    // that slug, newest first). Scoped to userId: a foreign id is "not found".
    // MM-135: `all` is captured as the PRE-DECISION ledger snapshot; the
    // link_invalidate writer folds it to find the pairs that were ACCEPTED
    // before this decision reopens them.
    const all = await store.listRows(a.userId, {});
    const target = await resolveTargetRow(all, idOrSlug);
    const { siblings, tombstones, stateRows, seenIn } = ledgerState(all, target, decision);
    const { attestation, verification } = await buildAttestation(a, decision, target);
    const action = buildAction(a, decision, target, attestation);
    const supersedePages = await supersedePagesFor(a, decision, target, action);
    const { result, outcome, movedClone } = applyDecision(
      a,
      decision,
      target,
      action,
      verification,
      stateRows,
      seenIn,
      supersedePages,
      tombstones,
    );
    const rowsAfterFirst = result.rows;

    const forgotten = await persistForget(a, decision, target, outcome, result, siblings);
    if (forgotten) return forgotten;

    promoteSiblings(
      decision,
      target,
      action,
      outcome,
      siblings,
      rowsAfterFirst,
      seenIn,
      verification,
    );
    const persisted = await persistLedgerDiff(a, decision, stateRows, rowsAfterFirst, result);
    // MM-135: the refutation writer. Runs AFTER the diff loop so the
    // decision's own rows are already persisted; reads the PRE-DECISION
    // snapshot (`all`) so only pairs accepted BEFORE this decision reopen.
    const reopened = await reopenAcceptedPairs(a, decision, target, all);
    if (reopened) persisted.reopened_pairs = reopened.appended;
    await republishAfterDecision(a, decision, target, movedClone);
    surfaceCorrectRowId(a, decision, target, result, outcome);
    await patchSupersedePages(a, decision, result, outcome);
    return { outcome, persisted };
  }

  return { resolveAssumption };
}

module.exports = { createResolveRunner };
