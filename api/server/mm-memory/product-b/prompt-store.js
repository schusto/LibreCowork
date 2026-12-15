// prompt-store.js — per-user prompt store for the MM memory module
// (MM card BE-1 / MM-38).
//
// Collection mm_prompts. Every row is an append-only prompt REVISION:
//   { userId, slot, text, validFrom (ISO), seq, createdBy: 'seed'|'admin'|'user' }
// "Current effective prompt" for (userId, slot) = the revision with the
// highest seq whose validFrom is at or before now. There is no update or
// delete path anywhere: a correction is a NEW revision.
//
// userId discipline (binding, mirrors product-b/store.js): every public
// method takes userId as its mandatory first argument; any operation without
// a non-empty string userId throws before touching the database.
//
// Lazy seed: on the first READ for a user, every slot is seeded from
// the generic admin defaults (product-b/admin-defaults.js) — one row per
// slot for that user, written at that point only. Enabling the module writes nothing
// up front. The seed is idempotent under concurrent first access: a unique
// index on {userId, slot, seq} makes the losing insert fail with E11000,
// which is swallowed (the winner's row stands).
//
// Admin mode: `adminEditable` comes from injected config
// (memory.mm.prompts.adminEditable, default false), exactly like
// coexistence.js takes its config. In read-only mode getCurrentPrompt
// returns the default text and any write throws. In editable mode writes
// append revisions and getCurrentPrompt returns the latest.
//
// promptHash(userId, slot) = sha256 hex of the effective text. This is what
// the model layer keys its verdict memo on (core/model.js call({promptHash})).
'use strict';

const crypto = require('crypto');

const COLLECTION = 'mm_prompts';
const CREATED_BY = Object.freeze(['seed', 'admin', 'user']);

// ── driver resolution (reused from store.js; no npm installs) ───────────────
const { resolveDriverPath } = require('./store.js');
const { ADMIN_DEFAULT_PROMPTS, SLOTS, _defaultFor, loadDefaults } = require('./admin-defaults.js');

// ── scoping guard (same shape as store.js) ──────────────────────────────────

function requireUserId(userId) {
  if (typeof userId !== 'string' || userId.length === 0) {
    throw new Error(
      'prompt-store: userId is mandatory as the first argument; ' +
        'a query without userId must never reach the database (mm-product-b §4).',
    );
  }
  return userId;
}

function requireSlot(slot) {
  if (
    typeof slot !== 'string' ||
    !Object.prototype.hasOwnProperty.call(ADMIN_DEFAULT_PROMPTS, slot)
  ) {
    throw new Error(`prompt-store: unknown prompt slot "${slot}" (known: ${SLOTS.join(', ')})`);
  }
  return slot;
}

// ── store factory ───────────────────────────────────────────────────────────

/**
 * createPromptStore({ mongoClient?, connectionString?, dbName?, adminEditable?, config? })
 *   - mongoClient / connectionString / dbName: as store.js (client injection
 *     for tests, owned connection otherwise).
 *   - adminEditable: boolean, default false. Also accepted nested as
 *     config.adminEditable (the memory.mm.prompts.adminEditable shape).
 *   - now: () => Date, injectable clock (tests).
 */
function createPromptStore(opts) {
  const options = opts || {};
  const config = options.config || {};
  const dbName = options.dbName;
  if (typeof dbName !== 'string' || dbName.length === 0) {
    throw new Error('prompt-store: dbName is required');
  }
  const adminEditable = options.adminEditable === true || config.adminEditable === true;
  const now = typeof options.now === 'function' ? options.now : () => new Date();
  // BE-6 default-prompt precedence: a deployment config may carry
  // `defaults: { memory-extraction, agent-improvement, personal-learning }`
  // strings (the memory.mm.prompts section of librechat.yaml, plumbed through
  // by routes/mm-memory.js). A non-empty override WINS over the shipped file
  // default for that slot; absent/empty falls to the file. User overrides
  // stay in Mongo (appended revisions); this only changes where the seeded
  // first revision and the no-revision fallback come from.
  // promptsDir is injectable for tests (the shipped default lives in
  // product-b/prompts/, resolved relative to admin-defaults.js).
  const effectiveDefaults = loadDefaults({
    promptsDir: options.promptsDir,
    overrides: config.defaults || {},
  });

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

  function collection() {
    return client().db(dbName).collection(COLLECTION);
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

  /** Create the unique index. Idempotent; call once at startup. */
  async function init() {
    await connect();
    await collection().createIndexes([
      // The seed's concurrency guard: two concurrent first reads race, one
      // insert wins per (userId, slot, seq), the loser gets E11000 and
      // re-reads the winner.
      { key: { userId: 1, slot: 1, seq: 1 }, name: 'userId_slot_seq_unique', unique: true },
      { key: { userId: 1, slot: 1, validFrom: -1 }, name: 'userId_slot_validFrom' },
    ]);
  }

  function strip(doc) {
    const out = Object.assign({}, doc);
    delete out._id;
    return out;
  }

  // ── seeding ───────────────────────────────────────────────────────────────

  /**
   * seedIfAbsent(userId) — lazy per-user seed. Inserts the default revisions
   * (seq 0, createdBy 'seed') for every slot if the user has none yet.
   * Idempotent under concurrency: E11000 on any slot means another reader
   * won the race; the existing rows stand and are returned.
   */
  async function seedIfAbsent(userId) {
    const col = collection();
    // Per-slot existence check, not one user-wide check: a partial seed (a
    // crashed or interleaved first read) must be completed, and the unique
    // index keeps the completion race-free.
    const existing = await col.find({ userId }).toArray();
    const seededSlots = new Set(existing.map((d) => d.slot));
    if (seededSlots.size >= SLOTS.length) return existing.map(strip);
    const stamped = now().toISOString();
    for (const slot of SLOTS) {
      if (seededSlots.has(slot)) continue;
      const doc = {
        userId,
        slot,
        text: effectiveDefaults[slot],
        validFrom: stamped,
        seq: 0,
        createdBy: 'seed',
      };
      try {
        await col.insertOne(doc);
      } catch (e) {
        if (e && e.code === 11000) continue; // concurrent seeder won; its row stands
        throw e;
      }
    }
    return (await col.find({ userId }).toArray()).map(strip);
  }

  // ── revision reads ────────────────────────────────────────────────────────

  /** All revisions for (userId, slot), oldest first (seq order). */
  async function revisionsFor(userId, slot) {
    requireUserId(userId);
    requireSlot(slot);
    await seedIfAbsent(userId);
    const docs = await collection().find({ userId, slot }).sort({ seq: 1 }).toArray();
    return docs.map(strip);
  }

  /**
   * currentRevision(userId, slot) — the revision with the highest seq whose
   * validFrom is at or before now. Null when every revision is future-dated.
   */
  async function currentRevision(userId, slot) {
    const revs = await revisionsFor(userId, slot);
    const ts = now().getTime();
    let best = null;
    for (const r of revs) {
      const t = Date.parse(r.validFrom);
      if (Number.isNaN(t) || t > ts) continue;
      if (!best || r.seq > best.seq) best = r;
    }
    return best;
  }

  // ── public surface ────────────────────────────────────────────────────────

  /**
   * listSlots(userId) — every slot with its current effective prompt.
   * Returns [{ slot, text, source: 'default'|'revision', createdBy, validFrom }].
   * In read-only mode every entry resolves to the default text.
   */
  async function listSlots(userId) {
    requireUserId(userId);
    const out = [];
    for (const slot of SLOTS) {
      out.push(await resolveEffective(userId, slot));
    }
    return out;
  }

  /**
   * resolveEffective(userId, slot) — internal shared resolution.
   * Read-only mode: the default text (revisions cannot override).
   * Editable mode: the latest effective revision, or the default when none
   * is effective yet.
   */
  async function resolveEffective(userId, slot) {
    requireSlot(slot);
    if (!adminEditable) {
      // Seed anyway: the lazy seed fires on the first READ regardless of
      // mode, so a read-only deployment still materialises the user's
      // default rows (the rows ARE the defaults; reads stay consistent).
      await seedIfAbsent(userId);
      return {
        slot,
        text: effectiveDefaults[slot],
        source: 'default',
        createdBy: 'default',
        validFrom: null,
      };
    }
    const rev = await currentRevision(userId, slot);
    // A stored seed revision (createdBy 'seed') IS the default text; it is
    // reported as source 'default' so the surface reads uniformly across
    // modes. Only admin/user revisions count as overrides.
    if (rev && rev.createdBy !== 'seed') {
      return {
        slot,
        text: rev.text,
        source: 'revision',
        createdBy: rev.createdBy,
        validFrom: rev.validFrom,
      };
    }
    return {
      slot,
      text: effectiveDefaults[slot],
      source: 'default',
      createdBy: 'default',
      validFrom: null,
    };
  }

  /** getCurrentPrompt(userId, slot) — the current effective prompt entry. */
  async function getCurrentPrompt(userId, slot) {
    requireUserId(userId);
    return resolveEffective(userId, slot);
  }

  /**
   * getEffectiveText(userId, slot) — the effective TEXT (same resolution as
   * getCurrentPrompt; resolves the default when no revisions exist).
   */
  async function getEffectiveText(userId, slot) {
    requireUserId(userId);
    const entry = await resolveEffective(userId, slot);
    return entry.text;
  }

  /** getHistory(userId, slot) — the full revision trail, oldest first. */
  async function getHistory(userId, slot) {
    requireUserId(userId);
    return revisionsFor(userId, slot);
  }

  /**
   * appendRevision(userId, slot, text, createdBy, { validFrom? }) —
   * the ONLY write path. Appends a new revision; never updates or deletes.
   * Throws in read-only mode (adminEditable=false). validFrom defaults to
   * now; a future validFrom means the revision is not current yet.
   */
  async function appendRevision(userId, slot, text, createdBy, opts) {
    requireUserId(userId);
    requireSlot(slot);
    if (!adminEditable) {
      throw new Error(
        'prompt-store: prompt revisions are read-only in this deployment ' +
          '(memory.mm.prompts.adminEditable is false); no revision can be appended.',
      );
    }
    if (typeof text !== 'string' || text.trim().length === 0) {
      throw new Error('prompt-store: revision text must be a non-empty string');
    }
    if (!CREATED_BY.includes(createdBy)) {
      throw new Error(
        `prompt-store: createdBy must be one of ${CREATED_BY.join(', ')} (got ${JSON.stringify(createdBy)})`,
      );
    }
    const o = opts || {};
    let validFrom;
    if (o.validFrom !== undefined) {
      const t = Date.parse(o.validFrom);
      if (Number.isNaN(t)) throw new Error('prompt-store: validFrom must be a parseable date');
      validFrom = new Date(t).toISOString();
    } else {
      validFrom = now().toISOString();
    }
    await seedIfAbsent(userId); // seq space must exist before appending
    const col = collection();
    const latest = await col.find({ userId, slot }).sort({ seq: -1 }).limit(1).toArray();
    const nextSeq = latest.length ? latest[0].seq + 1 : 1;
    const doc = { userId, slot, text, validFrom, seq: nextSeq, createdBy };
    await col.insertOne(doc);
    return strip(doc);
  }

  /**
   * promptHash(userId, slot) — sha256 hex of the effective text. The model
   * layer keys its verdict memo on this: unchanged prompt => same key =>
   * cache hit; changed prompt => miss.
   */
  async function promptHash(userId, slot) {
    requireUserId(userId);
    const text = await getEffectiveText(userId, slot);
    return crypto.createHash('sha256').update(text).digest('hex');
  }

  return {
    dbName,
    COLLECTION,
    adminEditable,
    connect,
    close,
    init,
    listSlots,
    getCurrentPrompt,
    getEffectiveText,
    getHistory,
    appendRevision,
    promptHash,
  };
}

module.exports = { createPromptStore, COLLECTION, SLOTS };
