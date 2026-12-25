'use strict';

// ingest.js — the Product B ingestion adapter.
//
// Reads LibreChat conversations from Mongo, normalizes them to transcript
// turns, tracks stall-safe gap-covering progress pointers per userId, and
// turns qualifying conversations into contract-shaped IngestionBatch objects
// via the core model layer.
//
// Non-obvious notes:
//   - readConversations(): reads conversations + messages from a LibreChat db
//     (default db 'LibreChat'). Agent text: content[] parts of type 'text'
//     joined, falling back to `text`; user text: the `text` field.
//   - Progress pointers (collection mm_ingest_state in the state db): per
//     (userId, conversationId) the last ingested message createdAt. The
//     pointer advances only via advancePointers(), called by the caller after
//     a successful run: a crash mid-run leaves the pointer untouched and the
//     next run re-reads from it (no silent skip). Reads use createdAt >
//     pointer, so everything after the pointer is picked up exactly once
//     (no double-ingest).
//   - Signal filter (deterministic, no model call): conversations that are
//     too short (< 3 user turns or < 60 user chars) or tool-heavy (> 60% of
//     agent turns are raw JSON / tool output) are skipped.
//   - proposeLessons(): shapes each qualifying conversation deterministically
//     and passes it through the model layer's extraction tier. With zero-LLM
//     (no transport) the batch carries zero proposals and a clear reason
//     code; with a transport, proposals come back as contract-shaped
//     proposed rows with verification_status "unverified".
//   - The adapter NEVER writes lessons: it returns batches; writing is the
//     caller's job via store.appendRow (separation of proposal from
//     persistence).
//
// Conventions follow store.js: stdlib-only requires, driver resolved from
// candidate paths (env override MM_MONGO_DRIVER_PATH), no installs.

const { resolveDriverPath } = require('./store.js');
// MM-101: shared per-turn content hygiene (paste detection + hard cap).
const hygiene = require('./hygiene.js');

const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const vm = require('vm');

// ── driver resolution (same pattern as store.js) ─────────────────────────────

// n1 fix: driver resolution lives in store.js (one helper, one candidate list).

// ── constants ────────────────────────────────────────────────────────────────

const STATE_COLLECTION = 'mm_ingest_state';
const CONV_COLLECTION = 'conversations';
const MSG_COLLECTION = 'messages';

// Signal-filter thresholds (deterministic; no model call).
const MIN_USER_TURNS = 3; // fewer than this many user turns -> skip
const MIN_USER_CHARS = 60; // fewer than this many user chars -> skip
const TOOL_HEAVY_RATIO = 0.6; // >60% of agent turns tool-ish -> skip

// ── text extraction (LibreChat message shape) ────────────────────────────────

/** Plain text of a content part's text field (may be string or {value}). */
function partText(p) {
  if (!p || !p.text) return '';
  return typeof p.text === 'string' ? p.text : String(p.text.value || '');
}

/**
 * Visible text of a LibreChat message, as consumed by readConversations():
 * agent replies -> `text` parts of `content[]` joined, falling back to `text`;
 * user messages -> `text`.
 */
function messageText(m) {
  if (Array.isArray(m.content)) {
    const joined = m.content
      .filter((p) => p && p.type === 'text')
      .map(partText)
      .join('\n')
      .trim();
    if (joined) return joined;
  }
  return (typeof m.text === 'string' ? m.text : '').trim();
}

// ── signal filter ────────────────────────────────────────────────────────────

/** True if a message text looks like raw tool output (JSON blob). */
function isToolOutput(text) {
  if (!text) return false;
  const t = text.trimStart();
  return t.startsWith('{') || t.startsWith('[{');
}

/**
 * Deterministic signal filter on normalized turns.
 * Returns { skip: boolean, reason: string }.
 */
function signalFilter(turns, opts = {}) {
  const userTurns = turns.filter((t) => t.role === 'user' && t.content && t.content.trim());
  // MM-101: the signal counts CLEANED text (paste turns and over-cap turns
  // replaced by their omission markers), not raw text: 3 real sentences
  // amid 75k of pasted logs must still qualify.
  const userChars = userTurns.reduce(
    (n, t) => n + hygiene.cleanTurn(t.content, opts).trim().length,
    0,
  );

  if (userTurns.length < MIN_USER_TURNS) {
    return { skip: true, reason: `too few user turns (${userTurns.length} < ${MIN_USER_TURNS})` };
  }
  if (userChars < MIN_USER_CHARS) {
    return { skip: true, reason: `too few user chars (${userChars} < ${MIN_USER_CHARS})` };
  }

  const agentTurns = turns.filter((t) => t.role === 'agent' && t.content && t.content.trim());
  if (agentTurns.length > 0) {
    const toolCount = agentTurns.filter((t) => isToolOutput(t.content)).length;
    const ratio = toolCount / agentTurns.length;
    if (ratio > TOOL_HEAVY_RATIO) {
      return {
        skip: true,
        reason: `tool-heavy (${Math.round(ratio * 100)}% of agent turns are raw tool output > ${Math.round(TOOL_HEAVY_RATIO * 100)}%)`,
      };
    }
  }

  return { skip: false, reason: '' };
}

// ── batch id (deterministic: re-running the same batch is free, contract §5.6) ─

function batchId(convId, date) {
  const h = crypto.createHash('sha256').update(`${convId}\u0000${date}`).digest('hex').slice(0, 16);
  return `batch-${date}-${h}`;
}

// ── contract validation (same loader pattern as store.js; validate.js has no
// module.exports, so it is loaded through vm with an appended export line) ────

const CONTRACT_DIR = path.resolve(__dirname, '..', 'contract', 'v1');
let validatorMod = null;
let batchSchema = null;

function loadValidator() {
  if (validatorMod) return;
  const file = path.join(CONTRACT_DIR, 'validate.js');
  const code = fs.readFileSync(file, 'utf8') + '\nmodule.exports = { validate };\n';
  const sandboxModule = { exports: {} };
  const sandbox = {
    module: sandboxModule,
    exports: sandboxModule.exports,
    require: (id) => {
      if (id === 'fs') return fs;
      if (id === 'path') return path;
      return require(id);
    },
    __dirname: CONTRACT_DIR,
    __filename: file,
    process: { argv: [], env: process.env, exit: () => {}, exitCode: 0 },
    console: Object.assign(Object.create(console), { log: () => {} }),
  };
  vm.runInNewContext(code, sandbox, { filename: file });
  validatorMod = sandboxModule.exports;
  if (typeof validatorMod.validate !== 'function') {
    throw new Error('ingest: contract/v1/validate.js does not expose `validate`');
  }
  batchSchema = JSON.parse(
    fs.readFileSync(path.join(CONTRACT_DIR, 'schemas', 'ingestion-batch.schema.json'), 'utf8'),
  );
}

function validateBatch(batch) {
  loadValidator();
  const errors = [];
  validatorMod.validate(batchSchema, batch, batchSchema, '', errors);
  return errors;
}

// ── adapter factory ──────────────────────────────────────────────────────────

/**
 * createIngestAdapter(opts) -> adapter
 *
 * opts:
 *   mongoClient      — driver MongoClient (tests/products inject their own).
 *   connectionString — used only when no mongoClient is given.
 *   dbName           — LibreChat db (default 'LibreChat'). READ ONLY here.
 *   stateDbName      — db holding mm_ingest_state (default 'mm_state').
 *   stateCollection  — pointer collection (default 'mm_ingest_state').
 *   convCollection   — conversations collection (default 'conversations').
 *   msgCollection    — messages collection (default 'messages').
 *   limit            — max conversations per read (default 300, live pattern).
 */
function createIngestAdapter(opts = {}) {
  const options = opts || {};
  const dbName = options.dbName || 'LibreChat';
  const stateDbName = options.stateDbName || 'mm_state';
  const stateCollName = options.stateCollection || STATE_COLLECTION;
  const convCollName = options.convCollection || CONV_COLLECTION;
  const msgCollName = options.msgCollection || MSG_COLLECTION;
  const limit = Number.isFinite(options.limit) ? options.limit : 300;
  // MM-101: hard per-turn cap for the shaping step (default 8,000 chars).
  const maxTurnChars =
    Number.isFinite(options.maxTurnChars) && options.maxTurnChars > 0
      ? options.maxTurnChars
      : hygiene.DEFAULT_MAX_TURN_CHARS;
  const hygieneOpts = { maxTurnChars };

  const injectedClient = options.mongoClient || null;
  let ownedClient = null;

  function client() {
    if (injectedClient) return injectedClient;
    if (!ownedClient) {
      const { MongoClient } = require(resolveDriverPath());
      ownedClient = new MongoClient(options.connectionString || 'mongodb://127.0.0.1:27017');
    }
    return ownedClient;
  }

  async function connect() {
    const c = client();
    if (!injectedClient && typeof c.connect === 'function') await c.connect();
    return c;
  }

  async function close() {
    if (ownedClient && typeof ownedClient.close === 'function') {
      await ownedClient.close();
      ownedClient = null;
    }
  }

  function libDb() {
    return client().db(dbName);
  }
  function stateCol() {
    return client().db(stateDbName).collection(stateCollName);
  }

  /** Idempotent index creation for the pointer collection. Call once at startup. */
  async function initState() {
    await connect();
    await stateCol().createIndexes([
      { key: { userId: 1, conversationId: 1 }, name: 'userId_conversationId_unique', unique: true },
    ]);
  }

  /**
   * listUserIds() -> string[] — every userId that owns at least one
   * non-archived conversation. Used by the nightly scheduler to iterate
   * users; per-user isolation is preserved (every later read/write still
   * carries the userId explicitly).
   */
  async function listUserIds() {
    await connect();
    const ids = await libDb().collection(convCollName).distinct('user');
    return ids.filter((u) => typeof u === 'string' && u.length > 0);
  }

  // ── progress pointers ──────────────────────────────────────────────────────

  /** getPointer(userId, conversationId) -> Date|null (last ingested message time). */
  async function getPointer(userId, conversationId) {
    requireUserId(userId);
    const doc = await stateCol().findOne({ userId, conversationId });
    return doc ? doc.lastIngestedAt : null;
  }

  /** setPointer(userId, conversationId, lastIngestedAt) — upsert. */
  async function setPointer(userId, conversationId, lastIngestedAt) {
    requireUserId(userId);
    await stateCol().updateOne(
      { userId, conversationId },
      { $set: { lastIngestedAt, updatedAt: new Date() } },
      { upsert: true },
    );
  }

  function requireUserId(userId) {
    if (typeof userId !== 'string' || userId.length === 0) {
      throw new Error('ingest: userId is mandatory as the first argument');
    }
    return userId;
  }

  // ── readConversations ──────────────────────────────────────────────────────

  /**
   * readConversations({ userId, since?, limit?, usePointers? })
   *   -> normalized turns [{ role, content, createdAt, conversationId }]
   *
   * Reads the user's conversations from the LibreChat db. With usePointers
   * (default true) each conversation's messages start strictly after its
   * stored pointer: stall-safe and gap-covering, no double-ingest. `since`
   * overrides the pointer with a fixed cutoff (re-ingestion window).
   * Pointers are NOT advanced here; call advancePointers() after a successful
   * run (the caller decides when "successful" is).
   */
  async function readConversations(opts = {}) {
    const userId = requireUserId(opts.userId);
    await connect();
    const usePointers = opts.usePointers !== false;
    const since = opts.since instanceof Date ? opts.since : null;
    const maxConvos = Number.isFinite(opts.limit) ? opts.limit : limit;

    const convos = await libDb()
      .collection(convCollName)
      .find({ user: userId, isArchived: { $ne: true } })
      .sort({ updatedAt: -1 })
      .limit(maxConvos)
      .toArray();

    const turns = [];
    for (const convo of convos) {
      const convId = convo.conversationId;
      let cutoff = since;
      if (!cutoff && usePointers) {
        cutoff = await getPointer(userId, convId);
      }
      const msgQuery = { conversationId: convId };
      if (cutoff) msgQuery.createdAt = { $gt: cutoff };

      const msgs = await libDb()
        .collection(msgCollName)
        .find(msgQuery)
        .sort({ createdAt: 1 })
        .toArray();

      for (const m of msgs) {
        const content = messageText(m);
        if (!content) continue; // empty message: nothing to normalize
        turns.push({
          role: m.isCreatedByUser ? 'user' : 'agent',
          content,
          createdAt: m.createdAt,
          conversationId: convId,
        });
      }
    }
    return turns;
  }

  /**
   * advancePointers(userId, turns) — after a SUCCESSFUL run, advance each
   * touched conversation's pointer to its latest ingested createdAt.
   * Stall-safety lives here: a crashed run never calls this, so the next run
   * re-reads from the old pointer and covers the gap.
   */
  async function advancePointers(userId, turns) {
    requireUserId(userId);
    const latest = new Map();
    for (const t of turns) {
      const cur = latest.get(t.conversationId);
      if (!cur || t.createdAt > cur) latest.set(t.conversationId, t.createdAt);
    }
    for (const [convId, ts] of latest) {
      await setPointer(userId, convId, ts);
    }
  }

  // ── proposeLessons ─────────────────────────────────────────────────────────

  /**
   * proposeLessons({ modelLayer, userId, conversations, promptHash? })
   *   -> [{ batch: IngestionBatch, reason: string|null }]
   *
   * Groups the normalized turns by conversationId, applies the deterministic
   * signal filter, shapes the transcript deterministically, and passes it
   * through the model layer's extraction tier (C5).
   *
   * Zero-LLM (no transport on the layer): the conversation still yields a
   * contract-valid batch, but with ZERO proposals and a reason code
   * ('zero-llm-no-transport'). Honest default: no transport, no proposals.
   *
   * promptHash (MM-58, OPTIONAL): the per-user 'memory-extraction' prompt
   * identity, passed through to modelLayer.call so it joins the memo key
   * (core/model.js memoKey). Same discipline as the BE-2 passes
   * (ingest-passes.js) and rebuild.js: an edited extraction prompt must
   * rotate the memo key and invalidate cached verdicts. Absent => the key is
   * byte-identical to the pre-MM-58 construction (backward compatible).
   *
   * mm161fContext (MM-161f, OPTIONAL): the existing-entity prompt section
   * (entity-context.js formatEntityContext output), appended to the shaped
   * transcript at the call site. Per-conversation data: it joins the memo
   * key through the shaped input, never through the promptHash. Absent =>
   * the input is byte-identical to the pre-MM-161f construction.
   *
   * With a transport: the verdict's proposals are mapped to contract-shaped
   * proposed rows, verification_status 'unverified' until attested.
   *
   * Every returned batch validates against ingestion-batch.schema.json before
   * it leaves this function. The adapter never writes: persistence is the
   * caller's job via store.appendRow.
   */
  async function proposeLessons(opts = {}) {
    const { modelLayer, userId, conversations, promptHash, mm161fContext } = opts;
    if (!modelLayer || typeof modelLayer.call !== 'function') {
      throw new Error('proposeLessons: modelLayer with a call() method is required');
    }
    requireUserId(userId);
    if (!Array.isArray(conversations)) {
      throw new Error('proposeLessons: conversations must be an array');
    }

    // Group by conversationId, preserving chronological order.
    const groups = new Map();
    for (const t of conversations) {
      if (!groups.has(t.conversationId)) groups.set(t.conversationId, []);
      groups.get(t.conversationId).push(t);
    }

    const out = [];
    for (const [convId, rawTurns] of groups) {
      // MM-101: per-turn hygiene BEFORE the signal filter and the shaping:
      // paste turns and over-cap turns carry their omission marker from here
      // on (filter, model input and batch turns all see cleaned text).
      const turns = rawTurns.map((t) => ({
        ...t,
        content: hygiene.cleanTurn(t.content, hygieneOpts),
      }));
      const filter = signalFilter(turns, hygieneOpts);
      if (filter.skip) continue; // deterministic skip: no model call, no batch

      const firstTs =
        turns[0].createdAt instanceof Date ? turns[0].createdAt : new Date(turns[0].createdAt);
      const date = firstTs.toISOString().split('T')[0];

      // Deterministic shaping: one line per turn, role-tagged.
      const shaped = turns
        .map(
          (t) =>
            `[${t.role === 'user' ? 'User' : 'Agent'}]: ${String(t.content).replace(/\s+/g, ' ').trim()}`,
        )
        .join('\n');

      const batch = {
        batch_id: batchId(convId, date),
        source: { harness: 'librechat-ingest', conversation_id: convId, date },
        turns: turns.map((t) => ({
          role: t.role === 'user' ? 'user' : 'agent',
          text: String(t.content),
          at: (t.createdAt instanceof Date ? t.createdAt : new Date(t.createdAt)).toISOString(),
        })),
        proposals: [],
        verification: { quote_verified: false, verifier: 'none' },
        // MM-149: the transport's quality gate drops clear mid-sentence cuts
        // inside normalizeItems and reports WHY on the verdict (additive).
        // The batch carries the reasons so the ingestion loop can record
        // them in the run summary; the batch schema allows extra top-level
        // properties (additionalProperties is false only on nested objects).
        gate_reasons: [],
      };

      // MM-161f: the existing-entity section (design §4.6) rides as a
      // SEPARATE request field, NOT inside the memo-keyed input. The memo key
      // is (tier + shaped input + promptHash); a replay of the same
      // transcript must serve the memo hit (the D6 contract test-ingest-loop
      // locks: zero calls on replay). The catalogue is per-conversation
      // context that only affects calls that are NOT memo hits, so the
      // transport appends it to the user message at the WIRE level. Empty
      // context => the wire message is byte-identical to the pre-MM-161f
      // construction.
      const { verdict } = await modelLayer.call('extraction', {
        input: shaped,
        userId,
        promptHash,
        mm161fContext: mm161fContext || '',
      });

      let reason = null;
      if (verdict && verdict.disabled) {
        // Zero-LLM mode: honest empty batch.
        reason = verdict.reason || 'zero-llm-no-transport';
      } else if (verdict && verdict.skipped) {
        reason = verdict.reason || 'signal-filter-skipped';
      } else if (verdict && Array.isArray(verdict.proposals)) {
        batch.proposals = verdict.proposals.map((p) => mapProposal(p)).filter(Boolean);
        if (batch.proposals.length === 0) reason = 'no-proposals-returned';
        // MM-149: surface the gate's drop reasons (same honesty discipline
        // as the personal section's malformed:* reasons).
        if (Array.isArray(verdict.reasons)) batch.gate_reasons = verdict.reasons;
      } else {
        reason = 'no-verdict';
      }

      const errors = validateBatch(batch);
      if (errors.length) {
        throw new Error(
          `proposeLessons: batch for ${convId} failed contract validation: ${errors.join('; ')}`,
        );
      }
      out.push({ batch, reason });
    }
    return out;
  }

  /** Map one transport proposal to the contract Proposal shape (§5.6). */
  function mapProposal(p) {
    if (typeof p === 'string') {
      return p.trim() ? { lesson: p.trim(), verification_status: 'unverified' } : null;
    }
    if (!p || typeof p.lesson !== 'string' || !p.lesson.trim()) return null;
    const proposal = { lesson: p.lesson.trim(), verification_status: 'unverified' };
    if (typeof p.quote === 'string' && p.quote) proposal.quote = p.quote;
    if (p.provenance && typeof p.provenance === 'object' && p.provenance.type) {
      proposal.provenance = { type: p.provenance.type };
      // Invariant (§5.6): unproven sources are never attested at ingestion.
      proposal.provenance.type =
        proposal.provenance.type === 'attested' ? 'inferred' : proposal.provenance.type;
    }
    if (
      p.entity_hint &&
      typeof p.entity_hint === 'object' &&
      p.entity_hint.name &&
      p.entity_hint.type &&
      p.entity_hint.scope
    ) {
      proposal.entity_hint = {
        name: p.entity_hint.name,
        type: p.entity_hint.type,
        scope: p.entity_hint.scope,
      };
      if (typeof p.entity_hint.subject === 'string')
        proposal.entity_hint.subject = p.entity_hint.subject;
      // MM-161f: the entity's slug/applies_when/keywords ride additively so
      // the exact-slug reuse (the transport's MM-161 flattening and the
      // original's entity output) survives the adapter boundary. Absent =>
      // the pre-MM-161f hint shape, byte-identical.
      if (typeof p.entity_hint.slug === 'string' && p.entity_hint.slug.trim())
        proposal.entity_hint.slug = p.entity_hint.slug.trim();
      if (typeof p.entity_hint.applies_when === 'string' && p.entity_hint.applies_when.trim())
        proposal.entity_hint.applies_when = p.entity_hint.applies_when.trim();
      if (Array.isArray(p.entity_hint.keywords)) {
        const kw = p.entity_hint.keywords.filter((k) => typeof k === 'string' && k.trim());
        if (kw.length) proposal.entity_hint.keywords = kw;
      }
    }
    return proposal;
  }

  return {
    connect,
    close,
    initState,
    getPointer,
    setPointer,
    readConversations,
    advancePointers,
    proposeLessons,
    listUserIds, // MM-45 (BE-7): the rebuild endpoint's scope:"all" needs it
    // Exposed for tests:
    _signalFilter: signalFilter,
    _cleanedUserChars: (turns) => hygiene.cleanedUserChars(turns, hygieneOpts),
    _messageText: messageText,
    _validateBatch: validateBatch,
    _batchId: batchId,
  };
}

module.exports = { createIngestAdapter, resolveDriverPath }; // resolveDriverPath re-exported for back-compat (n1: single source in store.js)
