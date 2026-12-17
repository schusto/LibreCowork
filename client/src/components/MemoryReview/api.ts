import { request } from 'librechat-data-provider';

/**
 * MM memory module API client (self-contained).
 *
 * Uses the shared `request` helper from librechat-data-provider so the
 * Authorization header is attached exactly like every other API call (the
 * token is set once at login via setTokenHeader). No shared package files
 * are modified; this module is the only MM-specific data access on the client.
 *
 * userId is NEVER sent from the client: every /api/mm-memory endpoint takes
 * it from the authenticated session (req.user.id) server-side.
 */

export interface MMPage {
  slug: string;
  subject?: string;
  status?: string;
  lifecycle?: string;
  facts?: Array<Record<string, unknown>>;
  seeAlso?: string[];
  [key: string]: unknown;
}

export interface MMRow {
  id: string;
  kind?: string;
  lesson?: string;
  statement?: string;
  lifecycle?: string;
  attested?: boolean;
  provenance?: { type?: string; name?: string };
  valid_from?: string;
  invalid_at?: string;
  /** Source quote carried by the ledger row, when the row has one.
   *  (Since MM-43 / BE-5 the assumptions endpoint also carries it on
   *  MMAssumption when the ledger row has one.) */
  quote?: string;
  /** Row date stamp (ledger rows carry `date`; MMRow leaves it open). */
  date?: string;
  conv?: string;
  entity?: { slug?: string; [key: string]: unknown };
  [key: string]: unknown;
}

/** One derived see_also edge on a page (MM-65 / BE-12). `type` is the edge
 *  kind the work-graph link layer assigns; `why` is the human-readable
 *  reason the edge exists (may be absent when the projection carries none). */
export interface MMRelatedEdge {
  type: 'related' | 'cooccur' | 'supersedes' | 'superseded_by' | string;
  to: string;
  why?: string;
}

export interface MMState {
  mmEnabled: boolean;
  frozenAt?: string;
  upstreamReadable: boolean;
}

export interface MMSearchHit {
  id: string;
  slug?: string;
  name?: string;
  summary?: string;
  score?: number;
  matched_via?: string[];
  [key: string]: unknown;
}

export interface MMAssumption {
  id?: string;
  ids?: string[];
  slug?: string;
  text?: string;
  statement?: string;
  subject?: string;
  scope?: string;
  date?: string;
  conv?: string;
  reason?: string;
  lifecycle?: string;
  sources?: number;
  seen_in?: string[];
  ready_to_promote?: boolean;
  /** Source quote from the ledger row, carried by the endpoint when the row
   *  has one (MM-43 / BE-5). Absent when no row in the group carries a
   *  quote: absent means never observed, never fabricated. */
  quote?: string;
  [key: string]: unknown;
}

function qs(params: Record<string, string | number | boolean | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

export const mmState = (): Promise<MMState> => request.get('/api/mm-memory/state');

/** MM-121: full-corpus facet counts for the review pills. Computed server-side
 *  over the UNFILTERED page set, so the counts never lie about the corpus the
 *  way the client's 200-page load did. */
export interface MMFacets {
  lifecycle: Record<string, number>;
  status: Record<string, number>;
  domain: Record<string, number>;
  staleness: Record<string, number>;
  total: number;
}

export const mmPages = (params: {
  status?: string;
  lifecycle?: string;
  /** MM-120: domain filter (personal | reflection | world | unsegmented). */
  domain?: string;
  limit?: number;
  offset?: number;
}): Promise<{ pages: MMPage[]; total: number; facets?: MMFacets }> =>
  request.get(`/api/mm-memory/pages${qs(params)}`);

export const mmPage = (slug: string): Promise<{ page: MMPage; rows: MMRow[] }> =>
  request.get(`/api/mm-memory/page${qs({ slug })}`);

/** GET /api/mm-memory/pages/:slug/related (MM-65 / BE-12): the page's derived
 *  see_also edges from the work-graph link layer. Read-only; 404 on an
 *  unknown slug (the caller degrades to hiding the section, never crashes). */
export const mmPageRelated = (slug: string): Promise<{ slug: string; see_also: MMRelatedEdge[] }> =>
  request.get(`/api/mm-memory/pages/${encodeURIComponent(slug)}/related`);

/** MM-64 (UI-14): one page row for the grouping input — the fields the pure
 *  grouping module reads. see_also rides the projection (MM-65) when present;
 *  the panel also merges the bulk related-graph endpoint's edges in. */
export interface MMGroupInput {
  slug: string;
  subject?: string;
  see_also?: MMRelatedEdge[];
  [key: string]: unknown;
}

/** GET /api/mm-memory/related-graph (MM-64 / UI-14): every page's see_also
 *  edges in ONE round trip (one store.listPages call, slug-sorted — the same
 *  ordering the projection already guarantees). Read-only; the client groups
 *  locally and must degrade to flat rendering when this endpoint is absent
 *  (404) or fails. */
export const mmRelatedGraph = (): Promise<{
  nodes: Array<{ slug: string; see_also: MMRelatedEdge[] }>;
  total: number;
}> => request.get('/api/mm-memory/related-graph');

/** One alias verdict row touching a slug (MM-67 / BE-13). `kind` is
 *  'alias' (the merge) or 'alias_revoke' (the un-merge); `old` is the
 *  absorbed side, `new` the canonical side of that verdict (endpoint order,
 *  alphabetical); rows are oldest first. */
export interface MMAliasRow {
  kind: 'alias' | 'alias_revoke' | string;
  date?: string;
  old?: string;
  new?: string;
  why?: string;
}

/** GET /api/mm-memory/pages/:slug/aliases (MM-67 / BE-13): the page's alias
 *  state, resolved live from the ledger verdict rows. `canonical` equals
 *  `slug` when the page is NOT an alias; `aliasOf` is only present when
 *  isAlias is true. 404 on an unknown slug (the caller degrades to hiding
 *  the section, never crashes). */
export const mmPageAliases = (
  slug: string,
): Promise<{
  slug: string;
  canonical: string;
  isAlias: boolean;
  aliasOf?: string;
  rows: MMAliasRow[];
}> => request.get(`/api/mm-memory/pages/${encodeURIComponent(slug)}/aliases`);

/** POST /api/mm-memory/pages/:slug/alias-revoke (MM-67 / BE-13): appends a
 *  kind=alias_revoke verdict row (the older alias row is never rewritten).
 *  409 when the slug has no live alias (nothing to revoke); 404 unknown. */
export const mmAliasRevoke = (
  slug: string,
): Promise<{
  slug: string;
  revoked: boolean;
  row: MMAliasRow;
}> => request.post(`/api/mm-memory/pages/${encodeURIComponent(slug)}/alias-revoke`, {});

export const mmSearch = (body: {
  query: string;
  limit?: number;
  score_threshold?: number;
  include_superseded?: boolean;
}): Promise<{ hits: MMSearchHit[]; shadows?: unknown[] }> =>
  request.post('/api/mm-memory/search', body);

export const mmAssumptions = (body: {
  limit?: number;
  /** MM-117: server-side per-page filter; the detail view passes its slug so
   *  pages whose statement groups fall past the list cap still show cards. */
  slug?: string;
}): Promise<{ assumptions: MMAssumption[]; total: number }> =>
  request.post('/api/mm-memory/assumptions', body);

// ── prompts / config surface (card MM-40 / UI-4) ─────────────────────────────

/** The three prompt slots the module knows (prompt-store SLOTS). */
export type MMPromptSlot = 'memory-extraction' | 'agent-improvement' | 'personal-learning';

export interface MMPromptEntry {
  slot: MMPromptSlot | string;
  text: string;
  /** 'revision' means a user/admin revision supersedes the default. */
  source: 'default' | 'revision';
  createdBy?: string;
  validFrom?: string | null;
  [key: string]: unknown;
}

/** GET /api/mm-memory/prompts — `overridable` IS the adminEditable flag. */
export interface MMPromptsResponse {
  prompts: MMPromptEntry[];
  overridable: boolean;
}

/** A stored revision row (prompt-store doc shape: seq-ordered, oldest first
 *  from getHistory). The seq-0 'seed' row IS the default text. */
export interface MMPromptRevision {
  slot?: string;
  text: string;
  validFrom: string;
  seq: number;
  createdBy: 'seed' | 'admin' | 'user' | string;
  [key: string]: unknown;
}

export interface MMPromptSlotLabelKey {
  slot: MMPromptSlot | string;
}

/** GET /api/mm-memory/config — read-only deployment config (MM-40). */
export interface MMConfigResponse {
  passes: {
    extraction: boolean;
    agentImprovement: boolean;
    personalLearning: boolean;
    /** MM-70: the LLM link judge ceiling (nested linkGrowth.judgeEnabled). */
    linkJudge: boolean;
  };
  defaultsProvenance: Record<string, 'file' | 'yaml'>;
}

/** The ingestion pass keys, shared by the ceiling and user objects
 *  (MM-48; MM-70 adds linkJudge). Same keys as MMConfigResponse.passes. */
export interface MMPassFlags {
  extraction: boolean;
  agentImprovement: boolean;
  personalLearning: boolean;
  /** MM-70: the LLM link judge (memory.mm.ingest.passes.linkGrowth.judgeEnabled
   *  is the ceiling). The deterministic linkage stays background: no toggle. */
  linkJudge: boolean;
}

/** GET /api/mm-memory/pass-prefs (MM-48): the deployment config is the
 *  admin CEILING; `user` holds the effective booleans for the logged-in
 *  user (ceiling values when the user has no stored doc). */
export interface MMPassPrefsResponse {
  ceiling: MMPassFlags;
  user: MMPassFlags;
}

/** PUT /api/mm-memory/pass-prefs response: the server clamps attempts to
 *  enable a config-disabled pass to false and names them in `clamped`. */
export interface MMPassPrefsPutResponse {
  ceiling: MMPassFlags;
  user: MMPassFlags;
  clamped: string[];
}

/** POST /api/mm-memory/rebuild { mode: 'estimate' } response. */
export interface MMRebuildEstimate {
  mode: 'estimate';
  scope: 'user' | 'all';
  users: number;
  totals: {
    conversations: number;
    estimated_new_calls: number;
    estimated_input_tokens: number;
    estimated_output_tokens: number;
    estimated_total_tokens: number;
  };
  plans: unknown;
  requires_confirmation: boolean;
  note: string;
}

/** POST /api/mm-memory/rebuild { confirm: true } run summary (per-user rows). */
export interface MMRebuildSummary {
  status: string;
  mode: 'run';
  users: Array<{
    userId: string;
    conversations: number;
    proposals: number;
    persisted: number;
    failedRows: number;
    pointersReStamped: number;
  }>;
  meter: unknown;
  note: string;
}

export const mmPrompts = (): Promise<MMPromptsResponse> => request.get('/api/mm-memory/prompts');

export const mmPromptHistory = (
  slot: string,
): Promise<{ slot: string; history: MMPromptRevision[] }> =>
  request.get(`/api/mm-memory/prompts/${encodeURIComponent(slot)}/history`);

export const mmPromptSave = (slot: string, text: string): Promise<{ revision: MMPromptRevision }> =>
  request.post(`/api/mm-memory/prompts/${encodeURIComponent(slot)}`, { text });

export const mmConfig = (): Promise<MMConfigResponse> => request.get('/api/mm-memory/config');

/** GET /api/mm-memory/pass-prefs — ceiling + effective per-user state (MM-48). */
export const mmPassPrefs = (): Promise<MMPassPrefsResponse> =>
  request.get('/api/mm-memory/pass-prefs');

/** PUT /api/mm-memory/pass-prefs — write the user's pass preferences; the
 *  server clamps to the ceiling and reports forced-off passes in `clamped`. */
export const mmPutPassPrefs = (passes: Partial<MMPassFlags>): Promise<MMPassPrefsPutResponse> =>
  request.put('/api/mm-memory/pass-prefs', { passes });

export const mmRebuildEstimate = (): Promise<MMRebuildEstimate> =>
  request.post('/api/mm-memory/rebuild', { mode: 'estimate' });

export const mmRebuildRun = (): Promise<MMRebuildSummary> =>
  request.post('/api/mm-memory/rebuild', { confirm: true });

export const mmResolve = (body: {
  id?: string;
  slug?: string;
  decision: 'confirm' | 'reject' | 'correct' | 'refile' | 'move' | 'forget' | 'resurrect';
  /** decision=refile: the target subject (MM-42 / BE-4). Required for refile.
   *  decision=move (MM-54): the target page name. Required for move. */
  title?: string;
  new_text?: string;
  quote?: string;
  reason?: string;
}): Promise<{ outcome: unknown; persisted: boolean }> =>
  request.post('/api/mm-memory/resolve', body);
