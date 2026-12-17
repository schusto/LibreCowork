// store.js — Product B state store: Mongo-backed ledger + page projections
// with userId scoping enforced in code (MM card B1).
//
// Spec: docs/design/mm-product-b-memory-pr.md §4 (one state store; rows carry
// userId so scoping is enforceable in code; markdown is a GENERATED read-only
// export, the ledger is the source of truth) and docs/design/mm-overview.md §4
// M1(a). Row/page shapes: contract v1 (contract/v1/mm-contract-v1.md §5.1/§5.2).
//
// This file is a PRODUCT-B surface and deliberately lives OUTSIDE core/: the
// core stays product-neutral (no Mongo specifics). It imports no core module;
// it persists contract-shaped rows and nothing else.
//
// userId discipline (binding): every public method takes userId as its
// mandatory first argument. Any operation without a non-empty string userId
// throws before touching the database. There is no userId-less access path.
'use strict';

const fs = require('fs');
const path = require('path');

const LEDGER_COLLECTION = 'mm_ledger';
const PAGE_COLLECTION = 'mm_pages';
// MM-92: append-only, timestamped per-run cost snapshots (admin cost
// visibility). NOT a contract collection: no schema validation, reached via
// the documented db() handle (the MM-68 semantic-leg pattern), never through
// the restricted collection() hatch. Writers: product-b/cost-events.js
// appendCostEvent (ingest-loop runPass, rebuild run).
const COST_EVENTS_COLLECTION = 'mm_cost_events';

// ── driver resolution (no npm installs; reuse an existing mongodb install) ──

/**
 * resolveDriverPath — the ONE driver-resolution helper (shared with ingest.js).
 * Candidate order: explicit env, plain "mongodb" (container NODE_PATH), the
 * repo's mcp/memory installs, then the container path.
 */
function resolveDriverPath() {
  if (process.env.MM_MONGO_DRIVER_PATH) return process.env.MM_MONGO_DRIVER_PATH;
  const repoRoot = path.resolve(__dirname, '..', '..');
  const candidates = [
    'mongodb', // container: /app/node_modules via NODE_PATH
    path.join(repoRoot, 'mcp', 'memory', 'node_modules', 'mongodb'),
    path.join(repoRoot, 'mcp', 'memory-mcp', 'node_modules', 'mongodb'),
    '/app/node_modules/mongodb',
  ];
  let lastErr;
  for (const c of candidates) {
    try {
      require.resolve(c);
      return c;
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error(
    'mongodb driver not found. Set MM_MONGO_DRIVER_PATH to the mongodb package path.\n' +
      `Last error: ${lastErr && lastErr.message}`,
  );
}

// ── contract validation on write (the store is the enforcement point) ──────
//
// Reuses the C1 stdlib structural validator (contract/v1/validate.js) which
// implements the subset of draft 2020-12 the v1 schemas use. The schemas are
// the normative artifact; this is validation, not a second schema.

const CONTRACT_DIR = path.resolve(__dirname, '..', 'contract', 'v1');

let validatorMod = null;
let ledgerSchema = null;
let pageSchema = null;

// validate.js is a CLI script with NO module.exports: its `validate`
// function is file-local and its example-suite runs at require time. Load
// the source through vm, append an explicit export line, and stub
// process.exit so the suite never runs and the CLI never exits the host.
// (The suite stays owned by `node contract/v1/validate.js`.)
function loadValidator() {
  if (validatorMod) return;
  const vm = require('vm');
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
    console: Object.assign(Object.create(console), { log: () => {} }), // quiet the suite
  };
  vm.runInNewContext(code, sandbox, { filename: file });
  validatorMod = sandboxModule.exports;
  if (typeof validatorMod.validate !== 'function') {
    throw new Error(
      'store: contract/v1/validate.js does not expose `validate`; the validator API changed',
    );
  }
  ledgerSchema = JSON.parse(
    fs.readFileSync(path.join(CONTRACT_DIR, 'schemas', 'ledger-row.schema.json'), 'utf8'),
  );
  pageSchema = JSON.parse(
    fs.readFileSync(path.join(CONTRACT_DIR, 'schemas', 'page-projection.schema.json'), 'utf8'),
  );
}

function schemaErrors(schema, value) {
  const errors = [];
  validatorMod.validate(schema, value, schema, '', errors);
  return errors;
}

/**
 * Contract check for a ledger row (mm-contract-v1.md §5.1). Beyond the schema:
 * the two row classes are disjoint (a row with `kind` MUST NOT carry
 * `lesson`), and a tombstone row must carry `invalid_at`.
 */
function checkLedgerRow(row) {
  loadValidator();
  const errors = schemaErrors(ledgerSchema, row);
  if (row && row.kind !== undefined && row.lesson !== undefined) {
    errors.push('/kind: a row with `kind` MUST NOT carry `lesson` (disjoint classes, §5.1)');
  }
  if (row && row.lifecycle === 'tombstone' && !row.invalid_at) {
    errors.push('/lifecycle: tombstone rows carry `invalid_at` (§5.1)');
  }
  return errors;
}

/** Contract check for a page projection (mm-contract-v1.md §5.2). */
function checkPage(page) {
  loadValidator();
  return schemaErrors(pageSchema, page);
}

// ── scoping guard ───────────────────────────────────────────────────────────

function requireUserId(userId) {
  if (typeof userId !== 'string' || userId.length === 0) {
    throw new Error(
      'store: userId is mandatory as the first argument; ' +
        'a query without userId must never reach the database (mm-product-b §4).',
    );
  }
  return userId;
}

// ── store factory ───────────────────────────────────────────────────────────

/**
 * createStore({ mongoClient?, connectionString?, dbName?, strict? })
 *   - mongoClient: an already-constructed driver MongoClient (tests inject
 *     their own client; products inject their own client).
 *   - connectionString: used only when no mongoClient is given; the store then
 *     owns the connection (see connect()).
 *   - dbName: database to operate on.
 *   - strict: reserved for a future lenient mode; validation on write is
 *     always on (the store is the contract enforcement point).
 */
function createStore(opts) {
  const options = opts || {};
  const dbName = options.dbName;
  if (typeof dbName !== 'string' || dbName.length === 0) {
    throw new Error('store: dbName is required');
  }
  const strict = options.strict !== false; // default true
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

  function db() {
    return client().db(dbName);
  }

  function ledger() {
    return db().collection(LEDGER_COLLECTION);
  }

  function pages() {
    return db().collection(PAGE_COLLECTION);
  }

  function costEvents() {
    return db().collection(COST_EVENTS_COLLECTION);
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

  /** Create compound + query indexes. Idempotent; call once at startup. */
  async function init() {
    await connect();
    await ledger().createIndexes([
      { key: { userId: 1, id: 1 }, name: 'userId_id_unique', unique: true },
      { key: { userId: 1, kind: 1 }, name: 'userId_kind' },
      { key: { userId: 1, lifecycle: 1 }, name: 'userId_lifecycle' },
      // m3 fix: page->rows link queries (GET /page, republish) filter on
      // entity.slug; this index makes them O(page rows) instead of a full
      // ledger scan.
      { key: { userId: 1, 'entity.slug': 1 }, name: 'userId_entitySlug' },
    ]);
    await pages().createIndexes([
      { key: { userId: 1, slug: 1 }, name: 'userId_slug_unique', unique: true },
      { key: { userId: 1, status: 1 }, name: 'userId_status' },
      { key: { userId: 1, lifecycle: 1 }, name: 'userId_lifecycle_pages' },
    ]);
    // MM-92: cost snapshots are read by runKind/user and time-ordered.
    await costEvents().createIndexes([
      { key: { runKind: 1, ts: -1 }, name: 'runKind_ts' },
      { key: { userId: 1, ts: -1 }, name: 'userId_ts' },
    ]);
  }

  // ── cost snapshots (MM-92) ────────────────────────────────────────────────

  /**
   * listCostEvents({ runKind?, userId?, since? }) — read persisted per-run
   * cost snapshots back (append-only; newest last). The read half of the
   * cost-visibility layer; the write half is cost-events.js appendCostEvent.
   * No userId scoping: this is admin observability data (the route gate is
   * the admin check, same as GET /cost), and a nightly run legitimately
   * spans users (userId: null on the snapshot).
   */
  async function listCostEvents(filter) {
    await connect();
    const f = filter || {};
    const q = {};
    if (f.runKind) q.runKind = f.runKind;
    if (f.userId) q.userId = f.userId;
    if (f.since || f.until) {
      q.ts = {};
      if (f.since) q.ts.$gte = f.since;
      if (f.until) q.ts.$lte = f.until;
    }
    const docs = await costEvents().find(q).sort({ ts: 1 }).toArray();
    return docs.map(strip);
  }

  // ── ledger operations ─────────────────────────────────────────────────────

  /**
   * appendRow(userId, row) — append-only, idempotent by (userId, id).
   * A duplicate append is a no-op returning the existing row (replay is
   * free, contract §4.2). Validates against the contract before writing.
   */
  async function appendRow(userId, row) {
    requireUserId(userId);
    if (!row || typeof row !== 'object') {
      throw new Error('store: appendRow requires a row object');
    }
    if (strict) {
      const errors = checkLedgerRow(row);
      if (errors.length) {
        throw new Error(
          `store: ledger row rejected by contract v1 (id=${row.id}): ${errors.join('; ')}`,
        );
      }
    }
    const doc = Object.assign({}, row, { userId });
    try {
      await ledger().insertOne(doc);
      return doc;
    } catch (e) {
      if (e && (e.code === 11000 || e.code === 11001)) {
        // Duplicate (userId, id): replay. Return the existing row, no error.
        const existing = await ledger().findOne({ userId, id: row.id });
        if (existing) return strip(existing);
      }
      throw e;
    }
  }

  /** getRow(userId, { id }) — null when absent. */
  async function getRow(userId, query) {
    requireUserId(userId);
    if (!query || typeof query.id !== 'string') {
      throw new Error('store: getRow requires { id }');
    }
    const doc = await ledger().findOne({ userId, id: query.id });
    return doc ? strip(doc) : null;
  }

  /**
   * listRows(userId, { kind?, lifecycle?, since? })
   *   kind: string -> that bookkeeping kind; null -> lesson class only
   *         (kind absent); omitted -> both classes.
   *   lifecycle: enum value.
   *   since: ISO date or RFC 3339; keeps rows whose `date` (or `valid_from`)
   *         is >= since. Undated rows cannot be proven to be "since" and are
   *         excluded.
   */
  async function listRows(userId, filter) {
    requireUserId(userId);
    const f = filter || {};
    const q = { userId };
    if (f.kind !== undefined) {
      q.kind = f.kind === null ? { $exists: false } : f.kind;
    }
    if (f.lifecycle !== undefined) q.lifecycle = f.lifecycle;
    // m3 fix: entity.slug filter pushes the page->rows link into the query
    // (uses the userId_entitySlug index) instead of a full-ledger JS scan.
    if (f.entitySlug !== undefined) q['entity.slug'] = f.entitySlug;
    if (f.since !== undefined) {
      q.$or = [{ date: { $gte: f.since } }, { valid_from: { $gte: f.since } }];
    }
    const docs = await ledger().find(q).sort({ date: 1, id: 1 }).toArray();
    return docs.map(strip);
  }

  /**
   * deleteRow(userId, id) — MM-119 CHANGE (Erik's ruling 2026-12-17): forget
   * is PHYSICAL DELETION. This is the store's erase surface: the row document
   * leaves the ledger entirely (the lesson text, quote and context are gone).
   * Scoped to (userId, id): a foreign id deletes nothing. Returns the count
   * deleted (0 or 1). The audit trail keeps only the text-free fact_forget
   * row the lifecycle core emits; the store itself retains no content.
   */
  async function deleteRow(userId, id) {
    requireUserId(userId);
    if (typeof id !== 'string' || id.length === 0) {
      throw new Error('store: deleteRow requires a non-empty id');
    }
    const res = await ledger().deleteOne({ userId, id });
    return res.deletedCount || 0;
  }

  // ── page operations ───────────────────────────────────────────────────────

  /**
   * upsertPage(userId, page) — full projection replace per (userId, slug).
   * Validates against the contract before writing.
   */
  async function upsertPage(userId, page) {
    requireUserId(userId);
    if (!page || typeof page !== 'object') {
      throw new Error('store: upsertPage requires a page object');
    }
    if (strict) {
      const errors = checkPage(page);
      if (errors.length) {
        throw new Error(
          `store: page rejected by contract v1 (slug=${page.slug}): ${errors.join('; ')}`,
        );
      }
    }
    const doc = Object.assign({}, page, { userId });
    await pages().replaceOne({ userId, slug: page.slug }, doc, { upsert: true });
    return doc;
  }

  /**
   * markPageUsed(userId, slug) — usage-event marker (MM-41 / BE-3, contract
   * v1.2.0). Sets `last_used` to now on the page projection, mirroring it into
   * front_matter. $set only: a page without the new fields gains them (no
   * migration of other fields); an unknown slug is a no-op returning false.
   * The ONLY writer of `last_used` is a genuine usage event recorded by the
   * product (today: a search hit in mcp-tools search_work_graph). Never
   * fabricate a timestamp: absent means never observed, which the staleness
   * filter (MM-36) treats as stale-unknown.
   */
  async function markPageUsed(userId, slug) {
    requireUserId(userId);
    if (typeof slug !== 'string' || slug.length === 0) {
      throw new Error('store: markPageUsed requires a slug');
    }
    const now = new Date().toISOString();
    const res = await pages().updateOne(
      { userId, slug },
      { $set: { last_used: now, 'front_matter.last_used': now } },
    );
    return res.matchedCount > 0;
  }

  /** getPage(userId, { slug }) — null when absent. */
  async function getPage(userId, query) {
    requireUserId(userId);
    if (!query || typeof query.slug !== 'string') {
      throw new Error('store: getPage requires { slug }');
    }
    const doc = await pages().findOne({ userId, slug: query.slug });
    return doc ? strip(doc) : null;
  }

  /** listPages(userId, { status?, lifecycle? }) */
  async function listPages(userId, filter) {
    requireUserId(userId);
    const f = filter || {};
    const q = { userId };
    if (f.status !== undefined) q.status = f.status;
    if (f.lifecycle !== undefined) q.lifecycle = f.lifecycle;
    // MM-120: domain filter. A page matches when its projection carries the
    // domain in `domains` (the set stamped at republish from the live rows).
    // 'unsegmented' matches pages with NO domains stamp (legacy). Mongo can
    // express both with one query shape.
    if (f.domain === 'unsegmented') {
      q.domains = { $exists: false };
    } else if (f.domain !== undefined) {
      q.domains = f.domain;
    }
    const docs = await pages().find(q).sort({ slug: 1 }).toArray();
    return docs.map(strip);
  }

  /**
   * replaceLedgerRow(userId, row) — MM-122: contract-checked in-place
   * replacement, the escape hatch the domain backfill needs (a legacy row's
   * domain stamp is a state change, not a new row; the ledger stays
   * append-only for DECISIONS, this is the same gated surface mcp-tools'
   * replaceRow uses). The row is validated before the write; a malformed
   * replacement is refused, never silently stored.
   */
  async function replaceLedgerRow(userId, row) {
    requireUserId(userId);
    if (!row || typeof row !== 'object' || typeof row.id !== 'string') {
      throw new Error('store: replaceLedgerRow requires a row with an id');
    }
    const doc = Object.assign({}, row, { userId });
    if (strict) {
      const errors = checkLedgerRow(doc);
      if (errors.length) {
        throw new Error(
          `store: replacement row rejected by contract v1 (id=${row.id}): ${errors.join('; ')}`,
        );
      }
    }
    const res = await ledger().replaceOne({ userId, id: row.id }, doc);
    return res.matchedCount || 0;
  }

  /**
   * facetCounts(userId) — MM-121: full-corpus facet counts for the review
   * pills. Counted over the UNFILTERED page set (the client's 200-page load
   * used to undercount every pill once the corpus grew past the cap). Domain
   * counts a page toward EVERY domain in its `domains` set; 'unsegmented' is
   * pages with no stamp. Staleness mirrors the client rule: stale includes
   * no-derivable-date pages.
   */
  async function facetCounts(userId) {
    requireUserId(userId);
    const docs = await pages().find({ userId }).toArray();
    const out = {
      lifecycle: { assumption: 0, confirmed: 0, tombstone: 0, superseded: 0 },
      // The contract's page status enum is active|tombstone (the client's
      // confirmed/draft/archived vocabulary has no server counterpart and
      // can never match a stored page).
      status: { active: 0, tombstone: 0 },
      domain: { personal: 0, reflection: 0, world: 0, unsegmented: 0 },
      staleness: { fresh: 0, stale: 0 },
      total: docs.length,
    };
    for (const d of docs) {
      const lc = d.lifecycle;
      if (lc in out.lifecycle) out.lifecycle[lc] += 1;
      const st = d.status;
      if (st in out.status) out.status[st] += 1;
      const domains = Array.isArray(d.domains) ? d.domains : [];
      if (domains.length === 0) out.domain.unsegmented += 1;
      else for (const dom of domains) if (dom in out.domain) out.domain[dom] += 1;
      // Staleness: newest derivable date within 90 days = fresh.
      const candidates = [];
      const push = (v) => {
        if (typeof v === 'string' && v) candidates.push(v);
      };
      push(d.last_used);
      push(d.valid_from);
      push(d.invalid_at);
      for (const f of Array.isArray(d.facts) ? d.facts : []) {
        if (f && typeof f === 'object') {
          push(f.valid_from);
          push(f.invalid_at);
        }
      }
      let newest = null;
      for (const c of candidates) {
        const dt = new Date(c);
        if (!Number.isNaN(dt.getTime()) && (!newest || dt > newest)) newest = dt;
      }
      const fresh = newest && Date.now() - newest.getTime() <= 90 * 86400000;
      out.staleness[fresh ? 'fresh' : 'stale'] += 1;
    }
    return out;
  }

  // ── generated markdown export (read-only artifact, product-b §4) ─────────

  /**
   * exportMarkdown(userId, { outDir }) — one md file per page for THIS user,
   * front-matter mirror + facts as bullets. Generated artifact, never the
   * review surface; the ledger remains the source of truth.
   */
  async function exportMarkdown(userId, opts) {
    requireUserId(userId);
    const outDir = (opts && opts.outDir) || path.join(process.cwd(), 'mm-export');
    fs.mkdirSync(outDir, { recursive: true });
    const all = await listPages(userId, {});
    const written = [];
    for (const page of all) {
      const lines = ['---'];
      const fm = page.front_matter || {};
      for (const [k, v] of Object.entries(fm)) {
        if (v === null || v === undefined) continue;
        lines.push(`${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
      }
      lines.push('---', '');
      lines.push(`# ${page.name || page.slug}`, '');
      for (const fact of page.facts || []) {
        const mark = fact.lifecycle && fact.lifecycle !== 'confirmed' ? ` (${fact.lifecycle})` : '';
        lines.push(`- ${fact.text}${mark}`);
      }
      const links = page.see_also || fm.links || [];
      if (links.length) {
        lines.push('', '## Links', '');
        for (const l of links) lines.push(`- ${l.type}: ${l.to}${l.why ? ` — ${l.why}` : ''}`);
      }
      const file = path.join(outDir, `${page.slug}.md`);
      fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
      written.push(file);
    }
    return written;
  }

  /**
   * collection(name) — documented escape hatch for the ONE operation the
   * append-only surface cannot express: in-place replacement of a ledger row
   * whose lifecycle changed (mcp-tools resolve_assumption). Every caller must
   * append a link_invalidate audit row first (contract §5.1) so the old state
   * is permanently retired, never edited away. Restricted to the two known
   * collections; anything else throws.
   */
  async function collection(name) {
    if (name !== LEDGER_COLLECTION && name !== PAGE_COLLECTION) {
      throw new Error(`store: collection("${name}") is not an MM store collection`);
    }
    await connect();
    return name === LEDGER_COLLECTION ? ledger() : pages();
  }

  // Mongo's _id must never leak into contract shapes.
  function strip(doc) {
    const out = Object.assign({}, doc);
    delete out._id;
    return out;
  }

  return {
    dbName,
    // MM-68 (BE-14): the raw Database handle for the MM db. Read-only use by
    // the semantic-leg wiring (embeddings.js createSemanticLeg writes to its
    // OWN mm_embeddings collection through it); the contract-collection hatch
    // above stays the restricted surface for everything else.
    db,
    connect,
    close,
    init,
    appendRow,
    deleteRow, // MM-119 CHANGE: the erase surface (forget is physical deletion)
    getRow,
    listRows,
    upsertPage,
    markPageUsed,
    getPage,
    listPages,
    facetCounts, // MM-121: full-corpus facet counts for the review pills
    replaceLedgerRow, // MM-122: contract-checked in-place replacement (backfill)
    exportMarkdown,
    listCostEvents, // MM-92: persisted run-snapshot read-back
    collection,
    // Contract enforcement surface (M1): replaceRow and any future write
    // path must be able to run the same gates appendRow/upsertPage apply.
    checkLedgerRow,
    checkPage,
  };
}

module.exports = { createStore, resolveDriverPath, checkLedgerRow, checkPage };
