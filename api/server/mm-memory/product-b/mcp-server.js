#!/usr/bin/env node
/**
 * mm-memory-mcp — agent-facing MCP server over the MM memory store (MM-55).
 *
 * Exposes the product-b tool surface (product-b/mcp-tools.js) as MCP tools
 * over a persistent stdio connection, following the reference pattern at
 * mcp/memory/server.js: MCP JSON-RPC over stdio, one JSON object per line,
 * protocolVersion 2024-11-05, capabilities { tools: {} }, handlers for
 * initialize / notifications/initialized / tools/list / tools/call.
 *
 * Transport: MCP JSON-RPC over stdio (one JSON object per line via readline).
 * Deps:      Node stdlib only (readline, path, crypto) plus the module's own
 *            files via relative require. The mongo driver is resolved at
 *            runtime by store.js resolveDriverPath (env MM_MONGO_DRIVER_PATH
 *            or the container NODE_PATH), so this package stays
 *            dependency-free at the npm level.
 *
 * Registration in librechat.yaml:
 *   mcpServers:
 *     mm-memory:
 *       type: stdio
 *       command: node
 *       args:
 *         - /app/api/server/mm-memory/product-b/mcp-server.js
 *       env:
 *         MM_MONGO_URI: mongodb://mongodb:27017   # or MONGO_URI (db path stripped)
 *         MM_USER_ID: ""                          # optional; resolved from the
 *                                                  # host db users collection when unset
 *
 * userId discipline (BINDING, same rule as mcp-tools.js and store.js): the
 * userId is NEVER taken from a tool argument. It is resolved once per process
 * from MM_USER_ID, else from the HOST database's users collection (the
 * MONGO_URI db, not the mm db) ONLY when that collection holds EXACTLY ONE
 * user (MM-80: multi-user hosts fail closed instead of silently picking the
 * first document). When nothing resolves, every tool call returns a clear
 * agent-safe error.
 *
 * Attestation discipline (binding doctrine): store_learning enters an
 * agent-proposed lesson as lifecycle=assumption, provenance.type=inferred —
 * never confirmed, never attested, no `attested` field. A tool that
 * auto-confirms an agent proposal is a defect, not a feature. The user
 * reviews proposals on the memory review page like any ingestion proposal.
 */

'use strict';

const readline = require('readline');
const crypto = require('crypto');
const {
  createResolveTools,
  createConversationTools,
  LOAD_CONVERSATION_INPUT_SCHEMA,
  SEARCH_CONVERSATION_INPUT_SCHEMA,
} = require('./mcp-tools');
// MM-68 (BE-14): the Mongo-native semantic search leg (config-gated, DEFAULT
// OFF; degrades to keyword-only, never throws).
const { createSemanticLeg } = require('./embeddings');
const { createStore, checkLedgerRow } = require('./store');
const { resolveSlug } = require('../core/alias.js'); // MM-67 (BE-13)

// ── store construction (same resolution order as routes/mm-memory.js) ───────

function buildStore() {
  // Connection resolution: MM_MONGO_URI, then the host app's MONGO_URI with
  // any db path stripped (the store appends dbName), then the local default.
  let conn = process.env.MM_MONGO_URI;
  if (!conn && process.env.MONGO_URI) {
    conn = process.env.MONGO_URI.replace(/\/[^/]*\/?$/, '/'); // strip the db path
  }
  const dbName = process.env.MM_DB_NAME || 'mm_memory';
  return createStore({ connectionString: conn, dbName });
}

// ── conversation db resolution (MM-56: read-only over the HOST db) ─────────

/**
 * resolveLibDbName() — the HOST (LibreChat) db name where `conversations`
 * and `messages` live: MM_HOST_DB_NAME, else the db path parsed from the
 * connection URI (same parsing style as resolveUserId's hostDbName logic),
 * else 'LibreChat'.
 */
function resolveLibDbName() {
  if (process.env.MM_HOST_DB_NAME) return process.env.MM_HOST_DB_NAME;
  let conn = process.env.MM_MONGO_URI;
  if (!conn && process.env.MONGO_URI) conn = process.env.MONGO_URI.replace(/\/[^/]*\/?$/, '/');
  conn = conn || 'mongodb://127.0.0.1:27017';
  return (conn.match(/mongodb:\/\/[^/]+\/([^/?]+)/) || [])[1] || 'LibreChat';
}

// Lazy cached client for the conversation db (MM-56). Read-only usage only.
let convDbClientPromise = null;

/**
 * getConvDb(store) -> Promise<Database> — a MongoClient built from the same
 * connection resolution as buildStore (MM_MONGO_URI, else MONGO_URI with the
 * db path stripped, else the local default), connected to resolveLibDbName().
 * Cached per process. Tests inject their own factory via buildTools' third
 * argument instead of calling this.
 */
async function getConvDb(_store) {
  if (!convDbClientPromise) {
    convDbClientPromise = (async () => {
      let conn = process.env.MM_MONGO_URI;
      if (!conn && process.env.MONGO_URI) conn = process.env.MONGO_URI.replace(/\/[^/]*\/?$/, '/');
      conn = conn || 'mongodb://127.0.0.1:27017';
      const { MongoClient } = require(require('./store').resolveDriverPath());
      const client = new MongoClient(conn, { serverSelectionTimeoutMS: 5000 });
      await client.connect();
      return client.db(resolveLibDbName());
    })();
  }
  return convDbClientPromise;
}

// ── userId resolution (never caller-supplied) ───────────────────────────────

let cachedUserId = null;
let userIdResolutionFailed = false;

/**
 * resolveUserId({ store }) -> string | null (cached).
 * 1. MM_USER_ID when set.
 * 2. MM_USER_ID unset: count the HOST db's users collection. EXACTLY ONE
 *    user => that user, logged ONCE to stderr ("single-user host: resolved
 *    user <id>") — the single-user deployment case. To keep this honest and
 *    dependency-free, we connect a small client to the host URI.
 * 3. null — MORE THAN ONE user (MM-80: the old code took the FIRST document
 *    and silently scoped every tool to the wrong user on multi-user hosts;
 *    resolution now FAILS CLOSED, operator advice goes to stderr only) or
 *    ZERO users. Every tool call then errors "memory tools are not available
 *    for this session" (agent-safe: no env var names, no config advice).
 */
async function resolveUserId(opts) {
  if (cachedUserId !== null) return cachedUserId;
  if (userIdResolutionFailed) return null;
  const _o = opts || {};
  if (process.env.MM_USER_ID) {
    cachedUserId = process.env.MM_USER_ID;
    return cachedUserId;
  }
  try {
    const { MongoClient } = require(require('./store').resolveDriverPath());
    let conn = process.env.MM_MONGO_URI;
    if (!conn && process.env.MONGO_URI) conn = process.env.MONGO_URI.replace(/\/[^/]*\/?$/, '/');
    conn = conn || 'mongodb://127.0.0.1:27017';
    // Host db = resolveLibDbName() (MM_HOST_DB_NAME, else the db path on the
    // URI, else 'LibreChat'). The users collection lives in the HOST db, NOT
    // in the mm db. BUG FIX 2026-12-14: the old inline regex defaulted to ''
    // when the URI had no db path (e.g. mongodb://mongodb:27017), causing
    // client.db() to fall through to the 'test' database where no users exist.
    // resolveLibDbName() defaults to 'LibreChat', matching the conversation
    // tools which already use it.
    const hostDbName = resolveLibDbName();
    const client = new MongoClient(conn, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    try {
      const hostDb = client.db(hostDbName);
      // MM-80: count, do NOT take the first document. On a multi-user host
      // the first document is an arbitrary user and every tool would scope
      // to it silently. Exactly one user => single-user deployment, use it.
      // More than one => fail closed (null); the operator-facing advice
      // goes to stderr, which is not agent-visible.
      const count = await hostDb.collection('users').countDocuments();
      if (count === 1) {
        const user = await hostDb.collection('users').findOne({}, { projection: { _id: 1 } });
        if (user && user._id !== undefined && user._id !== null) {
          cachedUserId = String(user._id);
          process.stderr.write(`[mm-memory-mcp] single-user host: resolved user ${cachedUserId}\n`);
          return cachedUserId;
        }
      } else if (count > 1) {
        process.stderr.write(
          `[mm-memory-mcp] ${count} users in the host database: MM_USER_ID must be set on a multi-user host\n`,
        );
      }
    } finally {
      await client.close();
    }
  } catch (e) {
    process.stderr.write(`[mm-memory-mcp] user resolution failed: ${e.message}\n`);
  }
  userIdResolutionFailed = true;
  return null;
}

// ── tool schemas ─────────────────────────────────────────────────────────────

const MM_SEARCH_SCHEMA = {
  type: 'object',
  description:
    "Hybrid search over the user's memory store (work graph + memory pages). " +
    'Token-free, no model call: keyword fusion over the stored rows and page ' +
    'projections, plus contract v1 SearchHit cards. Superseded pages are ' +
    'hidden by default.',
  properties: {
    query: {
      type: 'string',
      minLength: 1,
      description: 'The task or topic to look up, phrased as what you are about to do.',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 10,
      description: 'Maximum number of hits (default: 4, max: 10).',
    },
    score_threshold: {
      type: 'number',
      minimum: 0,
      maximum: 1,
      description: 'Minimum similarity for the semantic leg only (keyword leg is threshold-free).',
    },
    include_superseded: {
      type: 'boolean',
      description: 'Include superseded pages in the main hit list (default false).',
    },
  },
  required: ['query'],
  additionalProperties: false,
};

const MM_READ_PAGE_SCHEMA = {
  type: 'object',
  description:
    'Read one memory page projection: facts, lifecycle state and ledger rows ' +
    'for the page slug. Tombstoned rows are excluded from `rows` unless the ' +
    'page itself is missing (then a not-found error is returned instead).',
  properties: {
    slug: {
      type: 'string',
      minLength: 1,
      description: 'Page slug, e.g. from a search hit.',
    },
  },
  required: ['slug'],
  additionalProperties: false,
};

const MM_LIST_ASSUMPTIONS_SCHEMA = {
  type: 'object',
  description:
    "List the user's pending assumptions (recurrence-grouped). Each entry " +
    'carries its source count and ready_to_promote flag. Read-only; the ids ' +
    'feed resolve_assumption.',
  properties: {
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 200,
      description: 'Maximum rows (default: 50).',
    },
  },
  required: [],
  additionalProperties: false,
};

const MM_RESOLVE_ASSUMPTION_SCHEMA = {
  type: 'object',
  description:
    'Decide an assumption or act on one ledger row. Token-free: the decision ' +
    'is applied deterministically, no model call. confirm: fans out only for ' +
    'IDENTICAL statements (two-source rule / verbatim quote attests). ' +
    'reject / correct / refile / move target EXACTLY the row named by id; ' +
    'agent-proposed corrections never auto-confirm. The affected page ' +
    'republishes immediately.',
  properties: {
    id: {
      type: 'string',
      minLength: 1,
      description:
        'The entry id from list_assumptions, or a page slug to resolve the newest live row.',
    },
    decision: {
      type: 'string',
      enum: ['confirm', 'reject', 'correct', 'refile', 'move', 'forget', 'resurrect'],
      description: 'What the user decided.',
    },
    title: {
      type: 'string',
      minLength: 1,
      description:
        'decision=refile: the target subject the fact moves to. ' +
        'decision=move: the target page name (slug relocated). Required for both.',
    },
    new_text: {
      type: 'string',
      minLength: 1,
      description: "decision=correct: the user's own wording of the fact. Required for correct.",
    },
    quote: {
      type: 'string',
      description: 'Optional verbatim quote of the user saying it (attests confirm/correct).',
    },
    reason: {
      type: 'string',
      description: 'Optional reason, kept on the tombstone (reject).',
    },
  },
  required: ['id', 'decision'],
  additionalProperties: false,
  allOf: [
    {
      if: { properties: { decision: { const: 'correct' } }, required: ['decision'] },
      then: { required: ['new_text'] },
    },
    {
      if: { properties: { decision: { const: 'refile' } }, required: ['decision'] },
      then: { required: ['title'] },
    },
    {
      // MM-55: move requires title, same conditional shape as refile.
      if: { properties: { decision: { const: 'move' } }, required: ['decision'] },
      then: { required: ['title'] },
    },
  ],
};

const MM_STORE_LEARNING_SCHEMA = {
  type: 'object',
  description:
    'Store an agent-proposed learning. It enters as an UNVERIFIED ASSUMPTION ' +
    '(lifecycle=assumption, provenance=inferred) — never confirmed, never ' +
    'attested; the user reviews it on the memory review page like any ' +
    'ingestion proposal. The page projection refreshes when the user reviews. ' +
    'Format the lesson as: "When attempting X, do Y, because Z."',
  properties: {
    lesson: {
      type: 'string',
      minLength: 1,
      description: 'The lesson: "When attempting X, do Y, because Z."',
    },
    entity_name: {
      type: 'string',
      description: 'Page name the lesson belongs on (default: "agent-proposals").',
    },
    subject: {
      type: 'string',
      description: 'Optional subject within the page.',
    },
    quote: {
      type: 'string',
      description:
        'Optional verbatim source quote. Carried on the row but NOT ' +
        'self-attesting: an agent-supplied quote never confirms anything.',
    },
    applies_when: {
      type: 'string',
      description: 'Optional: the situation in which an agent needs this.',
    },
  },
  required: ['lesson'],
  additionalProperties: false,
};

// ── tool table: buildTools(store, userIdResolver) ───────────────────────────

function randomHexId() {
  // 12 hex chars; contract id pattern is ^[a-f0-9]{6,32}$.
  return crypto.randomBytes(6).toString('hex');
}

function slugifyInline(name) {
  // lifecycle-free slug: lowercase, non-alphanumerics to '-', trim, 60 cap.
  const s = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return s || 'agent-proposals';
}

function buildTools(store, userIdResolver, convDbFactory, semanticLegFactory) {
  // MM-68 (BE-14) / COW-91: the semantic leg is constructed from the same
  // memory.mm.embeddings config shape as the route. COW-91 unified the
  // source: the yaml memory.mm.embeddings block (librechat.yaml, or
  // MM_MEMORY_YAML) wins; MM_EMBEDDINGS_ENABLED / MM_EMBED_MODEL are a
  // deprecated env fallback honored only when the yaml block is absent;
  // neither => default OFF (enabled: false).
  // semanticLegFactory (optional 4th argument) lets tests inject a leg (or
  // force the degraded null) instead of yaml/env construction. Any
  // construction failure degrades to keyword-only: null leg, no throw.
  let semanticLeg = null;
  try {
    if (typeof semanticLegFactory === 'function') {
      semanticLeg = semanticLegFactory(store) || null;
    } else {
      // COW-91: yaml memory.mm.embeddings wins; env is a deprecated fallback
      // (yaml-config.js). Source 'none' => today's default-off appConfig.
      const { resolveEmbeddingsConfigFromYaml } = require('./yaml-config');
      const resolved = resolveEmbeddingsConfigFromYaml();
      if (resolved.source === 'env' && resolved.deprecationWarning) {
        process.stderr.write(`[mm-memory-mcp] ${resolved.deprecationWarning}\n`);
      }
      if (resolved.source !== 'none' && resolved.config) {
        process.stderr.write(
          `[mm-memory-mcp] embeddings config source: ${resolved.source === 'yaml' ? 'yaml' : 'env (deprecated)'}\n`,
        );
        semanticLeg = createSemanticLeg({ db: store.db(), appConfig: resolved.config });
      } else {
        const appConfig = { memory: { mm: { embeddings: { enabled: false } } } };
        // store.db() builds the handle lazily (no connection yet); the driver
        // connects on first operation, so an unreachable Mongo surfaces inside
        // createSemanticLeg's try/catch and degrades, never throws.
        semanticLeg = createSemanticLeg({ db: store.db(), appConfig });
      }
    }
  } catch (e) {
    process.stderr.write(
      `[mm-memory-mcp] semantic leg not constructed (${e.message}); staying keyword-only\n`,
    );
    semanticLeg = null;
  }
  if (semanticLeg) {
    process.stderr.write('[mm-memory-mcp] semantic search leg enabled (embeddings on)\n');
  }
  // MM-68 follow-up (2026-12-15), wording updated by COW-91: leg weights
  // still arrive via env. MM_SEARCH_LEG_WEIGHTS is a JSON {semantic,keyword}
  // object; absent => the env/default equal weights apply (the default policy).
  let searchConfig;
  try {
    if (process.env.MM_SEARCH_LEG_WEIGHTS) {
      const w = JSON.parse(process.env.MM_SEARCH_LEG_WEIGHTS);
      if (w && typeof w === 'object') searchConfig = { legWeights: w };
    }
  } catch (_) {
    /* malformed env degrades to default equal weights, never throws */
  }
  // MM-77: the resolve path verifies supplied quotes against the transcript.
  // It needs the SAME host-db factory as the conversation tools below; the
  // factory is lazy (getConvDb caches the client), so passing it here costs
  // nothing when no quote is ever supplied.
  const resolveLibDb = typeof convDbFactory === 'function' ? convDbFactory : () => getConvDb(store);
  const tools = createResolveTools(
    semanticLeg
      ? {
          store,
          vectorSearch: semanticLeg.vectorSearch,
          embedder: semanticLeg.embedder,
          searchConfig,
          libDb: resolveLibDb,
        }
      : { store, searchConfig, libDb: resolveLibDb },
  );
  // MM-56: conversation tools over the HOST db. convDbFactory (optional third
  // argument) lets tests inject an isolated db; production falls back to the
  // lazily-cached getConvDb. Existing two-argument callers keep working.
  const convTools = createConversationTools({ libDb: resolveLibDb });

  async function requireUser() {
    const userId = await userIdResolver({ store });
    if (!userId) {
      throw new Error('memory tools are not available for this session');
    }
    return userId;
  }

  async function mmSearch(args) {
    const a = args || {};
    const userId = await requireUser();
    return tools.search_work_graph({
      userId,
      query: a.query,
      ...(Number.isInteger(a.limit) ? { limit: a.limit } : {}),
      ...(typeof a.score_threshold === 'number' ? { score_threshold: a.score_threshold } : {}),
      ...(typeof a.include_superseded === 'boolean'
        ? { include_superseded: a.include_superseded }
        : {}),
    });
  }

  async function mmReadPage(args) {
    const a = args || {};
    const userId = await requireUser();
    const slug = typeof a.slug === 'string' ? a.slug.trim() : '';
    if (!slug) throw new Error('read_page: slug must be a non-empty string');
    const page = await store.getPage(userId, { slug });
    let rows = await store.listRows(userId, { entitySlug: slug });
    if (!page && rows.length === 0) {
      const err = new Error(`page not found: ${slug}`);
      err.notFound = true;
      throw err;
    }
    // rows = live lesson rows; tombstones excluded unless the page is missing
    // (then the not-found branch above already returned).
    rows = rows.filter((r) => r.kind === undefined && r.lifecycle !== 'tombstone');
    // MM-67 (BE-13): alias resolution info. When the page IS an alias, the
    // response names its canonical identity (additive field; the canonical
    // page carries no aliasOf). The ledger is the truth: a stored aliasOf
    // (set by republish) is only reported when the live verdicts agree; a
    // revoked verdict strips a stale marker.
    const allRows = await store.listRows(userId, {});
    const canon = resolveSlug(allRows, slug);
    if (canon !== slug) {
      return { page: Object.assign({}, page, { aliasOf: canon }), rows };
    }
    if (page && page.aliasOf) {
      const cleaned = Object.assign({}, page);
      delete cleaned.aliasOf; // stale alias marker: the verdict was revoked
      return { page: cleaned, rows };
    }
    return { page, rows };
  }

  async function mmListAssumptions(args) {
    const a = args || {};
    const userId = await requireUser();
    return tools.list_assumptions({
      userId,
      ...(Number.isInteger(a.limit) ? { limit: a.limit } : {}),
    });
  }

  async function mmResolveAssumption(args) {
    const a = args || {};
    const userId = await requireUser();
    return tools.resolve_assumption({
      userId,
      id: a.id,
      decision: a.decision,
      ...(typeof a.title === 'string' ? { title: a.title } : {}),
      ...(typeof a.new_text === 'string' ? { new_text: a.new_text } : {}),
      ...(typeof a.quote === 'string' ? { quote: a.quote } : {}),
      ...(typeof a.reason === 'string' ? { reason: a.reason } : {}),
    });
  }

  async function mmStoreLearning(args) {
    const a = args || {};
    const userId = await requireUser();
    const lesson = typeof a.lesson === 'string' ? a.lesson.trim() : '';
    if (!lesson) {
      const err = new Error('store_learning: lesson must be a non-empty string');
      err.validation = true;
      throw err;
    }
    const entityName =
      typeof a.entity_name === 'string' && a.entity_name.trim()
        ? a.entity_name.trim()
        : 'agent-proposals';
    const slug = slugifyInline(entityName);
    const row = {
      id: randomHexId(),
      lesson,
      conv: process.env.MM_CONVERSATION_ID || 'agent-proposal',
      date: new Date().toISOString().split('T')[0],
      entity: {
        name: entityName,
        slug,
        scope: 'context',
        type: 'method',
        ...(typeof a.subject === 'string' && a.subject ? { subject: a.subject } : {}),
        ...(typeof a.applies_when === 'string' && a.applies_when
          ? { applies_when: a.applies_when }
          : {}),
      },
      lifecycle: 'assumption',
      provenance: { type: 'inferred', name: 'agent' },
      // quote carried ONLY when provided; never set `attested` — an agent
      // proposal is never self-attesting (binding doctrine).
      ...(typeof a.quote === 'string' && a.quote ? { quote: a.quote } : {}),
    };
    const errors = checkLedgerRow(row);
    if (errors.length) {
      const err = new Error(
        `store_learning: ledger row rejected by contract v1: ${errors.join('; ')}`,
      );
      err.validation = true;
      throw err;
    }
    await store.appendRow(userId, row);
    // MM-123 follow-up (owner ruling: make the remaining republish steps
    // live): the projection follows immediately. store_learning was
    // the last row-writing path that appended WITHOUT republishing, so the
    // target page stayed stale until the next republish — the same drift
    // class as the domains stamp (two write paths, one updates the view).
    // Best-effort: a republish failure never fails the store (the row is
    // persisted; the next republish catches the projection up).
    try {
      // MM-123 follow-up: use the FULL projection republish (the same
      // implementation resolve_assumption uses: page creation when absent,
      // facts, see_also, domains, embeddings). The surgical republish
      // cannot create pages, and duplicating its logic here is exactly the
      // drift that caused the domains-stamp bug. Best-effort: a republish
      // failure never fails the store.
      await tools.republishPage(userId, slug);
    } catch (_) {
      /* best-effort: the row is stored; the projection catches up later */
    }
    return {
      stored: row.id,
      lifecycle: 'assumption',
      note: 'enters as an unverified assumption; review it on the memory review page',
    };
  }

  async function mmLoadConversation(args) {
    const a = args || {};
    const userId = await requireUser();
    return convTools.loadConversation({ userId, conversation_id: a.conversation_id });
  }

  async function mmSearchConversations(args) {
    const a = args || {};
    const userId = await requireUser();
    return convTools.searchConversations({
      userId,
      query: a.query,
      ...(Number.isInteger(a.limit) ? { limit: a.limit } : {}),
      ...(typeof a.exclude_conversation_id === 'string'
        ? { exclude_conversation_id: a.exclude_conversation_id }
        : {}),
    });
  }

  return [
    {
      name: 'search',
      description:
        "Hybrid search over the user's memory store (work graph + memory pages). " +
        'Token-free, no model call. Returns contract v1 SearchHit cards; ' +
        'superseded pages hidden by default.',
      inputSchema: MM_SEARCH_SCHEMA,
      handler: mmSearch,
    },
    {
      name: 'read_page',
      description: 'Read one memory page projection: facts, lifecycle and ledger rows for a slug.',
      inputSchema: MM_READ_PAGE_SCHEMA,
      handler: mmReadPage,
    },
    {
      name: 'list_assumptions',
      description: "List the user's pending assumptions (recurrence-grouped). Read-only.",
      inputSchema: MM_LIST_ASSUMPTIONS_SCHEMA,
      handler: mmListAssumptions,
    },
    {
      name: 'resolve_assumption',
      description:
        'Decide an assumption or act on one ledger row: confirm|reject|correct|refile|move|forget|resurrect. ' +
        'confirm fans out only for identical statements; the others target exactly the row named by id. ' +
        'forget deletes a true-but-unwanted fact (no veto; a similar future finding may be suggested again). ' +
        'resurrect lifts a tombstone veto (owner action on their own row).',
      inputSchema: MM_RESOLVE_ASSUMPTION_SCHEMA,
      handler: mmResolveAssumption,
    },
    {
      name: 'store_learning',
      description:
        'Store an agent-proposed learning. Enters as an UNVERIFIED ASSUMPTION, ' +
        'never confirmed or attested; the user reviews it on the memory review page.',
      inputSchema: MM_STORE_LEARNING_SCHEMA,
      handler: mmStoreLearning,
    },
    {
      name: 'load_conversation',
      description:
        'Load one conversation transcript, scoped to the session user (foreign ' +
        'and unknown ids return the same not-found error). Newest 200 visible ' +
        'turns, truncated from the oldest side at 40000 chars. Read-only.',
      inputSchema: LOAD_CONVERSATION_INPUT_SCHEMA,
      handler: mmLoadConversation,
    },
    {
      name: 'search_conversation',
      description:
        "Keyword search over the session user's non-archived conversations " +
        '(newest first, scan cap 300). Token-free, at most 10 results with ' +
        'bracketed snippets; empty results are valid.',
      inputSchema: SEARCH_CONVERSATION_INPUT_SCHEMA,
      handler: mmSearchConversations,
    },
  ];
}

// ── dispatch (exported for tests; no subprocess needed) ─────────────────────

/**
 * handleToolsCall(name, args, ctx) -> { content: [{type:'text', text}] } with
 * `isError: true` on handler failure (MCP convention). ctx = { tools, userId }.
 */
async function handleToolsCall(name, args, ctx) {
  const c = ctx || {};
  const tool = (c.tools || []).find((t) => t.name === name);
  if (!tool) {
    return {
      content: [{ type: 'text', text: `Unknown tool: ${name}` }],
      isError: true,
    };
  }
  try {
    const result = await tool.handler(args || {});
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  } catch (e) {
    return {
      content: [{ type: 'text', text: `${name} failed: ${e.message}` }],
      isError: true,
    };
  }
}

// ── JSON-RPC framing (mirrors mcp/memory/server.js) ─────────────────────────

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}
function rpcErr(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

/**
 * handleLine(line, ctx, sendFn) — parse one stdin line and answer.
 * Exported for tests; ctx carries the tool table and a userId resolver.
 */
async function handleLine(line, ctx, sendFn) {
  const write = sendFn || send;
  const trimmed = String(line || '').trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch (e) {
    write({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: `Parse error: ${e.message}` },
    });
    return;
  }
  const { id, method, params = {} } = req;
  try {
    switch (method) {
      case 'initialize':
        write({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'mm-memory-mcp', version: '1.0.0' },
          },
        });
        break;
      case 'notifications/initialized':
        break;
      case 'tools/list':
        write({
          jsonrpc: '2.0',
          id,
          result: {
            tools: (ctx.tools || []).map(({ name, description, inputSchema }) => ({
              name,
              description,
              inputSchema,
            })),
          },
        });
        break;
      case 'tools/call': {
        const result = await handleToolsCall(params.name, params.arguments, ctx);
        write({ jsonrpc: '2.0', id, result });
        break;
      }
      case 'ping':
        write({ jsonrpc: '2.0', id, result: {} });
        break;
      default:
        rpcErr(id, -32601, `Method not found: ${method}`);
        if (id !== undefined && id !== null) write === send; // no-op; rpcErr already sent
        break;
    }
  } catch (e) {
    process.stderr.write(`[mm-memory-mcp] error in ${method}: ${e.message}\n`);
    if (id !== undefined) rpcErr(id, -32603, e.message);
  }
}

module.exports = {
  buildTools,
  handleToolsCall,
  handleLine,
  resolveUserId,
  buildStore,
  slugifyInline,
  randomHexId,
  getConvDb,
  resolveLibDbName,
};

// ── main loop (stdin, one JSON object per line) ─────────────────────────────

if (require.main === module) {
  const store = buildStore();
  // MM-79: create the (userId,id) UNIQUE index and query indexes before the
  // loop serves. Without this, appendRow's duplicate-replay idempotency
  // (Mongo 11000 catch) never fires and replays land as duplicate ledger
  // rows. Index errors are logged, never fatal: the server still serves.
  // createIndexes is idempotent.
  store
    .init()
    .catch((e) =>
      process.stderr.write(
        `[mm-memory-mcp] store index init failed (idempotency degraded until indexes exist): ${e.message}\n`,
      ),
    );
  const tools = buildTools(store, resolveUserId);
  const ctx = { tools, store };

  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on('line', async (line) => {
    try {
      await handleLine(line, ctx);
    } catch (e) {
      // Never crash the loop; log and continue.
      process.stderr.write(`[mm-memory-mcp] line error: ${e.message}\n`);
    }
  });
  rl.on('close', () => process.exit(0));
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
  process.stderr.write('[mm-memory-mcp] Ready — MM memory store MCP server on stdio\n');
}
