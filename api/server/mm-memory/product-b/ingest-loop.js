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

const crypto = require('crypto');

const KIND_TO_ENTITY_TYPE = {
  fact: 'fact',
  preference: 'preference',
  correction: 'correction',
  project: 'project',
};
const SCOPES = new Set(['collaboration', 'person', 'context']);

function slugify(text) {
  const s = String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return s || 'lesson';
}

function rowId(convId, lesson) {
  return crypto.createHash('sha256').update(`${convId}\u0000${String(lesson).toLowerCase()}`).digest('hex').slice(0, 16);
}

/** Map one contract proposal (post-mapProposal) to a ledger lessonRow. */
function proposalToRow(proposal, batch) {
  const lesson = String((proposal && proposal.lesson) || '').trim();
  if (!lesson) return null;
  const convId = (batch && batch.source && batch.source.conversation_id) || 'unknown';
  const hint = (proposal.entity_hint && typeof proposal.entity_hint === 'object') ? proposal.entity_hint : {};
  const scopeRaw = hint.scope || proposal.scope;
  const entity = {
    name: String(hint.name || slugify(lesson).slice(0, 30) || 'lesson'),
    type: KIND_TO_ENTITY_TYPE[proposal.kind] || (typeof hint.type === 'string' ? hint.type : 'fact'),
    slug: `${slugify(hint.name || lesson)}-${rowId(batch && batch.batch_id, lesson).slice(0, 6)}`.slice(0, 60),
    scope: SCOPES.has(scopeRaw) ? scopeRaw : 'collaboration',
  };
  if (typeof hint.subject === 'string' && hint.subject) entity.subject = hint.subject;

  const row = {
    id: rowId(convId, lesson),
    conv: convId,
    date: (batch && batch.source && batch.source.date) || new Date().toISOString().split('T')[0],
    entity,
    lesson,
    lifecycle: 'assumption',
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

function createIngestionLoop({ store, modelLayer, ingestAdapter }) {
  if (!store || typeof store.appendRow !== 'function') throw new Error('ingest-loop: store with appendRow is required');
  if (!ingestAdapter) throw new Error('ingest-loop: ingestAdapter is required');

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

    const summary = {
      users: [], proposals: 0, persisted: 0, failedRows: 0,
      conversationsProcessed: 0, reasons: [], errors: [],
    };

    for (const uid of [...new Set(users)]) {
      const userResult = { userId: uid, conversations: 0, proposals: 0, persisted: 0, failedRows: 0, pointersAdvanced: 0 };
      try {
        const turns = await ingestAdapter.readConversations({ userId: uid, usePointers: true });
        const results = await ingestAdapter.proposeLessons({ modelLayer, userId: uid, conversations: turns });

        // proposeLessons DROPS deterministically-filtered conversations from
        // its results entirely (no batch, no reason). Re-apply the same filter
        // here so the summary carries an honest skip reason for every
        // conversation that was read but not processed.
        const covered = new Set();
        for (const { batch } of results) {
          const cid = batch.source && batch.source.conversation_id;
          if (cid) covered.add(cid);
        }
        const byConv = new Map();
        for (const t of turns) {
          if (!byConv.has(t.conversationId)) byConv.set(t.conversationId, []);
          byConv.get(t.conversationId).push(t);
        }
        for (const [cid, convTurns] of byConv) {
          if (covered.has(cid)) continue;
          const f = ingestAdapter._signalFilter(convTurns);
          if (f && f.skip) summary.reasons.push({ userId: uid, conv: cid, reason: f.reason });
        }

        const processedConvs = new Set();
        for (const { batch, reason } of results) {
          const convId = batch.source && batch.source.conversation_id;
          if (reason && (!batch.proposals || batch.proposals.length === 0)) {
            // Deterministic skip or zero-LLM: processed, no cost, pointer may advance.
            summary.reasons.push({ userId: uid, conv: convId, reason });
            if (convId) processedConvs.add(convId);
            userResult.conversations++;
            continue;
          }
          let allOk = true;
          for (const p of batch.proposals || []) {
            const row = proposalToRow(p, batch);
            if (!row) continue;
            userResult.proposals++; summary.proposals++;
            try {
              await store.appendRow(uid, row);
              userResult.persisted++; summary.persisted++;
            } catch (e) {
              allOk = false;
              userResult.failedRows++; summary.failedRows++;
              summary.errors.push({ userId: uid, conv: convId, error: e.message });
            }
          }
          if (convId && allOk) processedConvs.add(convId);
          userResult.conversations++;
        }

        // Pointers: ONLY fully-processed conversations.
        if (processedConvs.size) {
          const processedTurns = turns.filter((t) => processedConvs.has(t.conversationId));
          await ingestAdapter.advancePointers(uid, processedTurns);
          userResult.pointersAdvanced = processedConvs.size;
          summary.conversationsProcessed += processedConvs.size;
        }
      } catch (e) {
        summary.errors.push({ userId: uid, error: e.message });
      }
      summary.users.push(userResult);
    }

    if (modelLayer && modelLayer.meter) summary.meter = modelLayer.meter.snapshot();
    return summary;
  }

  return { runPass, proposalToRow };
}

module.exports = { createIngestionLoop, proposalToRow, rowId, slugify };
