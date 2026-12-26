// mcp-tools.js — Product B MCP tool surface (MM card B3, overview §4 M1(d):
// "search exposed via MCP tools"; product-b §5: chat-native review via
// list_assumptions / resolve_assumption stays a first-class channel).
//
// Plain async functions, NOT an MCP server: the MCP wiring (tool registration,
// transports, session context) is card B8's transplant concern. This module
// delivers the three tool implementations plus their MCP inputSchemas, with
// names and input shapes matched to the live MCP server (read-only reference:
// mcp/memory/server.js) so the tools are drop-in replaceable.
//
// Contract: contract v1 — SearchRequest §5.3, SearchHit §5.4, LifecycleAction
// §5.5. Search runs through core/search.js (C6: RRF fusion, rankWeight,
// injected legs, superseded shadows); lifecycle decisions run through
// core/lifecycle.js (C4: confirm/reject/correct). Persistence goes through
// product-b/store.js (B1).
//
// userId discipline (binding, same rule as the store): every tool takes
// userId as a parameter. The MCP layer injects it from the session context;
// it NEVER comes from user input (the inputSchemas deliberately omit it).
// Every tool throws before touching the store without a non-empty string.
//
// Token-free resolve (product-b §5): resolve_assumption applies the user's
// decision deterministically. There is no model call anywhere on this path —
// the decision IS the user's answer; nothing needs generating.
'use strict';

const path = require('path');
const { hybridSearch } = require(path.resolve(__dirname, '..', 'core', 'search.js'));
// MM-87 (BE-15): buildSeeAlso/mergeSeeAlso are no longer used here; the
// derived see_also computation moved with republishPage into
// product-b/republish.js (core/see-also.js remains the shared merge home,
// MM-65/BE-12, MM-81).
const { aliasMap } = require(path.resolve(__dirname, '..', 'core', 'alias.js')); // MM-67 (BE-13)
const republishMod = require(path.resolve(__dirname, 'republish.js')); // MM-87 (BE-15): shared full-page projection
// MM-88 (M10-B): the resolve_assumption lifecycle path lives in
// product-b/resolve.js (createResolveRunner). Lazy-required inside
// createMcpTools to keep the module graph acyclic (resolve.js requires
// the shared helpers from THIS module).
const lifecycle = require(path.resolve(__dirname, '..', 'core', 'lifecycle.js'));
// MM-141 Layer 1: the shared subject key (core/subject-key.js, extracted from
// ingest-loop.js mm140SubjectKey). listAssumptions groups by it; the ingest
// gate uses the same pattern. Core discipline: no product-b import here.
const { subjectKey } = require(path.resolve(__dirname, '..', 'core', 'subject-key.js'));

const DEFAULT_LIMIT = 4; // live-server parity: search_work_graph defaults to 4
const MAX_LIMIT = 10; // contract §5.3: limit is 1..10
const LIST_DEFAULT_LIMIT = 50;

// ── userId guard (same doctrine as store.js: no userId-less access path) ────
function requireUserId(userId, tool) {
  if (typeof userId !== 'string' || userId.length === 0) {
    throw new Error(
      `${tool}: userId is mandatory (injected by the MCP layer from the ` +
        `session context, never from user input).`,
    );
  }
  return userId;
}

function requireString(value, field, tool) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${tool}: ${field} must be a non-empty string`);
  }
  return value;
}

// ── row -> search document projection (contract-shaped row in, C6 doc out) ──
function rowToDoc(row) {
  const e = row.entity || {};
  const doc = {
    slug: e.slug || row.id,
    name: e.name || e.slug || row.id,
    summary: row.lesson,
    scope: e.scope,
    type: e.type,
    lifecycle: row.lifecycle,
    // MM-120: the producing prompt's domain (personal | reflection | world).
    // Absent on legacy rows: the review UI shows them under 'unsegmented'.
    ...(row.domain ? { domain: row.domain } : {}),
    ...(row.attested === true ? { attested: true } : {}),
    ...(row.attested_from ? { attested_from: row.attested_from } : {}),
    ...(row.provenance ? { provenance: row.provenance } : {}),
    // MM-68 (BE-14): rankWeight inputs. `rowSources` is the ROW-level
    // corroboration count the core fuses on; `sources` is the page-level
    // usage count stamped from the page projection below, carried for
    // display only (projectHit), never for ranking. No sources default here:
    // a row-only document has no page yet, so it carries neither count.
    rowSources: 1, // per-row corroboration; refined below from recurrence
    applies_when: e.applies_when,
    keywords: Array.isArray(e.keywords) ? e.keywords : undefined,
    // COW-90: freshness pass-through for the supervisor's AGED nudge. The
    // ledger row carries `valid_from`/`invalid_at` (rfc3339 strings,
    // ledger-row.schema.json); `updated` exists only on page projections
    // (stamped by republish.js) and is passed through in the page loop
    // below. Absent fields simply do not appear on the document.
    ...(row.valid_from ? { valid_from: row.valid_from } : {}),
    ...(row.invalid_at ? { invalid_at: row.invalid_at } : {}),
  };
  for (const k of Object.keys(doc)) if (doc[k] === undefined) delete doc[k];
  return doc;
}

// ── factory ─────────────────────────────────────────────────────────────────

/**
 * createMcpTools({ store, vectorSearch? })
 *   store:        a product-b store (createStore from store.js)
 *   vectorSearch: optional (query, limit) -> [{id, score}] semantic leg.
 *                 Absent => keyword-only search (degrades honestly, C6).
 *                 The `id` is the document slug.
 */
function createMcpTools(opts) {
  const options = opts || {};
  const store = options.store;
  // MM-68 follow-up (2026-12-15): searchConfig.legWeights (the RRF fusion
  // leg weights) from the route's yaml memory.mm.search.legWeights. Optional;
  // absent => the env/default equal weights apply (the default policy).
  const searchWeights =
    options.searchConfig && options.searchConfig.legWeights
      ? options.searchConfig.legWeights
      : undefined;
  if (!store || typeof store.listRows !== 'function' || typeof store.listPages !== 'function') {
    throw new Error('mcp-tools: a store (product-b store.js createStore) is required');
  }
  // MM-68 (BE-14): the semantic leg is injected either as a bare function
  // (query, limit) -> hits or as an adapter object with .query (the shape
  // core/vector-search.js returns; an object carries .status for observable
  // degradation state). Anything else is ignored: keyword-only, no throw.
  const vsRaw = options.vectorSearch;
  let vectorSearch = null;
  if (typeof vsRaw === 'function') {
    vectorSearch = vsRaw;
  } else if (vsRaw && typeof vsRaw.query === 'function') {
    vectorSearch = vsRaw.query.bind(vsRaw);
  }
  // MM-68 (BE-14): the embedder (product-b/embeddings.js) drives the
  // projection-side embedding writes on republish. Optional and config-gated
  // (memory.mm.embeddings.enabled, DEFAULT OFF): absent or disabled => no
  // embedding writes, keyword-only search. The semantic leg itself is the
  // injected vectorSearch adapter; the two are independent inputs so a test
  // can inject one without the other.
  const embedder =
    options.embedder && typeof options.embedder.upsertPage === 'function' ? options.embedder : null;
  // MM-77: the host (LibreChat) db factory for quote verification. Same shape
  // as createConversationTools' libDb: a () -> Database factory over the db
  // carrying `conversations` and `messages`. Absent => quotes cannot be
  // verified and every quoted resolve fails to the non-attested path (never
  // throws, never attests).
  const libDb = typeof options.libDb === 'function' ? options.libDb : null;

  // ── search_work_graph ─────────────────────────────────────────────────────
  /**
   * search_work_graph({ query, userId, filters?, limit?, score_threshold?,
   *                     include_superseded? })
   *   -> { hits: SearchHit[], shadows: Array<{loser_slug, winner_slug}> }
   *
   * Loads the user's candidate documents (lesson rows, tombstones excluded)
   * plus page projections (sources, supersede edges) from the store, scoped
   * to userId, and injects them into core hybridSearch. Supersede edges are
   * built from typed `supersede` ledger rows AND page see_also links.
   */
  async function searchWorkGraph(args) {
    const a = args || {};
    requireUserId(a.userId, 'search_work_graph');
    requireString(a.query, 'query', 'search_work_graph');
    const limit =
      Number.isInteger(a.limit) && a.limit >= 1 ? Math.min(a.limit, MAX_LIMIT) : DEFAULT_LIMIT;

    const [rows, pages] = await Promise.all([
      store.listRows(a.userId, {}),
      store.listPages(a.userId, {}),
    ]);

    // Candidate documents: lesson rows, tombstones excluded (a tombstoned
    // statement never surfaces as a hit; the veto is structural here).
    // MM-67 (BE-13): alias indirection. An absorbed (alias) slug never
    // surfaces as its own hit: its documents fold into the canonical slug's
    // document (the canonical page's projection wins on collisions), so a
    // search that would have hit the alias surfaces the canonical page.
    const aliasCanon = aliasMap(rows);
    const documents = {};
    const recurrence = new Map(); // lesson text -> distinct conv ids
    // MM-157: subject-group corroboration. The original memory MCP counted
    // corroboration per SUBJECT GROUP, not per exact lesson text: a fact about
    // "verify runtime structures" stated in 50 conversations is corroborated 50
    // times even if each conversation words it differently. The lesson-text map
    // above captures exact-recurrence (the same wording in multiple conversations);
    // this map captures subject-group corroboration (different wordings about the
    // same subject across conversations). The rankWeight curve sees the subject-
    // group count, so a 50-conversation subject group ranks above a 1-conversation
    // group even when no single lesson text repeats.
    const subjectRecurrence = new Map(); // subject key -> distinct conv ids
    // MM-174 A2: entity-slug corroboration, the THIRD max() input below. Under
    // the entity model the prompts mint clause-shaped subjects per conversation
    // (measured live 2026-12-29: 587 subject-keys for 594 rows, only ~6 groups
    // spanning >=2 convs), which starves the MM-157 subject map for ranking
    // while the ENTITY-SLUG dimension carries the real evidence (top hubs span
    // 82/30/21 conversations). Retrieval may use the loosest unit (MM-157
    // principle); promotion stays per-statement (MM-144 principle): this map
    // feeds RANKING ONLY, persistRowInner is untouched, nothing confirms on a
    // slug group.
    const slugRecurrence = new Map(); // entity slug -> distinct conv ids
    for (const row of rows) {
      if (row.kind !== undefined || !row.entity) continue; // bookkeeping only
      // MM-119: a forgotten row is deleted from the live view (no veto, no
      // search presence). Tombstones stay excluded too (they are retired).
      if (row.lifecycle === 'tombstone' || row.lifecycle === 'forgotten') continue;
      const doc = rowToDoc(row);
      const canon = aliasCanon.has(doc.slug) ? aliasCanon.get(doc.slug) : doc.slug;
      doc.slug = canon;
      doc.fromRow = true; // MM-68: page refinement must not reset row corroboration
      documents[canon] = doc;
      const key = String(row.lesson || '').toLowerCase();
      if (!recurrence.has(key)) recurrence.set(key, new Set());
      if (row.conv) recurrence.get(key).add(row.conv);
      // MM-157: subject-group corroboration.
      const subjKey = subjectKey(row);
      if (subjKey) {
        if (!subjectRecurrence.has(subjKey)) subjectRecurrence.set(subjKey, new Set());
        if (row.conv) subjectRecurrence.get(subjKey).add(row.conv);
      }
      // MM-174 A2: the same sighting counted per entity slug. Pre-canonical
      // slug by design: recurrence counts observations of the SAME projected
      // identity; alias folding applies to doc.slug above, not to evidence.
      const rowSlug = row.entity.slug || null;
      if (rowSlug) {
        if (!slugRecurrence.has(rowSlug)) slugRecurrence.set(rowSlug, new Set());
        if (row.conv) slugRecurrence.get(rowSlug).add(row.conv);
      }
    }
    // Page projections refine the rows: sources counts, superseded lifecycle,
    // applies_when/keywords fallbacks. A page with no matching row still
    // becomes a document (pages are projections the store owns).
    const edges = [];
    const pageBySlug = new Map();
    for (const p of pages) pageBySlug.set(p.slug, p);
    for (const p of pages) {
      // MM-156: a tombstone page projection never becomes a search document.
      // The original memory MCP did not index tombstone pages as live results.
      // The ledger rows are already excluded (the row loop filters
      // lifecycle='tombstone'), but the PAGE projection carries status='tombstone'
      // and was not checked here. A tombstoned page's content must not surface
      // as a hit: the veto is structural. (Measured live 2026-12-28: the
      // erik-24-june tombstone page and the Ivan truncated tombstone page both
      // appeared in search_work_graph results.)
      if (p.status === 'tombstone') continue;
      // MM-67 (BE-13): an absorbed page never becomes its own search
      // document; its projection content folds into the canonical document.
      const canonP = aliasCanon.has(p.slug) ? aliasCanon.get(p.slug) : p.slug;
      const doc = documents[canonP] || { slug: canonP, name: p.name || canonP };
      // MM-68 (BE-14): the page's `sources` is usage telemetry (how often the
      // page was surfaced). It stays on the document for DISPLAY (projectHit
      // emits it) but never touches rowSources: a page's own popularity must
      // not outrank a semantically exact hit in the fused ranking. A page
      // that refined a ROW document does NOT reset that row's corroboration
      // count (rowSources stays the row's own signal).
      if (typeof p.sources === 'number') {
        doc.sources = p.sources;
        if (doc.fromRow !== true) doc.rowSources = p.sources;
      }
      if (p.lifecycle) doc.lifecycle = p.lifecycle;
      if (p.scope) doc.scope = p.scope;
      if (!doc.type && p.type) doc.type = p.type;
      if (!doc.applies_when && p.subject) doc.applies_when = p.subject;
      // COW-90: freshness pass-through from the page projection (the page
      // wins over the row: the projection is the current published truth).
      if (p.updated) doc.updated = p.updated;
      if (p.valid_from) doc.valid_from = p.valid_from;
      if (p.invalid_at) doc.invalid_at = p.invalid_at;
      const facts = (p.facts || []).filter(
        (f) => f.lifecycle !== 'tombstone' && f.lifecycle !== 'forgotten',
      );
      if (facts.length && !doc.summary) doc.summary = facts.map((f) => f.text).join(' ');
      documents[canonP] = doc;
      for (const l of p.see_also || []) {
        if (l && l.type === 'supersedes' && l.to) edges.push({ loser: l.to, winner: canonP });
        if (l && l.type === 'superseded_by' && l.to) edges.push({ loser: canonP, winner: l.to });
      }
    }
    // Typed supersede ledger rows are the ledger-side truth of the same edges.
    for (const row of rows) {
      if (row.kind === 'supersede' && row.old && row.new) {
        edges.push({ loser: row.old, winner: row.new });
      }
    }
    // Recurrence: distinct conversations seen per statement drive sources.
    for (const row of rows) {
      if (row.kind !== undefined || !row.lesson) continue;
      const key = String(row.lesson).toLowerCase();
      const convs = recurrence.get(key);
      // MM-157: subject-group corroboration feeds rowSources alongside the
      // lesson-text recurrence. The rankWeight curve sees the max of the two,
      // so a subject group with many distinct-conversation statements ranks
      // above a single-conversation group even without exact text recurrence.
      const subjKey = subjectKey(row);
      const subjConvs = subjKey ? subjectRecurrence.get(subjKey) : null;
      // MM-174 A2: third input. The rankWeight curve saturates at s>=3 and is
      // log-capped (core/search.js rankWeight), so large hub counts raise
      // safely toward the cap, never unboundedly.
      const slugConvs = row.entity && row.entity.slug ? slugRecurrence.get(row.entity.slug) : null;
      const corroboration = Math.max(
        convs ? convs.size : 1,
        subjConvs ? subjConvs.size : 1,
        slugConvs ? slugConvs.size : 1,
      );
      if (corroboration >= 2) {
        const doc = documents[(row.entity || {}).slug || row.id];
        if (doc) {
          doc.rowSources = Math.max(doc.rowSources || 1, corroboration);
          doc.sources = Math.max(doc.sources || 1, corroboration);
        }
      }
    }

    const request = {
      query: a.query,
      limit,
      ...(typeof a.score_threshold === 'number' ? { score_threshold: a.score_threshold } : {}),
      ...(a.include_superseded === true ? { include_superseded: true } : {}),
      filters: { ...(a.filters || {}), userId: a.userId }, // userId enforced, never overridable
    };
    // MM-65 (BE-12): graph traversal. The pages' related/cooccur see_also
    // edges become a slug -> edges map injected into hybridSearch; hits whose
    // page carries edges surface them in the optional SearchHit `related`.
    const relatedEdges = {};
    for (const p of pages) {
      const rel = (p.see_also || []).filter(
        (l) => l && (l.type === 'related' || l.type === 'cooccur') && l.to,
      );
      if (rel.length) relatedEdges[p.slug] = rel;
    }
    // MM-67 (BE-13): an absorbed page inherits its canonical's edges, so the
    // folded document (keyed by the canonical slug) traverses the graph.
    if (aliasCanon.size) {
      for (const [slug, canon] of aliasCanon) {
        if (slug === canon) continue;
        if (relatedEdges[canon] && !relatedEdges[slug]) relatedEdges[slug] = relatedEdges[canon];
      }
    }
    const deps = { documents, supersedeEdges: dedupeEdges(edges), relatedEdges };
    // MM-68 (BE-14): the semantic leg is scoped to the candidate documents.
    // The adapter returns slugs; a slug with no document (no page projection
    // and no lesson row for this user) cannot be projected as a hit, so the
    // wrapper filters it here rather than letting hybridSearch drop it after
    // fusion (the fused rank of an unprojectable id would otherwise be
    // wasted). An injected adapter that returns nothing usable degrades the
    // search to keyword-only; hybridSearch never throws on a failing leg.
    if (vectorSearch) {
      const rawVectorSearch = vectorSearch;
      deps.vectorSearch = async (q, l) => {
        const raw = await rawVectorSearch(q, l);
        return (Array.isArray(raw) ? raw : []).filter((h) => h && documents[h.id]);
      };
    }
    // MM-68 follow-up (2026-12-15): forward the configured leg weights.
    if (searchWeights) deps.weights = searchWeights;
    const result = await hybridSearch(request, deps);
    // MM-68 (BE-14): observable degradation state. The semantic leg is ON
    // only when an adapter was injected AND it contributed at least one hit
    // to this result (an unreachable endpoint or an empty index both degrade
    // to keyword-only, which hybridSearch already guarantees by never
    // throwing). Additive field on the tool result; SearchHit is unchanged.
    result.semantic_search_enabled =
      Boolean(vectorSearch) &&
      (result.hits || []).some(
        (h) => h && typeof h.matched_via === 'string' && h.matched_via.indexOf('semantic') !== -1,
      );

    // MM-41 (BE-3, contract v1.2.0): a returned hit IS the usage event (the
    // page was surfaced for this query). Stamp `last_used` on each hit's page
    // projection. Best-effort and after the result is computed: a missing
    // store method (old store) or a write failure must never fail the search.
    // markPageUsed no-ops for slugs without a page, so row-only documents
    // stay unmarked; absent `last_used` means never observed, never fabricated.
    const hitSlugs = new Set((result.hits || []).map((h) => h && h.slug).filter(Boolean));
    if (typeof store.markPageUsed === 'function') {
      for (const slug of hitSlugs) {
        try {
          await store.markPageUsed(a.userId, slug);
        } catch (_) {
          /* best-effort */
        }
      }
    }
    return result;
  }

  // ── list_assumptions ──────────────────────────────────────────────────────
  /**
   * list_assumptions({ userId, limit? })
   *   -> { assumptions: [{ id, text, slug, subject, scope, date, conv,
   *                        sources, seen_in, ready_to_promote, reason,
   *                        lifecycle: "assumption" }], total }
   *
   * Only lifecycle=assumption rows for THIS userId. Rows are grouped by the
   * MM-141 subject key (entity.subject, else entity.name, lowercased; the
   * mm140SubjectKey pattern from core/subject-key.js): a subject recurring in
   * a second conversation is ONE assumption with two sources, even when the
   * wording differs. A row with no subject key groups by its exact statement
   * text (the conservative floor: subjectless rows never merge).
   * ready_to_promote applies C4's twoSourcePromotion rule WITHOUT attestation
   * (the attested path is decided at resolve time, with the user's own words).
   *
   * MM-144: the two-source signal is PER-STATEMENT, not per-bucket. The bucket's
   * headline `sources` stays the distinct-conversation count across ALL rows
   * (ingestion frequency into the bucket, visible as-is). `ready_to_promote`
   * keys off the strongest single statement: the promotion is computed on the
   * seen_in list of the lesson text with the MOST distinct conversations in
   * the group (exact lowercased text match). A subject bucket of 59 distinct
   * lessons across 56 conversations is NOT one 56-source statement: no single
   * lesson recurred in two conversations, so it is not ready. (b)/(c) from the
   * card were rejected: capping sources would falsify the visible headline
   * count; similarity clustering needs MM-140 infra this signal does not.
   *
   * MM-141 HARD CONSTRAINT: grouping changes EVIDENCE COUNTING only. The
   * confirm fan-out (resolve.js promoteSiblings) still fans out ONLY for
   * IDENTICAL statements (exact lowercased lesson text); a subject-grouped
   * list entry never widens what confirm promotes.
   *
   * MM-154: two-source promotion is now AUTOMATIC at ingestion (the original
   * memory MCP behavior, restored). A row whose subject group reaches 2+
   * distinct conversations is promoted to lifecycle='confirmed', attested=
   * false. The existing filter (lc === 'confirmed' -> skip) therefore
   * excludes two-source-promoted rows from the review queue automatically.
   * ready_to_promote remains as a readiness signal for rows that have not
   * yet been promoted (single-source rows, or rows whose group has not yet
   * reached 2 conversations). Erik's reject/correct override still applies
   * through resolve_assumption.
   */
  async function listAssumptions(args) {
    const a = args || {};
    requireUserId(a.userId, 'list_assumptions');
    const limit =
      Number.isInteger(a.limit) && a.limit >= 1 ? Math.min(a.limit, 200) : LIST_DEFAULT_LIMIT;

    // MM-118: assumption detection must not depend on the row carrying the
    // 'assumption' lifecycle STAMP. Legacy rows (640 in the live store, dated
    // before the lifecycle discipline) have NO lifecycle field yet are
    // unconfirmed lessons awaiting review. The page projection stamps a page
    // 'assumption' through a path that does not require the row stamp, so a
    // page could show 'holds assumptions' while this query (filtered on
    // lifecycle==='assumption') returned nothing — the exact contradiction
    // observed live 2026-12-17. Fix: fetch ALL lesson rows (no lifecycle filter)
    // and classify in JS. A row is an assumption when its lifecycle is
    // 'assumption' OR ABSENT, and it is NOT confirmed/tombstone/superseded
    // and NOT an edge row (kind present). This is the semantic definition;
    // the stamp is a convenience the legacy data never received.
    const rows = await store.listRows(a.userId, {});
    // MM-117: optional per-page filter, applied BEFORE grouping so the total
    // is the page's real statement count (the detail view passes its slug).
    const slugFilter = typeof a.slug === 'string' && a.slug ? a.slug : null;
    // MM-120: optional domain filter (personal | reflection | world | unsegmented).
    const domainFilter = typeof a.domain === 'string' && a.domain ? a.domain : null;
    // MM-141 Layer 1: grouping key = the shared subject key when the row
    // carries one; the exact lowercased statement text otherwise (the
    // conservative floor, unchanged for subjectless rows). The MM-118
    // (legacy un-stamped) classification, the MM-117 slug filter and the
    // MM-120 domain filter all run BEFORE grouping, in their current order.
    const groups = new Map(); // subject key | exact statement -> entry
    for (const row of rows) {
      if (row.kind !== undefined || !row.lesson) continue; // edge rows / non-lessons
      const lc = row.lifecycle;
      // Confirmed, tombstoned and superseded rows are NOT assumptions.
      if (lc === 'confirmed' || lc === 'tombstone' || lc === 'superseded') continue;
      // 'assumption' or absent (legacy un-stamped) are assumptions; anything
      // else (an unexpected enum value) is not, to stay conservative.
      if (lc !== undefined && lc !== 'assumption') continue;
      if (slugFilter && (row.entity || {}).slug !== slugFilter) continue;
      // MM-120: optional domain filter (personal | reflection | world).
      // 'unsegmented' matches rows with NO domain (legacy): the review UI's
      // fourth bucket. Applied before grouping, like the slug filter.
      if (domainFilter === 'unsegmented') {
        if (row.domain) continue;
      } else if (domainFilter && row.domain !== domainFilter) {
        continue;
      }
      const key = subjectKey(row) || String(row.lesson).toLowerCase();
      let entry = groups.get(key);
      if (!entry) {
        entry = {
          id: row.id,
          text: row.lesson,
          slug: (row.entity || {}).slug || null,
          subject: (row.entity || {}).subject || null,
          scope: (row.entity || {}).scope || null,
          // MM-120: the producing prompt's domain; absent on legacy rows.
          ...(row.domain ? { domain: row.domain } : {}),
          ...(row.domain_provenance ? { domain_provenance: row.domain_provenance } : {}),
          // MM-122: how a legacy row got its domain (scope-inferred |
          // llm-classified); absent on rows stamped at extraction time.
          ...(row.domain_provenance ? { domain_provenance: row.domain_provenance } : {}),
          date: row.date || null,
          conv: row.conv || null,
          seen_in: [],
          ids: [],
          lifecycle: 'assumption',
          // MM-43 (BE-5): the source quote rides the payload when the ledger
          // row carries one (first carrier wins within a recurrence group).
          // Omitted entirely when no row has one: absent means never observed,
          // never fabricated (same convention as the page projection facts).
          ...(typeof row.quote === 'string' && row.quote ? { quote: row.quote } : {}),
        };
        groups.set(key, entry);
      }
      if (entry.quote === undefined && typeof row.quote === 'string' && row.quote) {
        entry.quote = row.quote;
      }
      entry.ids.push(row.id);
      if (row.conv && !entry.seen_in.includes(row.conv)) entry.seen_in.push(row.conv);
      // MM-144: per-statement evidence. Map each distinct lesson TEXT within
      // the bucket to its own conversation set, so the promotion rule can be
      // applied to the STRONGEST single statement instead of the whole bucket.
      if (!entry.by_text) entry.by_text = new Map(); // text key -> Set(conv)
      const textKey = String(row.lesson).toLowerCase();
      if (!entry.by_text.has(textKey)) entry.by_text.set(textKey, new Set());
      if (row.conv) entry.by_text.get(textKey).add(row.conv);
    }
    const assumptions = [...groups.values()].map((entry) => {
      // MM-144: promotion keys off the strongest single statement: the lesson
      // text with the most distinct conversations decides (ties break by Map
      // insertion order, deterministic). Rows without a conv contribute no
      // evidence to any statement.
      let strongest = [];
      if (entry.by_text) {
        for (const convSet of entry.by_text.values()) {
          if (convSet.size > strongest.length) strongest = [...convSet];
        }
      }
      const promo = lifecycle.twoSourcePromotion({
        attested: false,
        quoteVerified: false,
        seenIn: strongest,
      });
      return {
        id: entry.id,
        ids: entry.ids,
        text: entry.text,
        // MM-43 (BE-5): present only when a ledger row in the group carries a
        // quote; omitted otherwise (the client renders mm-quote-missing, never
        // a fabricated quote).
        ...(entry.quote !== undefined ? { quote: entry.quote } : {}),
        slug: entry.slug,
        subject: entry.subject,
        scope: entry.scope,
        // MM-120: the producing prompt's domain; absent on legacy rows.
        ...(entry.domain ? { domain: entry.domain } : {}),
        // MM-122: the provenance marker rides through to the payload.
        ...(entry.domain_provenance ? { domain_provenance: entry.domain_provenance } : {}),
        date: entry.date,
        conv: entry.conv,
        seen_in: entry.seen_in,
        sources: entry.seen_in.length,
        ready_to_promote: promo.promote,
        reason: promo.reason,
        lifecycle: 'assumption',
      };
    });
    return { assumptions: assumptions.slice(0, limit), total: assumptions.length };
  }

  // ── resolve_assumption ────────────────────────────────────────────────────
  /**
   * resolve_assumption({ userId, id|slug, decision, new_text?, quote?, reason?, title? })
   *   decision: confirm | reject | correct | refile (MM-42 / BE-4)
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
  // MM-88 (M10-B): the lifecycle path moved verbatim into
  // product-b/resolve.js (createResolveRunner), decomposed into per-decision
  // handlers plus the shared row-mapping / attestation / persistence stages.
  // This closure is now a thin delegate; the exported surface
  // (resolve_assumption(args)) is unchanged. Lazy-required here so the
  // module graph stays acyclic (resolve.js requires the shared helpers
  // from this module).
  const resolveRunner = require(path.resolve(__dirname, 'resolve.js')).createResolveRunner({
    store,
    embedder,
    libDb,
    verifyResolveQuote,
  });
  async function resolveAssumption(args) {
    return resolveRunner.resolveAssumption(args);
  }

  // ── page republish (deterministic, no model) ──────────────────────────────
  // MM-87 (BE-15): the projection itself moved to product-b/republish.js
  // (republishPage) so rebuild.js and every future consumer share ONE
  // implementation instead of hand-rolling the derivation (finding M5:
  // merge drift). This closure function is now a thin delegate; the exported
  // surface (republishPage(userId, slug)) is unchanged.
  async function republishPage(userId, slug) {
    return republishMod.republishPage(store, userId, slug, embedder);
  }

  return {
    search_work_graph: searchWorkGraph,
    list_assumptions: listAssumptions,
    resolve_assumption: resolveAssumption,
    // MM-123 follow-up: the full projection republish (page creation +
    // facts + see_also + domains + embeddings), exposed so hosts that write
    // rows OUTSIDE this module (store_learning in mcp-server.js) can make
    // the projection follow immediately instead of duplicating the logic.
    republishPage,
  };
}

// ── helpers ─────────────────────────────────────────────────────────────────

function stripUserId(row) {
  const out = Object.assign({}, row);
  delete out.userId; // the store injects it; rows carry it as a store field
  return out;
}

// In-place row replacement at the store boundary. The store surface is
// append-only by design; a lifecycle change is the one documented exception
// and it goes through store.collection("mm_ledger") (the store's own escape
// hatch). The link_invalidate audit row appended BEFORE this call is what
// keeps the ledger honest: the old state is permanently retired, never
// edited away.
async function replaceRow(store, userId, row) {
  const doc = stripUserId(row);
  doc.userId = userId;
  // Contract enforcement (M1 fix): the escape hatch must not bypass the
  // validator. The same checkLedgerRow gate appendRow applies runs here, so
  // a malformed replacement row is rejected instead of silently replacing.
  if (typeof store.checkLedgerRow !== 'function') {
    throw new Error(
      'mcp-tools: store.checkLedgerRow is missing — the replacement row cannot be ' +
        'validated, so the write is refused (the store is the contract enforcement point)',
    );
  }
  const errors = store.checkLedgerRow(doc);
  if (errors.length) {
    throw new Error(
      `mcp-tools: replacement row rejected by contract v1 (id=${row.id}): ${errors.join('; ')}`,
    );
  }
  const coll = await store.collection('mm_ledger');
  await coll.replaceOne({ userId, id: row.id }, doc, { upsert: true });
}

// link_invalidate id for an in-place lifecycle supersession (contract 4.2
// tuple: link_invalidate | pairKey | factId; pairKey = the row id twice).
function invalidateId(factId, fromLifecycle, date) {
  const crypto = require('crypto');
  return crypto
    .createHash('md5')
    .update(['link_invalidate', factId + '|' + factId, factId, fromLifecycle, date].join('|'))
    .digest('hex')
    .slice(0, 12);
}

function dedupeEdges(edges) {
  const seen = new Set();
  const out = [];
  for (const e of edges) {
    const key = `${e.loser}->${e.winner}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out;
}

// ── tool input schemas (MCP tool inputSchema shape) ─────────────────────────
// userId is deliberately ABSENT: the MCP layer injects it from the session
// context; a caller-supplied userId is not part of the contract surface.

const SEARCH_INPUT_SCHEMA = {
  type: 'object',
  description:
    "Hybrid search over the user's memory store: semantic (injected vector leg, " +
    'absent => keyword-only) fused with exact keyword matches via Reciprocal Rank ' +
    'Fusion. Returns contract v1 SearchHit cards plus labelled superseded shadows. ' +
    'Superseded pages are hidden by default.',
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
      description: `Maximum number of hits (default: ${DEFAULT_LIMIT}, max: ${MAX_LIMIT}).`,
    },
    score_threshold: {
      type: 'number',
      minimum: 0,
      maximum: 1,
      description: 'Minimum similarity for the semantic leg only (keyword leg is threshold-free).',
    },
    include_superseded: {
      type: 'boolean',
      description:
        'Include superseded pages in the main hit list (default false; they otherwise ' +
        'appear only as shadow entries naming their winner).',
    },
    filters: {
      type: 'object',
      description:
        'Product-neutral AND-ed filters (contract §5.3). userId is injected, never set here.',
      properties: {
        scopes: {
          type: 'array',
          items: { type: 'string', enum: ['collaboration', 'person', 'context'] },
        },
        lifecycle: { type: 'string', enum: ['assumption', 'confirmed', 'tombstone', 'superseded'] },
        tags: { type: 'array', items: { type: 'string' } },
      },
      additionalProperties: false,
    },
  },
  required: ['query'],
  additionalProperties: false,
};

const LIST_ASSUMPTIONS_INPUT_SCHEMA = {
  type: 'object',
  description:
    'List open ASSUMPTIONS for the session user: inferred entries that are searchable ' +
    'but never injected until confirmed. Each row carries its source count (distinct ' +
    'conversations) and a ready_to_promote flag (C4 two-source rule). Read-only; the ' +
    'ids feed resolve_assumption.',
  properties: {
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 200,
      description: `Maximum rows (default: ${LIST_DEFAULT_LIMIT}).`,
    },
  },
  required: [],
  additionalProperties: false,
};

const RESOLVE_ASSUMPTION_INPUT_SCHEMA = {
  type: 'object',
  description:
    "Act on an assumption with the user's answer. Token-free: the decision is applied " +
    'deterministically, no model call. confirm: two-source rule promotes (or the ' +
    "user's verbatim quote attests). reject: tombstone, never resurrection. correct: " +
    "the old row tombstones and the user's new_text is stored as the attested " +
    'statement. refile: the fact moves to another subject. move: the fact ' +
    'relocates to a target page (slug moved). The affected page republishes ' +
    'immediately.',
  properties: {
    id: {
      type: 'string',
      minLength: 1,
      description:
        'The entry id from list_assumptions, or a page slug to resolve the newest live row.',
    },
    decision: {
      type: 'string',
      enum: ['confirm', 'reject', 'correct', 'refile', 'move', 'forget', 'resurrect', 'supersede'],
      description: 'What the user decided.',
    },
    title: {
      type: 'string',
      minLength: 1,
      description:
        'decision=refile: the target subject. decision=move: the target page name. Required for both.',
    },
    new_text: {
      type: 'string',
      minLength: 1,
      description:
        "decision=correct|supersede: the user's own wording of the fact. Required for correct and supersede.",
    },
    target_slug: {
      type: 'string',
      minLength: 1,
      description:
        "decision=supersede: the winner page slug (the row's own page is the loser). Optional: without it the winner slug derives from new_text.",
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
      // MM-42 (BE-4): refile requires title, same conditional shape as
      // correct/new_text and the contract's lifecycle-action schema.
      if: { properties: { decision: { const: 'refile' } }, required: ['decision'] },
      then: { required: ['title'] },
    },
    {
      // MM-55: move requires title (the target page name), same shape as refile.
      if: { properties: { decision: { const: 'move' } }, required: ['decision'] },
      then: { required: ['title'] },
    },
    {
      // MM-130: supersede requires new_text (the replacement wording), same
      // shape as correct/new_text and the contract's lifecycle-action schema.
      if: { properties: { decision: { const: 'supersede' } }, required: ['decision'] },
      then: { required: ['new_text'] },
    },
  ],
};

/** MCP inputSchema for each tool, keyed by tool name. */
function toolSchemas() {
  return {
    search_work_graph: SEARCH_INPUT_SCHEMA,
    list_assumptions: LIST_ASSUMPTIONS_INPUT_SCHEMA,
    resolve_assumption: RESOLVE_ASSUMPTION_INPUT_SCHEMA,
  };
}

// module.exports lives at the end of the file: the conversation schemas are
// const-declared below, so exporting them earlier would hit the TDZ.

// ── resolve surface: confirm / reject / correct / refile / move ─────────────
//
// resolve_assumption accepts the full contract LifecycleAction set:
// confirm|reject|correct plus refile and move (title required, applied
// WITHOUT the rejection veto, which the core doRefile implements). This
// wrapper extends the decision union additively and maps validation errors
// onto the same status codes the route produces for every decision (400
// validation, 404 not found). userId stays session-injected; the
// attestation discipline is unchanged: a refile carries no quote obligation
// because the move preserves the row's own attestation state.
function createResolveTools({ store, vectorSearch, embedder, searchConfig, libDb }) {
  // Both optional injections pass through to createMcpTools: searchConfig
  // (legWeights) so the route's yaml memory.mm.search.legWeights reach
  // fusion; libDb (the host conversation-db factory) so the resolve path can
  // verify supplied quotes against the transcript.
  const base = createMcpTools({ store, vectorSearch, embedder, searchConfig, libDb });

  async function resolveAssumption(args) {
    const a = args || {};
    if (a && (a.decision === 'refile' || a.decision === 'move')) {
      const isMove = a.decision === 'move';
      // Same validation order as the siblings: userId, id, title. All three
      // validation errors carry status 400 explicitly (the route maps
      // e.status; an un-stamped throw would surface as 500).
      requireUserId(a.userId, 'resolve_assumption');
      try {
        requireString(a.id || a.slug, 'id', 'resolve_assumption');
      } catch (e) {
        e.status = 400;
        throw e;
      }
      const title = a.title;
      if (typeof title !== 'string' || title.trim().length === 0) {
        const err = new Error(
          isMove
            ? 'resolve_assumption: decision=move requires title (the target page name, contract v1 §5.5)'
            : 'resolve_assumption: decision=refile requires title (the target subject, contract v1 §5.5)',
        );
        err.status = 400;
        throw err;
      }
      // Both branches share one status mapping (400 validation, 404 not
      // found); the union check inside base is unreachable for refile but
      // stays covered by the same handler.
      try {
        return await base.resolve_assumption({
          userId: a.userId,
          id: a.id || a.slug,
          decision: isMove ? 'move' : 'refile',
          title: title.trim(),
        });
      } catch (e) {
        if (/must be one of|must be a non-empty string|is mandatory/.test(e.message)) {
          e.status = 400;
          throw e;
        }
        if (/not found|no ledger row/i.test(e.message)) {
          e.status = 404;
          throw e;
        }
        throw e;
      }
    }
    // Siblings: map the not-found error onto 404 (previously a generic 500 at
    // the route boundary; the code is unchanged, only the status is honest).
    try {
      return await base.resolve_assumption(a);
    } catch (e) {
      // Validation errors (bad decision, missing id) are 400s; a foreign or
      // missing row is 404. Everything else stays a 500.
      if (/must be one of|must be a non-empty string|is mandatory/.test(e.message)) {
        e.status = 400;
        throw e;
      }
      if (/not found|no ledger row/i.test(e.message)) {
        e.status = 404;
        throw e;
      }
      throw e;
    }
  }

  // The wrapper extends the resolve surface; it does not replace the tool
  // surface. The route calls t.search_work_graph (POST /search) and
  // t.list_assumptions (POST /assumptions) on this object, so the base
  // tools must be spread through unchanged.
  return { ...base, resolve_assumption: resolveAssumption };
}

// ── MM-56 (BE-9): load_conversation / search_conversation ───────────────────
//
// Read-only tools over the HOST (LibreChat) db's `conversations` and
// `messages` collections. The module NEVER writes to that db: every call is
// a find/findOne. Zero model calls anywhere: this is deterministic data
// access, nothing on this path needs generating.
//
// userId discipline unchanged (binding): userId is injected by the MCP layer
// from the session context, never taken from a tool argument. The ownership
// check is folded into the query (user: userId), so a foreign id and an
// unknown id yield the SAME not-found error; the tool never leaks which.

const CONV_MAX_MESSAGES = 200; // load_conversation cap: latest N visible turns
const CONV_MAX_CHARS = 40000; // load_conversation cap: total transcript chars
const CONV_SEARCH_MAX_RESULTS = 10; // search_conversation cap
const CONV_SNIPPET_CHARS = 160; // snippet window around the match
const CONV_SCAN_MAX_CONVERSATIONS = 300; // search scan cap, newest first

/**
 * Visible text of a LibreChat message, same shape as ingest.js messageText:
 * agent replies -> `text` parts of `content[]` joined, falling back to
 * `text`; user messages -> `text`. Reimplemented locally (NOT imported) to
 * keep this module free of any coupling to the ingest pipeline.
 */
function convPartText(part) {
  if (!part || !part.text) return '';
  return typeof part.text === 'string' ? part.text : String(part.text.value || '');
}

/**
 * MM-77: normalize whitespace for a verbatim quote comparison: collapse every
 * whitespace run to a single space and trim. Token-free string compare only,
 * zero model calls.
 *
 * MM-107: also NFC-normalize. Transcripts may store decomposed forms
 * (NFD: 'a' + U+0308) while a re-emitted quote carries precomposed characters
 * (NFC: U+00E4); both sides of the comparison pass through this helper, so
 * one normalization point fixes the drift in both directions. Same treatment
 * as clean() in ingest-passes.js (MM-107).
 */
function normQuoteText(s) {
  return String(s || '')
    .replace(/\s+/g, ' ')
    .trim()
    .normalize('NFC');
}

/**
 * MM-77: verify a supplied quote against the conversation the row names.
 * Returns true only on a verbatim (whitespace-normalized) containment inside
 * the conversation's visible text, read through the ownership-checked
 * loadConversation reader. Every failure mode (no libDb factory, no conv on
 * the row, load error, no match) returns false: the caller then keeps the
 * non-attested path. This function never throws.
 */
async function verifyResolveQuote({ libDb, userId, conv, quote }) {
  try {
    if (!libDb || typeof conv !== 'string' || conv.length === 0) return false;
    const q = normQuoteText(quote);
    if (!q) return false;
    const convTools = createConversationTools({ libDb });
    const convo = await convTools.loadConversation({ userId, conversation_id: conv });
    const text = normQuoteText((convo.messages || []).map((m) => m.text).join('\n'));
    return text.includes(q);
  } catch (_) {
    return false; // fail closed: never attest on an error
  }
}

function convMessageText(m) {
  if (Array.isArray(m.content)) {
    const joined = m.content
      .filter((p) => p && p.type === 'text')
      .map(convPartText)
      .join('\n')
      .trim();
    if (joined) return joined;
  }
  return (typeof m.text === 'string' ? m.text : '').trim();
}

/**
 * Visible turns of a conversation, oldest first: Tool senders skipped,
 * empty text skipped, role from isCreatedByUser. Same shape the reference
 * loadConversation (mcp/memory/server.js) produces, minus thinking/tool
 * extraction which this surface does not expose.
 */
function convVisibleTurns(messages) {
  const turns = [];
  for (const m of messages) {
    if (m.sender === 'Tool') continue;
    const text = convMessageText(m);
    if (!text) continue;
    turns.push({
      role: m.isCreatedByUser ? 'user' : 'assistant',
      text,
      createdAt: m.createdAt,
    });
  }
  return turns;
}

/**
 * createConversationTools({ libDb })
 *   libDb: () -> MongoDB Database pointing at the HOST (LibreChat) db where
 *          `conversations` and `messages` live. READ-ONLY: this module never
 *          writes to that db.
 */
function createConversationTools(opts) {
  const options = opts || {};
  if (typeof options.libDb !== 'function') {
    throw new Error('mcp-tools: createConversationTools requires a libDb factory function');
  }
  const libDb = options.libDb;

  /**
   * loadConversation({ userId, conversation_id })
   * -> { conversationId, title, date, totalMessages, messages, truncated }
   *
   * The user field is IN the query, so a foreign id and an unknown id both
   * yield null and the identical not-found error. Caps: the newest
   * CONV_MAX_MESSAGES visible turns, then the transcript truncated from the
   * oldest side to CONV_MAX_CHARS total chars (truncated flag + turnsOmitted).
   */
  async function loadConversation(args) {
    const a = args || {};
    requireUserId(a.userId, 'load_conversation');
    const id = requireString(a.conversation_id, 'conversation_id', 'load_conversation');

    const libDbHandle = await libDb();
    const convo = await libDbHandle
      .collection('conversations')
      .findOne({ conversationId: id, user: a.userId });
    if (!convo) {
      // One error for both cases on purpose: never leak existence.
      throw new Error(
        `load_conversation: conversation not found: ${id} (not found, or not owned by this user)`,
      );
    }

    const allMsgs = await libDbHandle
      .collection('messages')
      .find({ conversationId: id })
      .sort({ createdAt: 1 })
      .toArray();

    const visible = convVisibleTurns(allMsgs);
    const totalMessages = visible.length;

    // Newest window: keep the LAST CONV_MAX_MESSAGES visible turns.
    let turns =
      totalMessages > CONV_MAX_MESSAGES
        ? visible.slice(totalMessages - CONV_MAX_MESSAGES)
        : visible;
    let turnsOmitted = totalMessages - turns.length;

    // Char cap: cut from the OLDEST side until the joined transcript fits.
    let truncated = turnsOmitted > 0;
    const totalChars = (ts) => ts.reduce((n, t) => n + t.text.length, 0);
    while (turns.length > 0 && totalChars(turns) > CONV_MAX_CHARS) {
      turns = turns.slice(1);
      turnsOmitted++;
      truncated = true;
    }
    if (turns.length === 0 && totalMessages > 0) truncated = true;

    const messages = turns.map((t) => ({
      role: t.role,
      text: t.text,
      createdAt:
        t.createdAt instanceof Date ? t.createdAt.toISOString() : String(t.createdAt || ''),
    }));

    return {
      conversationId: id,
      title: convo.title || '(untitled)',
      date: convo.updatedAt instanceof Date ? convo.updatedAt.toISOString().split('T')[0] : '',
      totalMessages,
      messages,
      truncated,
    };
  }

  /**
   * searchConversations({ userId, query, limit?, exclude_conversation_id? })
   * -> { query, results, resultCount, capped }
   *
   * v1 keyword tool: token-free, case-insensitive SUBSTRING matching in JS.
   * User input is NEVER passed to RegExp. A linear scan of the user's
   * non-archived conversations (newest first, scan cap 300) is acceptable
   * and documented as such; empty results are a normal answer, not an error.
   */
  async function searchConversations(args) {
    const a = args || {};
    requireUserId(a.userId, 'search_conversation');
    const query = requireString(a.query, 'query', 'search_conversation');
    const limit =
      Number.isInteger(a.limit) && a.limit >= 1
        ? Math.min(a.limit, CONV_SEARCH_MAX_RESULTS)
        : CONV_SEARCH_MAX_RESULTS;

    const db = await libDb();
    const convos = await db
      .collection('conversations')
      .find({ user: a.userId, isArchived: { $ne: true } })
      .sort({ updatedAt: -1 })
      .limit(CONV_SCAN_MAX_CONVERSATIONS)
      .toArray();

    const qLower = query.toLowerCase();
    const exclude =
      typeof a.exclude_conversation_id === 'string' ? a.exclude_conversation_id : null;
    const results = [];
    let capped = false;

    for (const convo of convos) {
      if (results.length >= limit) {
        capped = true;
        break;
      }
      const cid = convo.conversationId;
      if (!cid || cid === exclude) continue;

      const msgs = await db
        .collection('messages')
        .find({ conversationId: cid })
        .sort({ createdAt: 1 })
        .toArray();
      const turns = convVisibleTurns(msgs);

      // First message match wins over a title-only match for the snippet.
      let match = null; // { text, index, length }
      for (const t of turns) {
        const idx = t.text.toLowerCase().indexOf(qLower);
        if (idx !== -1) {
          match = { text: t.text, index: idx, length: query.length };
          break;
        }
      }
      const title = convo.title || '';
      const titleMatch = !match && title.toLowerCase().indexOf(qLower) !== -1;
      if (!match && !titleMatch) continue;

      let snippet;
      let matchedIn;
      if (match) {
        matchedIn = 'message';
        const half = Math.floor(CONV_SNIPPET_CHARS / 2);
        const start = Math.max(0, match.index - half);
        const end = Math.min(match.text.length, match.index + match.length + half);
        snippet =
          (start > 0 ? '…' : '') +
          match.text.slice(start, match.index) +
          '[' +
          match.text.slice(match.index, match.index + match.length) +
          ']' +
          match.text.slice(match.index + match.length, end) +
          (end < match.text.length ? '…' : '');
      } else {
        matchedIn = 'title';
        snippet = title;
      }

      results.push({
        conversationId: cid,
        title,
        date: convo.updatedAt instanceof Date ? convo.updatedAt.toISOString().split('T')[0] : '',
        matchedIn,
        snippet,
      });
    }

    return { query, results, resultCount: results.length, capped };
  }

  return { loadConversation, searchConversations };
}

// ── MM-56 inputSchemas ──────────────────────────────────────────────────────
//
// userId is deliberately absent: it is session context injected by the MCP
// layer, never a user-facing argument (same doctrine as the resolve schemas).

const LOAD_CONVERSATION_INPUT_SCHEMA = {
  type: 'object',
  description:
    'Load one conversation transcript, scoped to the session user: the user ' +
    'field is part of the ownership query, so a foreign conversation id and ' +
    'an unknown id both return the SAME not-found error (existence never ' +
    'leaks). Returns the newest 200 visible turns, truncated from the oldest ' +
    'side to 40000 total chars; the truncated flag (with turnsOmitted) is set ' +
    'when anything was cut. Tool senders and empty turns are skipped. ' +
    'Read-only; zero model calls.',
  properties: {
    conversation_id: {
      type: 'string',
      minLength: 1,
      description: 'The conversationId to load.',
    },
  },
  required: ['conversation_id'],
  additionalProperties: false,
};

const SEARCH_CONVERSATION_INPUT_SCHEMA = {
  type: 'object',
  description:
    "Keyword search over the session user's conversations. Token-free and " +
    'keyword-only: case-insensitive substring matching, no model call, user ' +
    "input never reaches a RegExp. Scans the user's NON-ARCHIVED " +
    'conversations, newest first, scan cap 300; returns at most 10 results ' +
    'with a snippet (matched substring wrapped in [ ] markers). An empty ' +
    'results array is a valid answer, not an error.',
  properties: {
    query: {
      type: 'string',
      minLength: 1,
      description: 'The keyword to search for (case-insensitive substring).',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 10,
      description: 'Maximum results (default 10, max 10).',
    },
    exclude_conversation_id: {
      type: 'string',
      description: 'Optional conversationId to exclude from the results.',
    },
  },
  required: ['query'],
  additionalProperties: false,
};

module.exports = {
  createMcpTools,
  createResolveTools,
  createConversationTools,
  toolSchemas,
  LOAD_CONVERSATION_INPUT_SCHEMA,
  SEARCH_CONVERSATION_INPUT_SCHEMA,
  // MM-88 (M10-B): the shared helpers resolve.js (createResolveRunner) needs.
  // Exported so the module graph stays acyclic: resolve.js requires THIS
  // module for them; this module lazy-requires resolve.js inside
  // createMcpTools. Additive only; nothing here was moved or renamed.
  requireUserId,
  requireString,
  stripUserId,
  replaceRow,
  invalidateId,
  verifyResolveQuote,
};
