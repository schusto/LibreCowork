import { useCallback, useEffect, useMemo, useState } from 'react';
import { X, AlertCircle, CircleHelp } from 'lucide-react';
import { Button, Spinner, useToastContext, TooltipAnchor } from '@librechat/client';
import {
  mmAliasRevoke,
  mmAssumptions,
  mmPages,
  mmPage,
  mmPageAliases,
  mmPageRelated,
  mmResolve,
  MMAliasRow,
  MMAssumption,
  MMPage,
  MMRelatedEdge,
  MMRow,
} from './api';
import { tokenize } from './grouping';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/**
 * Right-hand detail / lifecycle region (MM-37 / UI-3).
 *
 * Renders everything the review UI knows about one selected page, from two
 * sources:
 *   - GET /api/mm-memory/page?slug=...  -> the page's ledger rows (bi-temporal
 *     fields, the source quote, superseded shadows)
 *   - POST /api/mm-memory/assumptions   -> assumption entries whose slug
 *     matches the selected page (since MM-43 / BE-5 the endpoint carries the
 *     source quote when the ledger row has one; this component still sources
 *     the quote from the /page ledger rows, unchanged, and says so instead of
 *     inventing one when no row carries it)
 *
 * Selection contract from MM-36 is preserved: { page, onClose }; onResolved
 * fires after every successful resolve so the host can refresh the center
 * table.
 *
 * Honest-gap notes (do NOT "fix" in the UI):
 *   - quote: mm-quote-missing is rendered explicitly, never a fabricated
 *     quote. (MM-43 / BE-5: list_assumptions now carries the quote when the
 *     ledger row has one; rewiring this component to read it from the
 *     assumptions payload was deliberately NOT done here, the card only
 *     required the payload to carry it.)
 *
 * MM-42 (BE-4): the refile action is live. POST /resolve accepts
 * decision=refile with a title (the target subject); the submit wires through
 * the same act() plumbing as confirm/correct. The former permanent
 * mm-refile-unavailable notice is gone because the gap it described is gone.
 *
 * MM-50 (UI-5d): per-statement recurrence display (ids[]/seen_in from the
 * list_assumptions payload; nothing is rendered that is not on the wire) and
 * a refile target picker merged with the subjects from GET /pages, free text
 * allowed, plus the honest relabel note (refile relabels the entry's subject
 * on the SAME page; it does not move pages).
 *
 * MM-52 (UI-7): this card is now the ONLY decision surface (the center queue
 * is read-only triage). The correct editor opens pre-filled with the current
 * statement: the stored attested wording outranks the algorithmic phrasing,
 * so the user edits the fact instead of retyping it. The MM-50 refile
 * datalist was REPLACED by a custom suggestion dropdown: a datalist cannot
 * open programmatically, cannot rank, and cannot annotate, while the
 * 2026-12-11 finding requires ranked suggestions visible on panel open,
 * before any typing. Suggestions rank by token overlap with the statement +
 * subject; free text remains the backup path and the submit path is
 * unchanged.
 */

type LoadPhase = 'loading' | 'ready' | 'error';

/** MM-65 (scope D): explicit map from see_also edge type to its i18n key,
 *  so the localize() call stays type-checked (template-literal keys are not
 *  assignable to TranslationKeys). An unknown edge type falls back to the
 *  generic 'related' label rather than rendering a raw key. */
const RELATED_TYPE_KEY: Record<string, string> = {
  related: 'com_ui_mm_review_detail_related_type_related',
  cooccur: 'com_ui_mm_review_detail_related_type_cooccur',
  supersedes: 'com_ui_mm_review_detail_related_type_supersedes',
  superseded_by: 'com_ui_mm_review_detail_related_type_superseded_by',
};

interface DetailData {
  rows: MMRow[];
  assumptions: MMAssumption[];
}

/** Per-card inline UI state (reject confirmation, correction text, refile). */
interface CardUi {
  confirmingReject?: boolean;
  /** MM-119: forget confirm state (two-step, the reject pattern: forget is
   *  destructive — the fact leaves the live store). */
  confirmingForget?: boolean;
  rejectReason?: string;
  correcting?: boolean;
  newText?: string;
  refileOpen?: boolean;
  refileSubject?: string;
  refileNote?: string;
  /** MM-52: suggestion dropdown visibility, independent of refileOpen so
   *  Escape can close the list without closing the panel. */
  refileListOpen?: boolean;
  /** MM-52: keyboard-highlighted suggestion index, -1 = none. */
  refileHighlight?: number;
}

export default function DetailRegion({
  page,
  onClose,
  onResolved,
  onNavigateToSlug,
}: {
  page: MMPage | null;
  onClose: () => void;
  onResolved?: () => void;
  /** MM-65 (scope D): optional host hook that navigates the selection to a
   *  related page by slug (see_also row click). When absent, related slugs
   *  render as plain text instead of buttons. */
  onNavigateToSlug?: (slug: string) => void;
}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const [phase, setPhase] = useState<LoadPhase>('loading');
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<DetailData>({ rows: [], assumptions: [] });
  const [showSuperseded, setShowSuperseded] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [ui, setUi] = useState<Record<string, CardUi>>({});
  /** Page subjects from GET /pages, loaded once per region mount (MM-50).
   *  A failure here must never block the detail region: the picker then
   *  simply offers the assumption/page subjects it already has. */
  const [pageSubjects, setPageSubjects] = useState<string[]>([]);
  /** MM-65 (scope D): the page's derived see_also edges, loaded per selected
   *  slug. Empty array = no edges (section hidden); a fetch failure also
   *  leaves it empty: the section hides, the region never crashes. */
  const [related, setRelated] = useState<MMRelatedEdge[]>([]);
  /** MM-67 (scope 4): the page's alias state, loaded per selected slug like
   *  the related edges. `null` = not loaded or fetch failed: the Alias
   *  section hides, the region never crashes. A fetch failure must not flip
   *  the region into the error phase (same graceful pattern as Related). */
  const [aliases, setAliases] = useState<{
    canonical: string;
    isAlias: boolean;
    aliasOf?: string;
    rows: MMAliasRow[];
  } | null>(null);
  /** MM-67: revoke confirm state (two-step, the reject pattern) and the
   *  inline error slot for a failed revoke (409 / network). */
  const [confirmingRevoke, setConfirmingRevoke] = useState(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  const slug = page?.slug ?? null;

  const load = useCallback(() => {
    if (!slug) return;
    setPhase('loading');
    setError(null);
    // MM-117: fetch THIS page's assumptions server-side. The old call fetched
    // limit:200 globally and filtered by slug client-side, so pages whose
    // statement groups fell past 200 showed "No assumptions await review"
    // while the filter said the page had assumptions.
    Promise.all([mmPage(slug), mmAssumptions({ limit: 200, slug })])
      .then(([pageRes, assumptionRes]) => {
        const rows = pageRes.rows ?? [];
        const assumptions = (assumptionRes.assumptions ?? []).filter(
          (a) => (a.slug ?? '') === slug,
        );
        setData({ rows, assumptions });
        setPhase('ready');
      })
      .catch((e) => {
        setData({ rows: [], assumptions: [] });
        setError((e?.message as string) ?? String(e));
        setPhase('error');
      });
  }, [slug]);

  useEffect(() => {
    setShowSuperseded(false);
    setUi({});
    load();
  }, [load]);

  /** MM-65 (scope D): load the see_also edges per selected slug. Separate
   *  from load() on purpose: a related-fetch failure (including the 404 on
   *  an unknown slug) must not flip the region into the error phase; the
   *  section simply does not render. */
  useEffect(() => {
    if (!slug) {
      setRelated([]);
      return;
    }
    let cancelled = false;
    mmPageRelated(slug)
      .then((res) => {
        if (cancelled) return;
        setRelated(Array.isArray(res.see_also) ? res.see_also : []);
      })
      .catch(() => {
        if (!cancelled) setRelated([]);
      });
    return () => {
      cancelled = true;
    };
  }, [slug]);

  /** MM-67 (scope 4): load the alias state per selected slug. Separate from
   *  load() on purpose: an aliases-fetch failure (including the 404 on an
   *  unknown slug) must not flip the region into the error phase; the
   *  section simply does not render. */
  useEffect(() => {
    setConfirmingRevoke(false);
    setRevokeError(null);
    if (!slug) {
      setAliases(null);
      return;
    }
    let cancelled = false;
    mmPageAliases(slug)
      .then((res) => {
        if (cancelled) return;
        setAliases({
          canonical: res.canonical,
          isAlias: res.isAlias === true,
          aliasOf: res.aliasOf,
          rows: Array.isArray(res.rows) ? res.rows : [],
        });
      })
      .catch(() => {
        if (!cancelled) setAliases(null);
      });
    return () => {
      cancelled = true;
    };
  }, [slug]);

  /** MM-50: load page subjects once per region mount for the refile picker
   *  (cheap: one GET, capped at the endpoint's default page size). */
  useEffect(() => {
    let cancelled = false;
    mmPages({ limit: 200 })
      .then((res) => {
        if (cancelled) return;
        const set = new Set<string>();
        for (const pg of res.pages ?? []) {
          const subj = (pg.subject as string) || (pg.name as string);
          if (typeof subj === 'string' && subj) set.add(subj);
        }
        setPageSubjects(Array.from(set).sort());
      })
      .catch(() => {
        /* picker degrades to the local subjects; never blocks the region */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const keyOf = (a: MMAssumption) => a.id ?? a.slug ?? a.text ?? '';

  /** MM-54: per-row inline UI state key (reject/supersede/move boxes). */
  const rowKey = (r: MMRow) => 'row:' + r.id;

  /** Ledger rows for the selected slug (the endpoint already filters, but we
   *  stay defensive: entity.slug, when present, must match). */
  const pageRows = useMemo(
    () =>
      data.rows.filter(
        (r) => !r.entity || typeof r.entity.slug !== 'string' || r.entity.slug === slug,
      ),
    [data.rows, slug],
  );

  const visibleRows = useMemo(
    () => (showSuperseded ? pageRows : pageRows.filter((r) => r.lifecycle !== 'superseded')),
    [pageRows, showSuperseded],
  );
  const supersededCount = pageRows.filter((r) => r.lifecycle === 'superseded').length;

  /** Distinct subjects for the refile select: assumption subjects plus the
   *  selected page's own subject, deduplicated and sorted. */
  const distinctSubjects = useMemo(() => {
    const set = new Set<string>();
    for (const a of data.assumptions) if (a.subject) set.add(a.subject);
    for (const r of pageRows) {
      const s = (r as Record<string, unknown>).subject;
      if (typeof s === 'string' && s) set.add(s);
    }
    if (page?.subject) set.add(page.subject as string);
    // MM-50: merge the subjects from GET /pages so the refile picker offers
    // real existing page subjects, not just the ones on this page.
    for (const s of pageSubjects) set.add(s);
    return Array.from(set).sort();
  }, [data.assumptions, pageRows, page, pageSubjects]);

  /** MM-52 (UI-7): ranked refile suggestions for one assumption card.
   *  Seed = the statement text plus the assumption subject. Rank = token
   *  overlap (lowercased tokens of length >= 3) between the seed and the
   *  candidate subject, ties broken alphabetically; top 8. The current page
   *  subject is kept in the list but marked current, never dropped: it is a
   *  legitimate relabel target and the annotation is the honest signal.
   *  Free text in the input remains the backup path for new subjects. */
  /** MM-119 IMPROVE (Erik 2026-12-17): the refile text field performs a SEARCH
   *  over the live page subjects instead of only offering the pre-identified
   *  places. Typing ranks existing subjects by token overlap with the typed
   *  text; the FIRST item in the result window is ALWAYS a bold "Create new
   *  page <typed text>" (selecting it files to a new page with that title).
   *  The automatic suggestions (refileSuggestionsFor, on open) are unchanged.
   *
   *  MM-119 batch-1 review fix (Erik 2026-12-18): the match is now PREFIX
   *  matching, not whole-word equality: typing 'syst' surfaces pages whose
   *  tokens start with 'syst' (e.g. a subject containing 'system'). The
   *  tokenizer is the SHARED one (grouping.ts tokenize, mirroring
   *  core/search.js tokenize; the MM-81 lesson: one implementation, every
   *  host uses it), and the minimum prefix length stays 3 (the existing
   *  scorer's minTokenLength rule) so short fragments add no noise. */
  const refileSearchFor = useCallback(
    (typed: string): Array<{ subject: string; current: boolean; createNew: boolean }> => {
      const trimmed = typed.trim();
      const result: Array<{ subject: string; current: boolean; createNew: boolean }> = [];
      // The bold create-new item is ALWAYS first, whenever something is typed.
      if (trimmed) {
        result.push({ subject: trimmed, current: false, createNew: true });
      }
      if (!trimmed) return result;
      const typedTokens = tokenize(trimmed);
      if (!typedTokens.length) return result;
      const currentSubject = (page?.subject as string) ?? '';
      const scored = distinctSubjects
        .map((subject) => {
          let overlap = 0;
          for (const t of tokenize(subject)) {
            if (typedTokens.some((q) => t.startsWith(q) || q.startsWith(t))) overlap += 1;
          }
          return { subject, overlap, current: subject === currentSubject };
        })
        .filter((c) => c.overlap > 0)
        .sort((x, y) => y.overlap - x.overlap || x.subject.localeCompare(y.subject))
        .slice(0, 8)
        .map(({ subject, current }) => ({ subject, current, createNew: false }));
      return result.concat(scored);
    },
    [distinctSubjects, page],
  );

  const refileSuggestionsFor = useCallback(
    // MM-54: widened to any seed source (assumption or ledger row); only
    // .text/.statement/.subject are read, so MMRow seeds work unchanged.
    (a: {
      text?: string;
      statement?: string;
      subject?: string;
    }): Array<{
      subject: string;
      current: boolean;
    }> => {
      // MM-119 batch-1 review fix: the private tokensOf is gone; the SHARED
      // tokenizer (grouping.ts, mirrors core/search.js) is used here too.
      // Exact token equality stays for the automatic suggestions; only the
      // typed search (refileSearchFor) does prefix matching.
      const seedTokens = tokenize(
        ((a.text as string) || (a.statement as string) || '') + ' ' + (a.subject ?? ''),
      );
      const seedSet = new Set(seedTokens);
      const currentSubject = (page?.subject as string) ?? '';
      return distinctSubjects
        .map((subject) => {
          let overlap = 0;
          for (const t of tokenize(subject)) if (seedSet.has(t)) overlap += 1;
          return { subject, overlap, current: subject === currentSubject };
        })
        .filter((c) => c.overlap > 0 || c.current)
        .sort((x, y) => y.overlap - x.overlap || x.subject.localeCompare(y.subject))
        .slice(0, 8)
        .map(({ subject, current }) => ({ subject, current }));
    },
    [distinctSubjects, page],
  );

  /** Best-effort ledger row for an assumption: match on row id first, then
   *  on ids[], so bi-temporal fields and the quote can be attached. */
  const rowForAssumption = useCallback(
    (a: MMAssumption): MMRow | undefined => {
      if (!a.ids?.length && !a.id) return undefined;
      const wanted = new Set<string>([...(a.ids ?? []), ...(a.id ? [a.id] : [])]);
      return pageRows.find((r) => wanted.has(r.id));
    },
    [pageRows],
  );

  const patchUi = (key: string, patch: CardUi) =>
    setUi((cur) => ({ ...cur, [key]: { ...cur[key], ...patch } }));

  /** Run a resolve call; on success refresh this region and the center list.
   *  MM-54: shared by assumptions (act) and ledger rows (actRow); the key
   *  only namespaces the inline UI state and the busy flag. */
  const runResolve = (
    id: string | undefined,
    key: string,
    // 'move' is the MM-54 per-row decision; the api client type still lists
    // only the assumption decisions, so this is the one widened spot.
    decision: ResolveDecision,
    extra?: Record<string, string>,
  ) => {
    setBusyKey(key);
    // The api client type still lists only the assumption decisions; 'move'
    // is accepted by the server resolve surface (MM-54 brief). Widening the
    // shared api.ts is out of scope here, so the one boundary cast lives.
    mmResolve({ id, decision, ...extra })
      .then((res) => {
        // MM-115 follow-up: confirm only promotes under the two-source rule or
        // a verified attestation (core/lifecycle.js). A non-promoted confirm
        // is NOT a success: surface the core's reason instead of a false
        // "applied" toast (Erik 2026-12-16: confirms stayed assumptions).
        const outcome = (res && (res as { outcome?: unknown }).outcome) as
          | { promoted?: boolean; reason?: string }
          | undefined;
        const notPromoted = decision === 'confirm' && outcome && outcome.promoted === false;
        showToast({
          message: notPromoted
            ? localize('com_ui_mm_review_assumption_not_promoted', {
                decision,
                reason: outcome && outcome.reason ? outcome.reason : 'unknown',
              })
            : localize('com_ui_mm_review_assumption_applied', { decision }),
          status: notPromoted ? 'error' : 'success',
        });
        setUi((cur) => ({ ...cur, [key]: {} }));
        load();
        onResolved?.();
      })
      .catch((e) =>
        showToast({
          message: localize('com_ui_mm_review_assumption_failed', {
            decision,
            error: (e?.message as string) ?? String(e),
          }),
          status: 'error',
        }),
      )
      .finally(() => setBusyKey(null));
  };

  /** MM-54: 'move' joins the resolve vocabulary for per-row decisions.
   *  MM-130: 'supersede' joins too (recorded as supersede, never correct). */
  type ResolveDecision =
    | 'confirm'
    | 'reject'
    | 'correct'
    | 'refile'
    | 'move'
    | 'forget'
    | 'resurrect'
    | 'supersede';

  const act = (
    a: MMAssumption,
    decision: 'confirm' | 'reject' | 'correct' | 'refile',
    extra?: Record<string, string>,
  ) => runResolve(a.id ?? a.slug, keyOf(a), decision, extra);

  /** MM-54: resolve for a ledger row, addressed by its row id. */
  const actRow = (r: MMRow, decision: ResolveDecision, extra?: Record<string, string>) =>
    runResolve(r.id, rowKey(r), decision, extra);

  /** MM-67 (scope 4): revoke the live alias on this slug. POST appends the
   *  alias_revoke verdict row; on success the aliases section is refetched
   *  (the section then hides: canonical === slug). On 409 / error an inline
   *  message shows, the region never crashes. */
  const doRevokeAlias = () => {
    if (!slug) return;
    setBusyKey('alias-revoke');
    setRevokeError(null);
    mmAliasRevoke(slug)
      .then(() => {
        setConfirmingRevoke(false);
        showToast({
          message: localize('com_ui_mm_review_detail_alias_revoked'),
          status: 'success',
        });
        return mmPageAliases(slug);
      })
      .then((res) => {
        setAliases({
          canonical: res.canonical,
          isAlias: res.isAlias === true,
          aliasOf: res.aliasOf,
          rows: Array.isArray(res.rows) ? res.rows : [],
        });
      })
      .catch((e) => {
        setRevokeError((e?.message as string) ?? String(e));
      })
      .finally(() => setBusyKey(null));
  };

  /** The verdict row that created THIS page's alias: the newest `kind=alias`
   *  row naming the canonical as `new` (the absorbed side is this slug).
   *  Nothing is rendered that is not on the wire: no row -> no why/date. */
  const aliasVerdictRow = useMemo(() => {
    if (!aliases?.isAlias || !slug) return undefined;
    const aliasRows = (aliases.rows ?? []).filter(
      (r) => r.kind === 'alias' && r.new === aliases.canonical,
    );
    return aliasRows.length ? aliasRows[aliasRows.length - 1] : undefined;
  }, [aliases, slug]);

  if (!page) return null;

  return (
    <div
      data-testid="mm-detail-region"
      className="border-border-medium flex h-full flex-col gap-3 overflow-y-auto rounded-lg border p-4"
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-text-primary truncate text-sm font-medium">
            {(page.subject as string) || slug}
          </h3>
          <p className="text-text-secondary text-xs">{slug}</p>
        </div>
        <Button
          variant="ghost"
          size="icon"
          className="size-8 shrink-0"
          aria-label={localize('com_ui_mm_review_detail_close')}
          onClick={onClose}
        >
          <X className="size-4" aria-hidden="true" />
        </Button>
      </div>

      {phase === 'loading' && (
        <div
          role="status"
          data-testid="mm-detail-loading"
          className="flex items-center justify-center gap-2 p-4"
        >
          <Spinner size={20} />
          <span className="sr-only">{localize('com_ui_mm_review_detail_loading')}</span>
        </div>
      )}

      {phase === 'error' && (
        <div
          data-testid="mm-detail-error"
          role="alert"
          className="border-border-medium bg-surface-secondary rounded-md border p-3 text-center"
        >
          <AlertCircle className="text-text-secondary mx-auto mb-2 size-5" aria-hidden="true" />
          <p className="text-text-primary text-sm">
            {localize('com_ui_mm_review_detail_load_failed')}
          </p>
          {error && <p className="text-text-secondary mt-1 text-xs">{error}</p>}
          <Button size="sm" variant="outline" className="mt-2" onClick={load}>
            {localize('com_ui_mm_review_retry')}
          </Button>
        </div>
      )}

      {phase === 'ready' && (
        <>
          {data.assumptions.length === 0 && (
            <p data-testid="mm-detail-empty" className="text-text-secondary text-xs">
              {localize('com_ui_mm_review_detail_empty')}
            </p>
          )}

          {/* MM-116: workflow doctrine note. Confirm acts on the STATEMENT
              (all occurrences); rows must be cleaned (reject/move/supersede)
              first so the card reflects only what should remain. */}
          {data.assumptions.length > 0 && (
            <div className="border-border-medium flex items-center gap-1 border-b pb-2">
              <span className="text-text-secondary text-xs font-medium">
                {localize('com_ui_mm_review_detail_doctrine_title')}
              </span>
              <TooltipAnchor
                description={localize('com_ui_mm_review_detail_doctrine_help')}
                side="top"
                render={
                  <button
                    type="button"
                    className="text-text-secondary hover:text-text-primary rounded p-0.5"
                    aria-label={localize('com_ui_mm_review_help_aria', {
                      target: localize('com_ui_mm_review_detail_doctrine_title'),
                    })}
                    data-testid="mm-doctrine-help"
                  >
                    <CircleHelp className="size-3.5" aria-hidden="true" />
                  </button>
                }
              />
            </div>
          )}

          {/* Assumption detail cards */}
          <ul className="text-text-primary space-y-3">
            {data.assumptions.map((a) => {
              const key = keyOf(a);
              const row = rowForAssumption(a);
              const quote = row?.quote;
              const cardUi = ui[key] ?? {};
              const busy = busyKey === key;
              const statement = (a.text as string) || (a.statement as string) || key;
              return (
                <li
                  key={key}
                  data-testid={`mm-assumption-card-${key}`}
                  className="border-border-medium rounded-md border p-2"
                >
                  <p className="text-text-primary text-sm">{statement}</p>

                  {/* kind + lifecycle chip */}
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
                    <span className="text-text-secondary">
                      {localize('com_ui_mm_review_detail_kind')}
                    </span>
                    <span className="bg-surface-hover text-text-primary rounded-full px-1.5 py-0.5">
                      {localize('com_ui_mm_review_detail_kind_assumption')}
                    </span>
                    <span className="text-text-secondary">
                      {localize('com_ui_mm_review_detail_lifecycle_label')}
                    </span>
                    <span
                      data-testid={`mm-lifecycle-chip-${a.lifecycle ?? 'unknown'}`}
                      className="bg-surface-hover text-text-primary rounded-full px-1.5 py-0.5"
                    >
                      {a.lifecycle ?? '—'}
                    </span>
                  </div>

                  {/* subject / scope / date */}
                  {(a.subject || a.scope || a.date) && (
                    <div className="text-text-secondary mt-1 flex flex-wrap gap-x-2 text-xs">
                      {a.subject && <span>{a.subject}</span>}
                      {a.scope && <span>{a.scope}</span>}
                      {a.date && <span>{a.date}</span>}
                    </div>
                  )}

                  {/* provenance: two-source ready vs single-source */}
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
                    {a.ready_to_promote ? (
                      <span className="bg-status-success-subtle text-status-success rounded px-1.5 py-0.5">
                        {localize('com_ui_mm_review_detail_two_source_ready')}
                      </span>
                    ) : (
                      <span className="text-text-secondary">
                        {localize('com_ui_mm_review_detail_single_source')}
                      </span>
                    )}
                    {a.seen_in && a.seen_in.length > 0 && (
                      <span className="text-text-secondary">
                        {localize('com_ui_mm_review_detail_seen_in', {
                          count: a.seen_in.length,
                        })}
                      </span>
                    )}
                  </div>

                  {/* bi-temporal fields when the matching ledger row has them */}
                  {(row?.valid_from || row?.invalid_at) && (
                    <div className="text-text-secondary mt-1 flex flex-wrap gap-x-2 text-xs">
                      {row?.valid_from && (
                        <span>
                          {localize('com_ui_mm_review_detail_valid_from', {
                            date: row.valid_from,
                          })}
                        </span>
                      )}
                      {row?.invalid_at && (
                        <span>
                          {localize('com_ui_mm_review_detail_invalid_at', {
                            date: row.invalid_at,
                          })}
                        </span>
                      )}
                    </div>
                  )}

                  {/* source quote: verbatim from the ledger row, or an explicit
                      "not available" note. Never fabricated. */}
                  {quote ? (
                    <blockquote
                      data-testid="mm-source-quote"
                      className="border-border-medium mt-2 border-s-2 ps-2 text-xs italic"
                    >
                      {quote}
                    </blockquote>
                  ) : (
                    <p data-testid="mm-quote-missing" className="text-text-secondary mt-2 text-xs">
                      {localize('com_ui_mm_review_detail_quote_missing')}
                    </p>
                  )}

                  {/* MM-50: recurrence indicator. Only what the payload
                      actually carries: ids[] length for the statement group,
                      seen_in conv ids for the conversations. Never invented. */}
                  {((a.ids && a.ids.length > 1) || (a.seen_in && a.seen_in.length > 1)) && (
                    <p
                      data-testid={`mm-recurrence-${key}`}
                      className="text-text-secondary mt-1 text-xs"
                    >
                      {localize('com_ui_mm_review_detail_recurrence', {
                        count: a.ids?.length ?? a.seen_in?.length ?? 0,
                        convs: (a.seen_in ?? []).join(', '),
                      })}
                    </p>
                  )}

                  {/* actions */}
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    <Button
                      size="sm"
                      variant="outline"
                      className=""
                      disabled={busy}
                      data-testid={`mm-confirm-${key}`}
                      onClick={() => act(a, 'confirm', quote ? { quote } : undefined)}
                    >
                      {localize('com_ui_mm_review_assumption_confirm')}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className=""
                      disabled={busy}
                      data-testid={`mm-reject-${key}`}
                      onClick={() => patchUi(key, { confirmingReject: !cardUi.confirmingReject })}
                    >
                      {localize('com_ui_mm_review_assumption_reject')}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className=""
                      disabled={busy}
                      data-testid={`mm-correct-${key}`}
                      // MM-52: open the editor pre-filled with the current
                      // statement; the stored attested wording outranks the
                      // algorithmic phrasing, so the user edits the fact.
                      onClick={() =>
                        patchUi(key, {
                          correcting: !cardUi.correcting,
                          newText: cardUi.correcting ? cardUi.newText : statement,
                        })
                      }
                    >
                      {localize('com_ui_mm_review_assumption_correct')}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className=""
                      disabled={busy}
                      data-testid={`mm-refile-${key}`}
                      // MM-52: opening the panel also opens the ranked
                      // suggestion list (suggestions on open, no typing).
                      onClick={() =>
                        patchUi(key, {
                          refileOpen: !cardUi.refileOpen,
                          refileListOpen: !cardUi.refileOpen,
                          refileHighlight: !cardUi.refileOpen ? 0 : -1,
                        })
                      }
                    >
                      {localize('com_ui_mm_review_detail_refile')}
                    </Button>
                    {/* MM-119: Forget — a true-but-unwanted fact leaves the
                        live store. Two-step (destructive), like reject. */}
                    <Button
                      size="sm"
                      variant="outline"
                      className=""
                      disabled={busy}
                      data-testid={`mm-forget-${key}`}
                      onClick={() => patchUi(key, { confirmingForget: !cardUi.confirmingForget })}
                    >
                      {localize('com_ui_mm_review_assumption_forget')}
                    </Button>
                  </div>

                  {/* forget: confirmation step first (the fact leaves the
                      live store; a similar future finding may be suggested
                      again — that is the point). */}
                  {cardUi.confirmingForget && (
                    <div
                      data-testid={`mm-forget-confirm-${key}`}
                      className="border-border-medium bg-surface-secondary mt-2 rounded-md border p-2"
                    >
                      <p className="text-text-primary text-xs">
                        {localize('com_ui_mm_review_detail_forget_confirm')}
                      </p>
                      <div className="mt-1 flex gap-1.5">
                        <Button
                          size="sm"
                          variant="destructive"
                          disabled={busy}
                          data-testid={`mm-forget-final-${key}`}
                          onClick={() => act(a, 'forget')}
                        >
                          {localize('com_ui_mm_review_detail_forget_yes')}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          data-testid={`mm-forget-cancel-${key}`}
                          onClick={() => patchUi(key, { confirmingForget: false })}
                        >
                          {localize('com_ui_mm_review_detail_forget_no')}
                        </Button>
                      </div>
                    </div>
                  )}

                  {/* reject: confirmation step first (tombstone consequence) */}
                  {cardUi.confirmingReject && (
                    <div
                      data-testid={`mm-reject-confirm-${key}`}
                      className="border-border-medium bg-surface-secondary mt-2 rounded-md border p-2"
                    >
                      <p className="text-text-primary text-xs">
                        {localize('com_ui_mm_review_detail_reject_confirm')}
                      </p>
                      <textarea
                        className="border-border-medium bg-surface-primary mt-1 h-12 w-full rounded-md border p-1.5 text-xs"
                        placeholder={localize('com_ui_mm_review_detail_reject_reason_placeholder')}
                        value={cardUi.rejectReason ?? ''}
                        onChange={(e) => patchUi(key, { rejectReason: e.target.value })}
                      />
                      <div className="mt-1 flex gap-1.5">
                        <Button
                          size="sm"
                          variant="destructive"
                          disabled={busy}
                          data-testid={`mm-reject-final-${key}`}
                          onClick={() =>
                            act(
                              a,
                              'reject',
                              cardUi.rejectReason?.trim()
                                ? { reason: cardUi.rejectReason.trim() }
                                : undefined,
                            )
                          }
                        >
                          {localize('com_ui_mm_review_detail_reject_yes')}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          data-testid={`mm-reject-cancel-${key}`}
                          onClick={() => patchUi(key, { confirmingReject: false })}
                        >
                          {localize('com_ui_mm_review_detail_reject_no')}
                        </Button>
                      </div>
                    </div>
                  )}

                  {/* correct: inline attested-wording editor */}
                  {cardUi.correcting && (
                    <div
                      data-testid={`mm-correct-editor-${key}`}
                      className="border-border-medium bg-surface-secondary mt-2 rounded-md border p-2"
                    >
                      <label className="text-text-primary block text-xs font-medium">
                        {localize('com_ui_mm_review_detail_correct_label')}
                      </label>
                      <p className="text-text-secondary mt-0.5 text-xs">
                        {localize('com_ui_mm_review_detail_correct_helper')}
                      </p>
                      {/* MM-52: honest consequence of the pre-fill: the field starts from the stored statement, so applying without edits re-attests the current wording unchanged. */}
                      <p
                        data-testid={`mm-correct-prefill-note-${key}`}
                        className="text-text-secondary mt-0.5 text-xs italic"
                      >
                        {localize('com_ui_mm_review_detail_correct_prefill_note')}
                      </p>
                      <textarea
                        className="border-border-medium bg-surface-primary mt-1 h-16 w-full rounded-md border p-1.5 text-xs"
                        placeholder={localize('com_ui_mm_review_assumption_correct_placeholder')}
                        value={cardUi.newText ?? ''}
                        onChange={(e) => patchUi(key, { newText: e.target.value })}
                      />
                      <Button
                        size="sm"
                        className="mt-1"
                        disabled={busy || !(cardUi.newText ?? '').trim()}
                        data-testid={`mm-correct-apply-${key}`}
                        onClick={() =>
                          act(a, 'correct', {
                            new_text: (cardUi.newText ?? '').trim(),
                            ...(quote ? { quote } : {}),
                          })
                        }
                      >
                        {localize('com_ui_mm_review_assumption_apply_correction')}
                      </Button>
                    </div>
                  )}

                  {/* refile: MM-42 (BE-4) — live; submit needs a target subject */}
                  {cardUi.refileOpen && (
                    <div
                      data-testid={`mm-refile-panel-${key}`}
                      className="border-border-medium bg-surface-secondary mt-2 rounded-md border p-2"
                    >
                      <label className="text-text-primary block text-xs font-medium">
                        {localize('com_ui_mm_review_detail_refile_subject_label')}
                      </label>
                      <p className="text-text-secondary mt-0.5 text-xs">
                        {localize('com_ui_mm_review_detail_refile_helper')}
                      </p>
                      {/* MM-50: honest semantics note (generic wording): the
                          server relabels entity.subject on the SAME page; the
                          slug does not change and no page is moved. */}
                      <p
                        data-testid={`mm-refile-relabel-note-${key}`}
                        className="text-text-secondary mt-0.5 text-xs italic"
                      >
                        {localize('com_ui_mm_review_detail_refile_relabel_note')}
                      </p>
                      {/* MM-52 (UI-7): custom suggestion dropdown, replacing
                          the MM-50 datalist. Reason for the replacement: a
                          datalist cannot open programmatically, cannot rank,
                          and cannot annotate; the 2026-12-11 finding requires
                          ranked suggestions visible the moment the panel
                          opens, before any typing. The input value is still
                          what submits (free-text new subject stays the
                          backup path); clicking a suggestion sets the same
                          refileSubject state the datalist selection used. */}
                      <div className="relative mt-1">
                        <input
                          className="bg-surface-primary text-text-primary border-border-medium h-7 w-full rounded-md border px-1.5 text-xs"
                          placeholder={localize(
                            'com_ui_mm_review_detail_refile_subject_placeholder',
                          )}
                          aria-label={localize('com_ui_mm_review_detail_refile_subject_label')}
                          role="combobox"
                          aria-expanded={cardUi.refileListOpen ?? false}
                          aria-controls={'mm-refile-suggestions-' + key}
                          aria-activedescendant={
                            cardUi.refileListOpen && (cardUi.refileHighlight ?? -1) >= 0
                              ? 'mm-refile-suggestion-' + key + '-' + cardUi.refileHighlight
                              : undefined
                          }
                          value={cardUi.refileSubject ?? ''}
                          onChange={(e) => patchUi(key, { refileSubject: e.target.value })}
                          onFocus={() => patchUi(key, { refileListOpen: true })}
                          onKeyDown={(e) => {
                            // MM-119 IMPROVE: when text is typed, the rendered
                            // list is the SEARCH result; arrow/enter must walk
                            // THAT list, not the automatic suggestions.
                            const typed = (cardUi.refileSubject ?? '').trim();
                            const list = typed
                              ? refileSearchFor(cardUi.refileSubject ?? '')
                              : refileSuggestionsFor(a);
                            if (e.key === 'Escape') {
                              if (cardUi.refileListOpen) {
                                e.stopPropagation();
                                patchUi(key, { refileListOpen: false, refileHighlight: -1 });
                              }
                              return;
                            }
                            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                              e.preventDefault();
                              if (!list.length) return;
                              const cur = cardUi.refileHighlight ?? -1;
                              const next =
                                e.key === 'ArrowDown'
                                  ? (cur + 1) % list.length
                                  : (cur - 1 + list.length) % list.length;
                              patchUi(key, { refileListOpen: true, refileHighlight: next });
                              return;
                            }
                            if (e.key === 'Enter') {
                              const idx = cardUi.refileHighlight ?? -1;
                              if (cardUi.refileListOpen && idx >= 0 && list[idx]) {
                                e.preventDefault();
                                patchUi(key, {
                                  refileSubject: list[idx].subject,
                                  refileListOpen: false,
                                  refileHighlight: -1,
                                });
                              }
                            }
                          }}
                        />
                        {cardUi.refileListOpen && (
                          <ul
                            id={'mm-refile-suggestions-' + key}
                            role="listbox"
                            data-testid={'mm-refile-suggestions-' + key}
                            className="border-border-medium bg-surface-primary absolute z-10 mt-0.5 max-h-48 w-full overflow-y-auto rounded-md border shadow-md"
                          >
                            {(cardUi.refileSubject ?? '').trim()
                              ? refileSearchFor(cardUi.refileSubject ?? '').map((sug, idx) => (
                                  <li
                                    key={sug.subject + (sug.createNew ? '-new' : '')}
                                    id={'mm-refile-suggestion-' + key + '-' + idx}
                                    role="option"
                                    aria-selected={idx === (cardUi.refileHighlight ?? -1)}
                                    data-testid={'mm-refile-suggestion-' + key + '-' + idx}
                                    className={cn(
                                      'flex cursor-pointer items-center justify-between gap-2 px-1.5 py-1 text-xs',
                                      idx === (cardUi.refileHighlight ?? -1)
                                        ? 'bg-surface-hover text-text-primary'
                                        : 'text-text-primary hover:bg-surface-hover',
                                    )}
                                    onMouseDown={(e) => {
                                      e.preventDefault();
                                      patchUi(key, {
                                        refileSubject: sug.subject,
                                        refileListOpen: false,
                                        refileHighlight: -1,
                                      });
                                    }}
                                  >
                                    {/* MM-119 IMPROVE: the first item is the bold
                                        "Create new page" entry. */}
                                    <span
                                      className={cn(
                                        'truncate',
                                        sug.createNew
                                          ? 'text-text-primary font-bold'
                                          : 'text-text-primary',
                                      )}
                                    >
                                      {sug.createNew
                                        ? localize('com_ui_mm_review_detail_refile_create_new', {
                                            subject: sug.subject,
                                          })
                                        : sug.subject}
                                    </span>
                                    {sug.current && (
                                      <span className="text-text-secondary text-3xs shrink-0 uppercase">
                                        {localize('com_ui_mm_review_detail_refile_suggestion_current')}
                                      </span>
                                    )}
                                  </li>
                                ))
                              : refileSuggestionsFor(a).map((sug, idx) => (
                                  <li
                                    key={sug.subject}
                                    id={'mm-refile-suggestion-' + key + '-' + idx}
                                    role="option"
                                    aria-selected={idx === (cardUi.refileHighlight ?? -1)}
                                    data-testid={'mm-refile-suggestion-' + key + '-' + idx}
                                    className={cn(
                                      'flex cursor-pointer items-center justify-between gap-2 px-1.5 py-1 text-xs',
                                      idx === (cardUi.refileHighlight ?? -1)
                                        ? 'bg-surface-hover text-text-primary'
                                        : 'text-text-primary hover:bg-surface-hover',
                                    )}
                                    onMouseDown={(e) => {
                                      e.preventDefault();
                                      patchUi(key, {
                                        refileSubject: sug.subject,
                                        refileListOpen: false,
                                        refileHighlight: -1,
                                      });
                                    }}
                                  >
                                    <span className="text-text-primary truncate">{sug.subject}</span>
                                    {sug.current && (
                                      <span className="text-text-secondary text-3xs shrink-0 uppercase">
                                        {localize('com_ui_mm_review_detail_refile_suggestion_current')}
                                      </span>
                                    )}
                                  </li>
                                ))}
                            {(cardUi.refileSubject ?? '').trim() === '' &&
                              refileSuggestionsFor(a).length === 0 && (
                              <li className="text-text-secondary px-1.5 py-1 text-xs">
                                {localize('com_ui_mm_review_detail_refile_suggestion_empty')}
                              </li>
                            )}
                          </ul>
                        )}
                      </div>
                      <input
                        className="bg-surface-primary text-text-primary border-border-medium mt-1 h-7 w-full rounded-md border px-1.5 text-xs"
                        placeholder={localize('com_ui_mm_review_detail_refile_note_placeholder')}
                        value={cardUi.refileNote ?? ''}
                        onChange={(e) => patchUi(key, { refileNote: e.target.value })}
                      />
                      <Button
                        size="sm"
                        className="mt-1"
                        disabled={busy || !(cardUi.refileSubject ?? '').trim()}
                        data-testid={`mm-refile-submit-${key}`}
                        onClick={() =>
                          act(a, 'refile', {
                            title: (cardUi.refileSubject ?? '').trim(),
                            ...(cardUi.refileNote?.trim()
                              ? { reason: cardUi.refileNote.trim() }
                              : {}),
                          })
                        }
                      >
                        {localize('com_ui_mm_review_detail_refile')}
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>

          {/* Ledger rows, superseded hidden behind a labelled toggle.
              MM-54: per-row actions on EVERY non-tombstone row (doctrine:
              per-row actions exist on every row; card-level fan-out is for
              identical-statement groups only). Tombstoned rows get none. */}
          {pageRows.length > 0 && (
            <div className="border-border-medium border-t pt-2">
              <h4 className="text-text-secondary text-xs font-medium">
                {localize('com_ui_mm_review_detail_rows_title')}
              </h4>
              <ul className="text-text-primary mt-1 space-y-1.5">
                {visibleRows.map((r) => {
                  const superseded = r.lifecycle === 'superseded';
                  const key = rowKey(r);
                  const rowUi = ui[key] ?? {};
                  const busy = busyKey === key;
                  const tombstone = r.lifecycle === 'tombstone';
                  const rowText = r.lesson ?? r.statement ?? '';
                  const moveSeed = {
                    text: rowText,
                    subject: (r.entity as { subject?: string } | undefined)?.subject,
                  };
                  // MM-119 IMPROVE: when the row move field has typed text, the
                  // rendered list is the SEARCH result (bold create-new first);
                  // otherwise the automatic suggestions.
                  const rowTyped = (rowUi.refileSubject ?? '').trim();
                  const moveList = tombstone
                    ? []
                    : rowTyped
                      ? refileSearchFor(rowUi.refileSubject ?? '')
                      : refileSuggestionsFor(moveSeed);
                  return (
                    <li
                      key={r.id}
                      data-testid={`mm-row-${r.id}`}
                      className={cn(
                        'border-border-medium rounded-md border p-1.5 text-xs',
                        superseded && 'opacity-50',
                      )}
                    >
                      <p className={cn('text-text-primary', superseded && 'line-through')}>
                        {r.lesson ?? r.statement ?? r.id}
                      </p>
                      <div className="text-text-secondary mt-0.5 flex flex-wrap items-center gap-1.5">
                        {r.lifecycle && (
                          <span className="bg-surface-hover text-text-primary rounded-full px-1.5 py-0.5">
                            {r.lifecycle}
                          </span>
                        )}
                        {r.date && <span>{r.date}</span>}
                        {r.valid_from && (
                          <span>
                            {localize('com_ui_mm_review_detail_row_valid_from', {
                              date: r.valid_from,
                            })}
                          </span>
                        )}
                        {r.invalid_at && (
                          <span>
                            {localize('com_ui_mm_review_detail_row_invalid_at', {
                              date: r.invalid_at,
                            })}
                          </span>
                        )}
                      </div>

                      {/* MM-54: per-row action row (non-tombstone rows only).
                          Same CardUi state shape and box patterns as the
                          assumption cards, keyed by row:${r.id}. */}
                      {!tombstone && (
                        <>
                          <div className="mt-1 flex flex-wrap gap-1.5">
                            <Button
                              size="sm"
                              variant="outline"
                              className=""
                              disabled={busy}
                              data-testid={`mm-row-reject-${r.id}`}
                              onClick={() =>
                                patchUi(key, { confirmingReject: !rowUi.confirmingReject })
                              }
                            >
                              {localize('com_ui_mm_review_assumption_reject')}
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              className=""
                              disabled={busy}
                              data-testid={`mm-row-supersede-${r.id}`}
                              onClick={() =>
                                patchUi(key, {
                                  correcting: !rowUi.correcting,
                                  newText: rowUi.correcting ? rowUi.newText : rowText,
                                })
                              }
                            >
                              {localize('com_ui_mm_review_detail_row_supersede')}
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              className=""
                              disabled={busy}
                              data-testid={`mm-row-move-${r.id}`}
                              onClick={() =>
                                patchUi(key, {
                                  refileOpen: !rowUi.refileOpen,
                                  refileListOpen: !rowUi.refileOpen,
                                  refileHighlight: !rowUi.refileOpen ? 0 : -1,
                                })
                              }
                            >
                              {localize('com_ui_mm_review_detail_row_move_label')}
                            </Button>
                          </div>

                          {/* reject: two-step confirm, same shape as cards */}
                          {rowUi.confirmingReject && (
                            <div
                              data-testid={`mm-row-reject-confirm-${r.id}`}
                              className="border-border-medium bg-surface-secondary mt-1 rounded-md border p-2"
                            >
                              <p className="text-text-primary text-xs">
                                {localize('com_ui_mm_review_detail_reject_confirm')}
                              </p>
                              <textarea
                                className="border-border-medium bg-surface-primary mt-1 h-12 w-full rounded-md border p-1.5 text-xs"
                                placeholder={localize(
                                  'com_ui_mm_review_detail_reject_reason_placeholder',
                                )}
                                value={rowUi.rejectReason ?? ''}
                                onChange={(e) => patchUi(key, { rejectReason: e.target.value })}
                              />
                              <div className="mt-1 flex gap-1.5">
                                <Button
                                  size="sm"
                                  variant="destructive"
                                  disabled={busy}
                                  data-testid={`mm-row-reject-final-${r.id}`}
                                  onClick={() =>
                                    actRow(
                                      r,
                                      'reject',
                                      rowUi.rejectReason?.trim()
                                        ? { reason: rowUi.rejectReason.trim() }
                                        : undefined,
                                    )
                                  }
                                >
                                  {localize('com_ui_mm_review_detail_reject_yes')}
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={busy}
                                  data-testid={`mm-row-reject-cancel-${r.id}`}
                                  onClick={() => patchUi(key, { confirmingReject: false })}
                                >
                                  {localize('com_ui_mm_review_detail_reject_no')}
                                </Button>
                              </div>
                            </div>
                          )}

                          {/* supersede: inline editor. MM-130: submits
                              decision=supersede (recorded as supersede in the
                              ledger, never correct). The server attests the
                              replacement when the row carries a verbatim
                              quote, otherwise it lands unverified. The UI
                              says exactly that (honest note). */}
                          {rowUi.correcting && (
                            <div
                              data-testid={`mm-row-supersede-editor-${r.id}`}
                              className="border-border-medium bg-surface-secondary mt-1 rounded-md border p-2"
                            >
                              <label className="text-text-primary block text-xs font-medium">
                                {localize('com_ui_mm_review_detail_row_supersede_label')}
                              </label>
                              <p className="text-text-secondary mt-0.5 text-xs">
                                {localize('com_ui_mm_review_detail_row_supersede_helper')}
                              </p>
                              <p
                                data-testid={`mm-row-supersede-note-${r.id}`}
                                className="text-text-secondary mt-0.5 text-xs italic"
                              >
                                {localize('com_ui_mm_review_detail_row_supersede_note')}
                              </p>
                              <textarea
                                className="border-border-medium bg-surface-primary mt-1 h-16 w-full rounded-md border p-1.5 text-xs"
                                placeholder={localize(
                                  'com_ui_mm_review_assumption_correct_placeholder',
                                )}
                                value={rowUi.newText ?? ''}
                                onChange={(e) => patchUi(key, { newText: e.target.value })}
                              />
                              <Button
                                size="sm"
                                className="mt-1"
                                disabled={busy || !(rowUi.newText ?? '').trim()}
                                data-testid={`mm-row-supersede-apply-${r.id}`}
                                onClick={() =>
                                  actRow(r, 'supersede', {
                                    new_text: (rowUi.newText ?? '').trim(),
                                    ...(r.quote ? { quote: r.quote } : {}),
                                  })
                                }
                              >
                                {localize('com_ui_mm_review_assumption_apply_correction')}
                              </Button>
                            </div>
                          )}

                          {/* move: panel reusing the refile suggestion
                              machinery; submit sends decision=move with the
                              target page title. */}
                          {rowUi.refileOpen && (
                            <div
                              data-testid={`mm-row-move-panel-${r.id}`}
                              className="border-border-medium bg-surface-secondary mt-1 rounded-md border p-2"
                            >
                              <label className="text-text-primary block text-xs font-medium">
                                {localize('com_ui_mm_review_detail_row_move_label')}
                              </label>
                              <p className="text-text-secondary mt-0.5 text-xs">
                                {localize('com_ui_mm_review_detail_row_move_helper')}
                              </p>
                              <p
                                data-testid={`mm-row-move-note-${r.id}`}
                                className="text-text-secondary mt-0.5 text-xs italic"
                              >
                                {localize('com_ui_mm_review_detail_row_move_note')}
                              </p>
                              <div className="relative mt-1">
                                <input
                                  className="bg-surface-primary text-text-primary border-border-medium h-7 w-full rounded-md border px-1.5 text-xs"
                                  placeholder={localize(
                                    'com_ui_mm_review_detail_refile_subject_placeholder',
                                  )}
                                  aria-label={localize('com_ui_mm_review_detail_row_move_label')}
                                  role="combobox"
                                  aria-expanded={rowUi.refileListOpen ?? false}
                                  aria-controls={'mm-row-move-suggestions-' + r.id}
                                  aria-activedescendant={
                                    rowUi.refileListOpen && (rowUi.refileHighlight ?? -1) >= 0
                                      ? 'mm-row-move-suggestion-' +
                                        r.id +
                                        '-' +
                                        rowUi.refileHighlight
                                      : undefined
                                  }
                                  value={rowUi.refileSubject ?? ''}
                                  onChange={(e) => patchUi(key, { refileSubject: e.target.value })}
                                  onFocus={() => patchUi(key, { refileListOpen: true })}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Escape') {
                                      if (rowUi.refileListOpen) {
                                        e.stopPropagation();
                                        patchUi(key, {
                                          refileListOpen: false,
                                          refileHighlight: -1,
                                        });
                                      }
                                      return;
                                    }
                                    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                                      e.preventDefault();
                                      if (!moveList.length) return;
                                      const cur = rowUi.refileHighlight ?? -1;
                                      const next =
                                        e.key === 'ArrowDown'
                                          ? (cur + 1) % moveList.length
                                          : (cur - 1 + moveList.length) % moveList.length;
                                      patchUi(key, { refileListOpen: true, refileHighlight: next });
                                      return;
                                    }
                                    if (e.key === 'Enter') {
                                      const idx = rowUi.refileHighlight ?? -1;
                                      if (rowUi.refileListOpen && idx >= 0 && moveList[idx]) {
                                        e.preventDefault();
                                        patchUi(key, {
                                          refileSubject: moveList[idx].subject,
                                          refileListOpen: false,
                                          refileHighlight: -1,
                                        });
                                      }
                                    }
                                  }}
                                />
                                {rowUi.refileListOpen && (
                                  <ul
                                    id={'mm-row-move-suggestions-' + r.id}
                                    role="listbox"
                                    data-testid={'mm-row-move-suggestions-' + r.id}
                                    className="border-border-medium bg-surface-primary absolute z-10 mt-0.5 max-h-48 w-full overflow-y-auto rounded-md border shadow-md"
                                  >
                                    {moveList.map((sug, idx) => (
                                      <li
                                        key={sug.subject + ((sug as { createNew?: boolean }).createNew ? '-new' : '')}
                                        id={'mm-row-move-suggestion-' + r.id + '-' + idx}
                                        role="option"
                                        aria-selected={idx === (rowUi.refileHighlight ?? -1)}
                                        data-testid={'mm-row-move-suggestion-' + r.id + '-' + idx}
                                        className={cn(
                                          'flex cursor-pointer items-center justify-between gap-2 px-1.5 py-1 text-xs',
                                          idx === (rowUi.refileHighlight ?? -1)
                                            ? 'bg-surface-hover text-text-primary'
                                            : 'text-text-primary hover:bg-surface-hover',
                                        )}
                                        onMouseDown={(e) => {
                                          e.preventDefault();
                                          patchUi(key, {
                                            refileSubject: sug.subject,
                                            refileListOpen: false,
                                            refileHighlight: -1,
                                          });
                                        }}
                                      >
                                        {/* MM-119 IMPROVE: bold create-new first. */}
                                        <span
                                          className={cn(
                                            'truncate',
                                            (sug as { createNew?: boolean }).createNew
                                              ? 'text-text-primary font-bold'
                                              : 'text-text-primary',
                                          )}
                                        >
                                          {(sug as { createNew?: boolean }).createNew
                                            ? localize('com_ui_mm_review_detail_refile_create_new', {
                                                subject: sug.subject,
                                              })
                                            : sug.subject}
                                        </span>
                                        {sug.current && (
                                          <span className="text-text-secondary text-3xs shrink-0 uppercase">
                                            {localize(
                                              'com_ui_mm_review_detail_refile_suggestion_current',
                                            )}
                                          </span>
                                        )}
                                      </li>
                                    ))}
                                    {moveList.length === 0 && (
                                      <li className="text-text-secondary px-1.5 py-1 text-xs">
                                        {localize(
                                          'com_ui_mm_review_detail_refile_suggestion_empty',
                                        )}
                                      </li>
                                    )}
                                  </ul>
                                )}
                              </div>
                              <input
                                className="bg-surface-primary text-text-primary border-border-medium mt-1 h-7 w-full rounded-md border px-1.5 text-xs"
                                placeholder={localize(
                                  'com_ui_mm_review_detail_refile_note_placeholder',
                                )}
                                value={rowUi.refileNote ?? ''}
                                onChange={(e) => patchUi(key, { refileNote: e.target.value })}
                              />
                              <Button
                                size="sm"
                                className="mt-1"
                                disabled={busy || !(rowUi.refileSubject ?? '').trim()}
                                data-testid={`mm-row-move-submit-${r.id}`}
                                onClick={() =>
                                  actRow(r, 'move', {
                                    title: (rowUi.refileSubject ?? '').trim(),
                                    ...(rowUi.refileNote?.trim()
                                      ? { reason: rowUi.refileNote.trim() }
                                      : {}),
                                  })
                                }
                              >
                                {localize('com_ui_mm_review_detail_row_move_label')}
                              </Button>
                            </div>
                          )}
                        </>
                      )}

                      {/* MM-119: tombstone review. Users make mistakes; a
                          rejected-on-false-grounds fact must be recoverable.
                          Tombstoned rows get Resurrect, Correct, Refile and
                          Forget. Resurrect lifts the row's own veto (owner
                          action); Correct/Refile already work on tombstones
                          server-side; Forget deletes the tombstone. */}
                      {tombstone && (
                        <>
                          <div className="mt-1 flex flex-wrap gap-1.5">
                            <Button
                              size="sm"
                              variant="outline"
                              className=""
                              disabled={busy}
                              data-testid={`mm-row-resurrect-${r.id}`}
                              onClick={() => actRow(r, 'resurrect')}
                            >
                              {localize('com_ui_mm_review_detail_row_resurrect')}
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              className=""
                              disabled={busy}
                              data-testid={`mm-row-correct-${r.id}`}
                              onClick={() =>
                                patchUi(key, {
                                  correcting: !rowUi.correcting,
                                  newText: rowUi.correcting ? rowUi.newText : rowText,
                                })
                              }
                            >
                              {localize('com_ui_mm_review_assumption_correct')}
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              className=""
                              disabled={busy}
                              data-testid={`mm-row-refile-${r.id}`}
                              onClick={() =>
                                patchUi(key, {
                                  refileOpen: !rowUi.refileOpen,
                                  refileListOpen: !rowUi.refileOpen,
                                  refileHighlight: !rowUi.refileOpen ? 0 : -1,
                                })
                              }
                            >
                              {localize('com_ui_mm_review_detail_row_move_label')}
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              className=""
                              disabled={busy}
                              data-testid={`mm-row-forget-${r.id}`}
                              onClick={() =>
                                patchUi(key, { confirmingForget: !rowUi.confirmingForget })
                              }
                            >
                              {localize('com_ui_mm_review_assumption_forget')}
                            </Button>
                          </div>

                          {/* forget the tombstone: two-step (destructive). */}
                          {rowUi.confirmingForget && (
                            <div
                              data-testid={`mm-row-forget-confirm-${r.id}`}
                              className="border-border-medium bg-surface-secondary mt-1 rounded-md border p-2"
                            >
                              <p className="text-text-primary text-xs">
                                {localize('com_ui_mm_review_detail_forget_confirm')}
                              </p>
                              <div className="mt-1 flex gap-1.5">
                                <Button
                                  size="sm"
                                  variant="destructive"
                                  disabled={busy}
                                  data-testid={`mm-row-forget-final-${r.id}`}
                                  onClick={() => actRow(r, 'forget')}
                                >
                                  {localize('com_ui_mm_review_detail_forget_yes')}
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={busy}
                                  data-testid={`mm-row-forget-cancel-${r.id}`}
                                  onClick={() => patchUi(key, { confirmingForget: false })}
                                >
                                  {localize('com_ui_mm_review_detail_forget_no')}
                                </Button>
                              </div>
                            </div>
                          )}

                          {/* correct a tombstone: inline editor (the server
                              attests the replacement when the row carries a
                              verbatim quote, otherwise it lands unverified). */}
                          {rowUi.correcting && (
                            <div
                              data-testid={`mm-row-correct-editor-${r.id}`}
                              className="border-border-medium bg-surface-secondary mt-1 rounded-md border p-2"
                            >
                              <label className="text-text-primary block text-xs font-medium">
                                {localize('com_ui_mm_review_detail_correct_label')}
                              </label>
                              <textarea
                                className="border-border-medium bg-surface-primary mt-1 h-16 w-full rounded-md border p-1.5 text-xs"
                                placeholder={localize(
                                  'com_ui_mm_review_assumption_correct_placeholder',
                                )}
                                value={rowUi.newText ?? ''}
                                onChange={(e) => patchUi(key, { newText: e.target.value })}
                              />
                              <Button
                                size="sm"
                                className="mt-1"
                                disabled={busy || !(rowUi.newText ?? '').trim()}
                                data-testid={`mm-row-correct-apply-${r.id}`}
                                onClick={() =>
                                  actRow(r, 'correct', {
                                    new_text: (rowUi.newText ?? '').trim(),
                                    ...(r.quote ? { quote: r.quote } : {}),
                                  })
                                }
                              >
                                {localize('com_ui_mm_review_assumption_apply_correction')}
                              </Button>
                            </div>
                          )}

                          {/* refile a tombstone: panel reusing the refile
                              suggestion machinery. */}
                          {rowUi.refileOpen && (
                            <div
                              data-testid={`mm-row-refile-panel-${r.id}`}
                              className="border-border-medium bg-surface-secondary mt-1 rounded-md border p-2"
                            >
                              <label className="text-text-primary block text-xs font-medium">
                                {localize('com_ui_mm_review_detail_row_move_label')}
                              </label>
                              <input
                                className="bg-surface-primary text-text-primary border-border-medium mt-1 h-7 w-full rounded-md border px-1.5 text-xs"
                                placeholder={localize(
                                  'com_ui_mm_review_detail_refile_subject_placeholder',
                                )}
                                value={rowUi.refileSubject ?? ''}
                                onChange={(e) => patchUi(key, { refileSubject: e.target.value })}
                              />
                              <Button
                                size="sm"
                                className="mt-1"
                                disabled={busy || !(rowUi.refileSubject ?? '').trim()}
                                data-testid={`mm-row-refile-submit-${r.id}`}
                                onClick={() =>
                                  actRow(r, 'move', {
                                    title: (rowUi.refileSubject ?? '').trim(),
                                    ...(rowUi.refileNote?.trim()
                                      ? { reason: rowUi.refileNote.trim() }
                                      : {}),
                                  })
                                }
                              >
                                {localize('com_ui_mm_review_detail_row_move_label')}
                              </Button>
                            </div>
                          )}
                        </>
                      )}
                    </li>
                  );
                })}
              </ul>
              {supersededCount > 0 && (
                <button
                  type="button"
                  data-testid="mm-superseded-toggle"
                  aria-pressed={showSuperseded}
                  className="text-text-secondary hover:text-text-primary mt-2 text-xs underline"
                  onClick={() => setShowSuperseded((v) => !v)}
                >
                  {localize('com_ui_mm_review_detail_show_superseded', {
                    count: supersededCount,
                  })}
                </button>
              )}
            </div>
          )}

          {/* MM-65 (scope D): Related — the page's derived see_also edges.
              Rendered ONLY when edges exist (no empty-state noise); a fetch
              failure leaves the list empty and the section hidden. Each row:
              target slug (a button navigating via the host selection when
              onNavigateToSlug is provided), the edge type as a small label,
              and the why text truncated. */}
          {related.length > 0 && (
            <div className="border-border-medium border-t pt-2">
              <h4 className="text-text-secondary text-xs font-medium">
                {localize('com_ui_mm_review_detail_related_title')}
              </h4>
              <ul className="text-text-primary mt-1 space-y-1.5">
                {related.map((edge, idx) => (
                  <li
                    key={`${edge.type}:${edge.to}:${idx}`}
                    data-testid={`mm-related-${idx}`}
                    className="border-border-medium rounded-md border p-1.5 text-xs"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      {onNavigateToSlug ? (
                        <button
                          type="button"
                          className="text-text-primary font-mono underline"
                          aria-label={localize('com_ui_mm_review_detail_related_open_aria', {
                            slug: edge.to,
                          })}
                          onClick={() => onNavigateToSlug(edge.to)}
                        >
                          {edge.to}
                        </button>
                      ) : (
                        <span className="text-text-primary font-mono">{edge.to}</span>
                      )}
                      <span className="bg-surface-hover text-text-primary rounded-full px-1.5 py-0.5">
                        {localize(
                          (RELATED_TYPE_KEY[edge.type] ??
                            'com_ui_mm_review_detail_related_type_related') as Parameters<
                            typeof localize
                          >[0],
                        )}
                      </span>
                    </div>
                    {edge.why && (
                      <p
                        data-testid={`mm-related-why-${idx}`}
                        className="text-text-secondary mt-0.5 truncate"
                        title={edge.why}
                      >
                        {edge.why}
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* MM-67 (scope 4): Alias — shown ONLY when the aliases endpoint
              says this page is an alias (isAlias true). States the canonical
              slug (navigable via the MM-65 onNavigateToSlug pattern when the
              host provides it), the verdict row's why/date when the ledger
              carries one, and a two-step Revoke action (the reject confirm
              pattern). A fetch failure leaves `aliases` null and the section
              hidden. */}
          {aliases?.isAlias && (
            <div className="border-border-medium border-t pt-2">
              <h4 className="text-text-secondary text-xs font-medium">
                {localize('com_ui_mm_review_detail_alias_title')}
              </h4>
              <p data-testid="mm-alias-statement" className="text-text-primary mt-1 text-xs">
                {localize('com_ui_mm_review_detail_alias_statement', {
                  canonical: aliases.aliasOf ?? aliases.canonical,
                })}
              </p>
              {aliases.aliasOf &&
                (onNavigateToSlug ? (
                  <button
                    type="button"
                    className="text-text-primary font-mono underline"
                    aria-label={localize('com_ui_mm_review_detail_alias_open_aria', {
                      slug: aliases.aliasOf,
                    })}
                    onClick={() => onNavigateToSlug(aliases.aliasOf as string)}
                  >
                    {aliases.aliasOf}
                  </button>
                ) : (
                  <span className="text-text-primary font-mono">{aliases.aliasOf}</span>
                ))}
              {(aliasVerdictRow?.why || aliasVerdictRow?.date) && (
                <p data-testid="mm-alias-why" className="text-text-secondary mt-0.5 text-xs">
                  {[
                    aliasVerdictRow?.date,
                    aliasVerdictRow?.why
                      ? localize('com_ui_mm_review_detail_alias_why', { why: aliasVerdictRow.why })
                      : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
              )}
              <div className="mt-1.5">
                <Button
                  size="sm"
                  variant="outline"
                  className=""
                  disabled={busyKey === 'alias-revoke'}
                  data-testid="mm-alias-revoke"
                  onClick={() => setConfirmingRevoke((v) => !v)}
                >
                  {localize('com_ui_mm_review_detail_alias_revoke')}
                </Button>
              </div>
              {confirmingRevoke && (
                <div
                  data-testid="mm-alias-revoke-confirm"
                  className="border-border-medium bg-surface-secondary mt-1 rounded-md border p-2"
                >
                  <p className="text-text-primary text-xs">
                    {localize('com_ui_mm_review_detail_alias_revoke_confirm')}
                  </p>
                  <div className="mt-1 flex gap-1.5">
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={busyKey === 'alias-revoke'}
                      data-testid="mm-alias-revoke-final"
                      onClick={doRevokeAlias}
                    >
                      {localize('com_ui_mm_review_detail_alias_revoke_yes')}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busyKey === 'alias-revoke'}
                      data-testid="mm-alias-revoke-cancel"
                      onClick={() => setConfirmingRevoke(false)}
                    >
                      {localize('com_ui_mm_review_detail_alias_revoke_no')}
                    </Button>
                  </div>
                </div>
              )}
              {revokeError && (
                <p
                  data-testid="mm-alias-revoke-error"
                  role="alert"
                  className="text-text-primary mt-1 text-xs"
                >
                  {localize('com_ui_mm_review_detail_alias_revoke_failed', { error: revokeError })}
                </p>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
