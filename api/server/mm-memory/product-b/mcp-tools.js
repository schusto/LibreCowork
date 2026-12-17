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
const { buildSeeAlso, mergeSeeAlso } = require(
  path.resolve(__dirname, '..', 'core', 'see-also.js'),
); // MM-65 (BE-12), MM-81
const { resolveSlug, aliasMap } = require(path.resolve(__dirname, '..', 'core', 'alias.js')); // MM-67 (BE-13)
const lifecycle = require(path.resolve(__dirname, '..', 'core', 'lifecycle.js'));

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
    }
    // Page projections refine the rows: sources counts, superseded lifecycle,
    // applies_when/keywords fallbacks. A page with no matching row still
    // becomes a document (pages are projections the store owns).
    const edges = [];
    const pageBySlug = new Map();
    for (const p of pages) pageBySlug.set(p.slug, p);
    for (const p of pages) {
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
      if (convs && convs.size >= 2) {
        const doc = documents[(row.entity || {}).slug || row.id];
        if (doc) {
          doc.rowSources = Math.max(doc.rowSources || 1, convs.size);
          doc.sources = Math.max(doc.sources || 1, convs.size);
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
   * Only lifecycle=assumption rows for THIS userId. Rows are grouped by
   * statement text (the same statement recurring in a second conversation is
   * one assumption with two sources). ready_to_promote applies C4's
   * twoSourcePromotion rule without attestation (the attested path is decided
   * at resolve time, with the user's own words).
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
    const groups = new Map(); // lowercased statement -> entry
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
      const key = String(row.lesson).toLowerCase();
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
    }
    const assumptions = [...groups.values()].map((entry) => {
      const promo = lifecycle.twoSourcePromotion({
        attested: false,
        quoteVerified: false,
        seenIn: entry.seen_in,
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
  async function resolveAssumption(args) {
    const a = args || {};
    requireUserId(a.userId, 'resolve_assumption');
    const idOrSlug = requireString(a.id || a.slug, 'id', 'resolve_assumption');
    const decision = a.decision;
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

    // Resolve the target row: by id first, then by slug (all lesson rows for
    // that slug, newest first). Scoped to userId: a foreign id is "not found".
    let all = await store.listRows(a.userId, {});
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
    const rowsAfterFirst = result.rows;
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
      const slugs = [...new Set(siblings.map((r) => (r.entity && r.entity.slug) || null).filter(Boolean))];
      for (const slug of slugs) await republishPage(a.userId, slug);
      return { outcome, persisted: forgottenPersisted };
    }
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

    // Persist the ledger diff. The ledger is APPEND-ONLY: a lifecycle change
    // never edits a stored row. A row whose state changed is retired by a
    // `link_invalidate` audit row (contract 5.1: an invalidated fact can
    // never resurrect) and re-appended under a salted id carrying the new
    // state; the mapping is returned so callers can follow it. Unchanged
    // rows are skipped (appendRow would dedupe anyway).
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

    if (decision === 'correct') {
      // Surface the attested replacement row id for the caller (the id it was
      // actually persisted under, which may be salted).
      const fresh = result.rows.find((r) => r.id !== target.id && r.lesson === a.new_text);
      if (fresh) outcome.new_row_id = fresh.id;
    }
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
    return { outcome, persisted };
  }

  // ── page republish (deterministic, no model) ──────────────────────────────
  // The page projection mirrors the ledger for one slug after a decision:
  // live rows become facts, tombstoned rows stay as tombstone-marked facts
  // (the page survives; deletion never exists). No model call.
  async function republishPage(userId, slug) {
    // MM-67 (BE-13): alias indirection first. An absorbed slug republishes
    // through its CANONICAL identity: the derived see_also is built from the
    // canonical slug's ledger rows (buildSeeAlso projects link/cooccur rows
    // keyed by slug; an alias slug carries no rows of its own), and the page
    // carries `aliasOf` so readers know the projection's identity.
    const allRowsForAlias = await store.listRows(userId, {});
    const canon = resolveSlug(allRowsForAlias, slug);
    // m3 fix: filter at the query when the slug is known (republish always knows it).
    const rows = await store.listRows(userId, { entitySlug: slug });
    const scoped = rows.filter((r) => r.kind === undefined && r.entity && r.entity.slug === slug);
    // MM-119: 'forgotten' rows are deleted from the live view: excluded from
    // both live facts and the tombstone list (a forget is not a rejection;
    // the row must not reappear as a tombstone fact).
    const live = scoped.filter((r) => r.lifecycle !== 'tombstone' && r.lifecycle !== 'forgotten');
    const dead = scoped.filter((r) => r.lifecycle === 'tombstone');
    const existing = await store.getPage(userId, { slug });
    if (!scoped.length && !existing) return null; // nothing to publish

    const first = live[0] || scoped[0] || existing;
    const entity = (first && first.entity) || {};
    const scope = entity.scope || (existing && existing.scope) || 'person';
    let name = entity.name || (existing && existing.name) || slug;
    let subject = entity.subject || (existing && existing.subject);

    // MM-67: an alias page with no rows of its own takes its identity from
    // the canonical page (name/subject), so the projection reads as the
    // canonical subject wearing the alias slug.
    if (canon !== slug) {
      const canonPage = await store.getPage(userId, { slug: canon });
      if (canonPage) {
        if (!entity.name && canonPage.name) name = canonPage.name;
        if (!entity.subject && canonPage.subject) subject = canonPage.subject;
      }
    }

    // One fact per distinct statement (recurrence rows are the same fact
    // seen twice; the page shows the fact once, with the strongest state).
    const byText = new Map();
    for (const r of live) {
      const key = String(r.lesson || '').toLowerCase();
      const prev = byText.get(key);
      if (
        !prev ||
        (r.lifecycle === 'confirmed' && prev.lifecycle !== 'confirmed') ||
        r.attested === true
      ) {
        byText.set(key, r);
      }
    }
    const facts = [];
    for (const r of byText.values()) {
      const f = { text: r.lesson };
      if (r.provenance) f.provenance = r.provenance;
      if (r.quote) f.quote = r.quote;
      // A confirmed fact is stamped explicitly: the projection must show the
      // decision, not just the absence of a mark.
      if (r.lifecycle) f.lifecycle = r.lifecycle;
      if (r.attested === true) {
        f.attested = true;
        if (r.quote) f.quote = r.quote;
        if (r.quote_provenance) f.quote_provenance = r.quote_provenance;
      }
      facts.push(f);
    }
    for (const r of dead) {
      const f = { text: r.lesson, lifecycle: 'tombstone' };
      if (r.invalid_at) f.invalid_at = r.invalid_at;
      if (r.reason) f.quote_provenance = 'rejected: ' + r.reason;
      facts.push(f);
    }

    const convs = new Set(live.map((r) => r.conv).filter(Boolean));
    // MM-65 (BE-12): see_also is DERIVED, never copied stale. Rebuild from
    // the ledger (link/cooccur rows, honouring link_reject/link_invalidate)
    // and merge with any explicitly-set entries (wiki parsing): explicit
    // entries win on (type,to) collisions; ledger-derived entries are never
    // clobbered by an old projection copy.
    const allRows = allRowsForAlias;
    // MM-67 (BE-13): see_also is DERIVED from the CANONICAL slug's ledger
    // rows when this page is an alias (the ledger carries the rows under the
    // canonical entity.slug; an alias slug has none of its own).
    const derived =
      canon !== slug
        ? (buildSeeAlso(allRows)[canon] || []).filter((e) => e && e.to !== slug)
        : buildSeeAlso(allRows)[slug] || [];
    // MM-81: the merge itself lives in core/see-also.js (mergeSeeAlso) and is
    // shared with the rebuild's republish loop, so both paths produce
    // byte-identical projections for the same ledger state.
    // MM-115: derived-edge whitelist — explicit related/cooccur entries
    // without a ledger row are purged (the reference REPLACED seeAlso).
    const derivedKeys = new Set(derived.map((e) => `${e.type}|${e.to}`));
    const links = mergeSeeAlso(existing, derived, slug, derivedKeys);
    // One stamp per republish: top-level and front_matter mirror agree.
    const page_updated = new Date().toISOString();
    const page = {
      slug,
      name,
      ...(subject ? { subject } : {}),
      scope,
      status: live.length ? 'active' : 'tombstone',
      // MM-118: same semantic definition as list_assumptions. A page holds
      // assumptions when a live lesson row is unconfirmed AND not an edge
      // row, whether or not the row carries the 'assumption' stamp. Legacy
      // rows (no lifecycle field) must stamp the page too, or the pill and
      // the detail view drift (the row is invisible to the stamp filter but
      // the page was stamped by an older path).
      // MM-124: the stamp is DERIVED, not additive. The old code only ever
      // ADDED 'assumption' and never removed it, so a page whose rows were
      // all later confirmed kept a stale 'assumption' stamp (and a page
      // stamped 'confirmed' by an older path kept it while assumption rows
      // sat on it — the table-vs-content contradiction caught live 2026-12-17:
      // the table said confirmed, the detail view said assumption). One rule:
      // any unconfirmed live row -> 'assumption'; every live row confirmed ->
      // 'confirmed'; no live rows -> no stamp.
      ...(live.some(
        (r) =>
          r.kind === undefined &&
          r.lesson &&
          (r.lifecycle === 'assumption' || r.lifecycle === undefined),
      )
        ? { lifecycle: 'assumption' }
        : live.length
          ? { lifecycle: 'confirmed' }
          : {}),
      ...(live.some((r) => r.attested === true) ? { attested: true } : {}),
      // MM-120: the SET of domains the page's live facts carry (a page can
      // hold facts from several domains). Absent when no live row is stamped
      // (legacy): the review UI's 'unsegmented' bucket. Derived, never
      // accumulated (the projection is rebuilt from the ledger each republish).
      ...(
        [...new Set(live.map((r) => r.domain).filter(Boolean))].length
          ? { domains: [...new Set(live.map((r) => r.domain).filter(Boolean))].sort() }
          : {}
      ),
      facts,
      see_also: links,
      // MM-67 (BE-13): additive projection field - present only when the page
      // IS an alias (the absorbed slug names its canonical identity).
      ...(canon !== slug ? { aliasOf: canon } : {}),
      sources: Math.max(convs.size, live.length ? 1 : 0),
      fact_count: facts.length,
      // MM-41 (BE-3, contract v1.2.0): top-level `updated` stamped on EVERY
      // republish so the MM-36 staleness filter has a real publish timestamp.
      updated: page_updated,
      // `last_used` survives a republish when it exists (a republish is not a
      // usage event, but it must not erase observed usage either).
      ...(existing && existing.last_used ? { last_used: existing.last_used } : {}),
      front_matter: {
        title: name,
        scope,
        links: links.map((l) => ({ type: l.type, to: l.to })),
        // n3 fix: republished pages carry `updated` so digest.js staleness
        // markers work for resolved pages, not just imported ones.
        updated: page_updated,
        ...(existing && existing.last_used ? { last_used: existing.last_used } : {}),
      },
    };
    await store.upsertPage(userId, page);
    // MM-68 (BE-14): projection-side embedding write. Best-effort and AFTER
    // the projection is stored: a disabled/absent embedder writes nothing,
    // and an endpoint failure must never fail a republish (the page keeps its
    // old vector or none; the semantic leg degrades to keyword-only, the
    // honest state). Idempotent: same text+model replaces, never duplicates.
    if (embedder && embedder.enabled !== false && typeof embedder.upsertPage === 'function') {
      try {
        await embedder.upsertPage(userId, page);
      } catch (_) {
        /* best-effort */
      }
    }
    return page;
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
};
