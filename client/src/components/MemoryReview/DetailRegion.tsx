import { useCallback, useEffect, useMemo, useState } from 'react';
import { X, AlertCircle, CircleHelp } from 'lucide-react';
import { Button, Spinner, TooltipAnchor, useToastContext } from '@librechat/client';
import {
  mmAssumptions,
  mmPages,
  mmPage,
  mmPageAliases,
  mmPageRelated,
  mmResolve,
  MMAssumption,
  MMPage,
  MMRelatedEdge,
  MMRow,
} from './api';
import { useLocalize } from '~/hooks';
import AssumptionCard from './DetailRegion/AssumptionCard';
import LedgerRowsSection from './DetailRegion/LedgerRowsSection';
import RelatedSection from './DetailRegion/RelatedSection';
import AliasSection, { AliasState } from './DetailRegion/AliasSection';
import {
  refileSearchFor as rankRefileSearch,
  refileSuggestionsFor as rankRefileSuggestions,
} from './DetailRegion/refileSuggestions';
import type { CardUi, LoadPhase, DetailData, ResolveDecision } from './DetailRegion/types';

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
  const [aliases, setAliases] = useState<AliasState | null>(null);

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

  /** MM-88: the ranked-suggestion closures now delegate to the extracted
   *  pure functions (DetailRegion/refileSuggestions.ts); the closure read
   *  distinctSubjects and page.subject, which are passed explicitly. */
  const refileSearchFor = useCallback(
    (typed: string) => rankRefileSearch(typed, distinctSubjects, (page?.subject as string) ?? ''),
    [distinctSubjects, page],
  );

  const refileSuggestionsFor = useCallback(
    (a: { text?: string; statement?: string; subject?: string }) =>
      rankRefileSuggestions(a, distinctSubjects, (page?.subject as string) ?? ''),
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
    mmResolve({ id, decision, ...extra } as Parameters<typeof mmResolve>[0])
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


  const act = (
    a: MMAssumption,
    decision: 'confirm' | 'reject' | 'correct' | 'refile' | 'forget',
    extra?: Record<string, string>,
  ) => runResolve(a.id ?? a.slug, keyOf(a), decision, extra);

  /** MM-54: resolve for a ledger row, addressed by its row id. */
  const actRow = (r: MMRow, decision: ResolveDecision, extra?: Record<string, string>) =>
    runResolve(r.id, rowKey(r), decision, extra);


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
              const cardUi = ui[key] ?? {};
              const busy = busyKey === key;
              return (
                <AssumptionCard
                  key={key}
                  a={a}
                  cardKey={key}
                  row={row}
                  cardUi={cardUi}
                  busy={busy}
                  distinctSubjects={distinctSubjects}
                  currentSubject={(page?.subject as string) ?? ''}
                  patchUi={patchUi}
                  act={act}
                />
              );
            })}
          </ul>

          {/* Ledger rows, superseded hidden behind a labelled toggle.
              MM-54: per-row actions on EVERY non-tombstone row (doctrine:
              per-row actions exist on every row; card-level fan-out is for
              identical-statement groups only). Tombstoned rows get none. */}
          {pageRows.length > 0 && (
            <LedgerRowsSection
              visibleRows={visibleRows}
              supersededCount={supersededCount}
              showSuperseded={showSuperseded}
              onToggleSuperseded={() => setShowSuperseded((v) => !v)}
              ui={ui}
              busyKey={busyKey}
              distinctSubjects={distinctSubjects}
              currentSubject={(page?.subject as string) ?? ''}
              patchUi={patchUi}
              actRow={actRow}
            />
          )}

          {/* MM-65 (scope D): Related — the page's derived see_also edges.
              Rendered ONLY when edges exist (no empty-state noise); a fetch
              failure leaves the list empty and the section hidden. */}
          <RelatedSection related={related} onNavigateToSlug={onNavigateToSlug} />

          {/* MM-67 (scope 4): Alias — shown ONLY when the aliases endpoint
              says this page is an alias (isAlias true). A fetch failure
              leaves `aliases` null and the section hidden. */}
          <AliasSection
            slug={slug}
            aliases={aliases}
            aliasVerdictRow={aliasVerdictRow}
            busyRevoke={busyKey === 'alias-revoke'}
            onNavigateToSlug={onNavigateToSlug}
            onSetAliases={setAliases}
            onBusy={(busy) => setBusyKey(busy ? 'alias-revoke' : null)}
          />
        </>
      )}
    </div>
  );
}
