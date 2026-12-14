import { useCallback, useEffect, useState } from 'react';
import { AlertCircle, ChevronDown, ChevronRight, CircleHelp } from 'lucide-react';
import { Button, Spinner, TooltipAnchor } from '@librechat/client';
import { SystemRoles } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks/useLocalize';
import { useLocalize, useAuthContext } from '~/hooks';
import {
  mmPrompts,
  mmPromptHistory,
  mmPromptSave,
  mmConfig,
  mmPassPrefs,
  mmPutPassPrefs,
  mmRebuildEstimate,
  mmRebuildRun,
  MMPassFlags,
  MMPassPrefsResponse,
  MMPromptEntry,
  MMPromptRevision,
  MMConfigResponse,
  MMRebuildEstimate,
  MMRebuildSummary,
} from './api';

/**
 * Left-hand prompts / configuration region (card MM-40 / UI-4).
 *
 * Three prompt slots (memory-extraction, agent-improvement,
 * personal-learning), each with the current effective text, the default
 * text underneath, an override badge when a revision supersedes the
 * default, and a collapsible revision history. Editing is append-only:
 * when `overridable` (the server's adminEditable flag) a textarea + Save
 * POSTs a NEW revision; there is no edit or delete endpoint and the UI
 * offers none. When not overridable the region renders read-only: no
 * textarea, no save affordance.
 *
 * Defaults honesty rule (never fabricate a default): the default text is
 * the slot entry itself when source === 'default'; otherwise the oldest
 * history entry (the prompt store seeds a seq-0 'seed' row whose text IS
 * the default). When neither exists the default block renders an explicit
 * "unavailable" note instead of inventing text (same discipline as
 * mm-quote-missing in DetailRegion).
 *
 * Per-pass toggles (MM-48) come from GET /api/mm-memory/pass-prefs: the
 * deployment config (librechat.yaml memory.mm.ingest.passes) is the ADMIN
 * CEILING; a config-disabled pass renders as a disabled switch with a
 * "set by admin" note, a config-enabled pass is a user toggle that PUTs
 * the new state and reconciles from the response (server clamps to the
 * ceiling). GET /config still drives the defaults-provenance labels.
 * Defaults provenance (BE-6) labels each slot's default as shipped text
 * file or yaml override.
 *
 * Rebuild (BE-7) is admin-gated client-side via SystemRoles.ADMIN (the
 * server enforces it too): estimate first, explicit "Confirm rebuild"
 * second, then the run summary. Non-admins never see the control.
 */

/** The three slots, in display order. */
const SLOTS = ['memory-extraction', 'agent-improvement', 'personal-learning'] as const;

/** Slot -> i18n label key (labels live in translation.json, never here).
 *  Typed as TranslationKeys so localize() keeps its strict key check. */
const SLOT_LABEL_KEY: Record<string, TranslationKeys> = {
  'memory-extraction': 'com_ui_mm_review_config_slot_memory_extraction',
  'agent-improvement': 'com_ui_mm_review_config_slot_agent_improvement',
  'personal-learning': 'com_ui_mm_review_config_slot_personal_learning',
};

/** Pass key -> i18n label key. */
const PASS_LABEL_KEY: Record<string, TranslationKeys> = {
  extraction: 'com_ui_mm_review_config_pass_extraction',
  agentImprovement: 'com_ui_mm_review_config_pass_agent_improvement',
  personalLearning: 'com_ui_mm_review_config_pass_personal_learning',
};

/** Pass key -> i18n help-popup key (MM-49 / UI-5c). */
const PASS_HELP_KEY: Record<string, TranslationKeys> = {
  extraction: 'com_ui_mm_review_help_pass_extraction',
  agentImprovement: 'com_ui_mm_review_help_pass_agent_improvement',
  personalLearning: 'com_ui_mm_review_help_pass_personal_learning',
};

type LoadPhase = 'loading' | 'ready' | 'error';
type RebuildPhase = 'idle' | 'estimating' | 'estimated' | 'running' | 'done';

/** Per-slot revision-history state (fetched lazily when expanded). */
interface HistoryState {
  open: boolean;
  loading: boolean;
  error: boolean;
  history: MMPromptRevision[];
}

const emptyHistory = (): HistoryState => ({
  open: false,
  loading: false,
  error: false,
  history: [],
});

export default function ConfigRegion() {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const isAdmin = user?.role === SystemRoles.ADMIN;

  const [phase, setPhase] = useState<LoadPhase>('loading');
  const [error, setError] = useState<string | null>(null);
  const [prompts, setPrompts] = useState<MMPromptEntry[]>([]);
  const [overridable, setOverridable] = useState(false);
  const [config, setConfig] = useState<MMConfigResponse | null>(null);
  /** MM-48 per-user pass preferences: ceiling + effective user state. */
  const [passPrefs, setPassPrefs] = useState<MMPassPrefsResponse | null>(null);
  const [savingPass, setSavingPass] = useState<string | null>(null);
  const [passError, setPassError] = useState<string | null>(null);
  const [histories, setHistories] = useState<Record<string, HistoryState>>({});
  /** Per-slot editor draft + busy flag (only meaningful when overridable). */
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [savingSlot, setSavingSlot] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  /** Rebuild state machine (admin only; estimate-first, no shortcut). */
  const [rebuildPhase, setRebuildPhase] = useState<RebuildPhase>('idle');
  const [estimate, setEstimate] = useState<MMRebuildEstimate | null>(null);
  const [runSummary, setRunSummary] = useState<MMRebuildSummary | null>(null);
  const [rebuildError, setRebuildError] = useState<string | null>(null);

  /** Load prompts + deployment config. Config failure must not take the
   *  prompts down with it: the toggles are secondary, the slots are not. */
  const load = useCallback(() => {
    setPhase('loading');
    setError(null);
    mmPrompts()
      .then((res) => {
        setPrompts(res.prompts ?? []);
        setOverridable(res.overridable === true);
        setHistories({});
        setDrafts({});
        setSaveError(null);
        setPhase('ready');
      })
      .catch((e) => {
        setPrompts([]);
        setError((e?.message as string) ?? String(e));
        setPhase('error');
      });
    mmConfig()
      .then(setConfig)
      .catch(() => setConfig(null));
    /* MM-48: pass prefs are secondary like config — a failure leaves the
       section in its explicit "unavailable" state, never a fabricated one. */
    mmPassPrefs()
      .then(setPassPrefs)
      .catch(() => setPassPrefs(null));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  /** Refresh one slot after a save (the endpoint is append-only; the list
   *  endpoint re-resolves the effective entry). */
  const refreshSlot = useCallback((slot: string) => {
    return mmPrompts().then((res) => {
      setPrompts(res.prompts ?? []);
      setOverridable(res.overridable === true);
    });
  }, []);

  const save = (slot: string) => {
    const text = (drafts[slot] ?? '').trim();
    if (!text) return;
    setSavingSlot(slot);
    setSaveError(null);
    mmPromptSave(slot, text)
      .then(() => refreshSlot(slot))
      .then(() => setDrafts((cur) => ({ ...cur, [slot]: '' })))
      .catch((e) =>
        setSaveError(
          localize('com_ui_mm_review_config_save_failed', {
            error: (e?.message as string) ?? String(e),
          }),
        ),
      )
      .finally(() => setSavingSlot(null));
  };

  /** MM-48: optimistic toggle, reconciled with the PUT response's user
   *  object; on failure the optimistic value is reverted and an error
   *  note is shown (same discipline as the prompt-save error). */
  const togglePass = (passKey: keyof MMPassFlags) => {
    if (!passPrefs) return;
    const next = !passPrefs.user[passKey];
    setPassError(null);
    setSavingPass(passKey);
    const snapshot = passPrefs.user;
    setPassPrefs((cur) => (cur ? { ...cur, user: { ...cur.user, [passKey]: next } } : cur));
    mmPutPassPrefs({ [passKey]: next })
      .then((res) => {
        // Reconcile: the server response IS the stored truth (it may differ
        // from the optimistic value when the server clamped or normalised).
        setPassPrefs((cur) =>
          cur
            ? {
                ...cur,
                ceiling: res.ceiling ?? cur.ceiling,
                user: { ...cur.user, ...res.user },
              }
            : cur,
        );
      })
      .catch((e) => {
        setPassPrefs((cur) => (cur ? { ...cur, user: snapshot } : cur));
        setPassError(
          localize('com_ui_mm_review_config_pass_save_failed', {
            error: (e?.message as string) ?? String(e),
          }),
        );
      })
      .finally(() => setSavingPass(null));
  };

  const toggleHistory = (slot: string) => {
    const cur = histories[slot] ?? emptyHistory();
    const nextOpen = !cur.open;
    setHistories((h) => ({ ...h, [slot]: { ...cur, open: nextOpen } }));
    // Fetch on first expand; later expands reuse the cached trail.
    if (nextOpen && !cur.loading && cur.history.length === 0 && !cur.error) {
      setHistories((h) => ({ ...h, [slot]: { ...h[slot], loading: true } }));
      mmPromptHistory(slot)
        .then((res) =>
          setHistories((h) => ({
            ...h,
            [slot]: { ...h[slot], loading: false, history: res.history ?? [] },
          })),
        )
        .catch(() =>
          setHistories((h) => ({ ...h, [slot]: { ...h[slot], loading: false, error: true } })),
        );
    }
  };

  const startEstimate = () => {
    setRebuildPhase('estimating');
    setRebuildError(null);
    setEstimate(null);
    setRunSummary(null);
    mmRebuildEstimate()
      .then((res) => {
        setEstimate(res);
        setRebuildPhase('estimated');
      })
      .catch((e) => {
        setRebuildError((e?.message as string) ?? String(e));
        setRebuildPhase('idle');
      });
  };

  const confirmRun = () => {
    setRebuildPhase('running');
    setRebuildError(null);
    mmRebuildRun()
      .then((res) => {
        setRunSummary(res);
        setRebuildPhase('done');
      })
      .catch((e) => {
        setRebuildError((e?.message as string) ?? String(e));
        setRebuildPhase('estimated');
      });
  };

  const slotLabel = (slot: string) =>
    localize(SLOT_LABEL_KEY[slot] ?? ('com_ui_mm_review_prompts_title' as TranslationKeys));

  /** The default text for a slot, or null when none is honestly available.
   *  Never fabricated: source 'default' IS the default; otherwise the
   *  oldest history row (the store's seq-0 'seed' row) is the default. */
  const defaultTextFor = (entry: MMPromptEntry | undefined): string | null => {
    if (!entry) return null;
    if (entry.source === 'default') return entry.text;
    const hist = histories[entry.slot]?.history;
    if (hist && hist.length > 0) return hist[0].text;
    return null;
  };

  if (phase === 'loading') {
    return (
      <div
        role="status"
        data-testid="mm-config-loading"
        className="border-border-medium flex h-full items-center justify-center gap-2 rounded-lg border p-4"
      >
        <Spinner size={20} />
        <span className="sr-only">{localize('com_ui_mm_review_config_loading')}</span>
      </div>
    );
  }

  if (phase === 'error') {
    return (
      <div
        data-testid="mm-config-error"
        role="alert"
        className="border-border-medium bg-surface-secondary rounded-lg border p-4 text-center"
      >
        <AlertCircle className="text-text-secondary mx-auto mb-2 size-5" aria-hidden="true" />
        <p className="text-text-primary text-sm">{localize('com_ui_mm_review_config_load_failed')}</p>
        {error && <p className="text-text-secondary mt-1 text-xs">{error}</p>}
        <Button size="sm" variant="outline" className="mt-2" onClick={load}>
          {localize('com_ui_mm_review_retry')}
        </Button>
      </div>
    );
  }

  return (
    <div
      data-testid="mm-config-region"
      className="border-border-medium flex h-full flex-col gap-3 overflow-y-auto rounded-lg border p-4"
    >
      <h3 className="text-text-primary text-sm font-medium">
        {localize('com_ui_mm_review_prompts_title')}
      </h3>

      {/* ── Prompt slots ── */}
      <ul className="space-y-3">
        {SLOTS.map((slot) => {
          const entry = prompts.find((p) => p.slot === slot);
          const hist = histories[slot] ?? emptyHistory();
          const draft = drafts[slot] ?? '';
          const busy = savingSlot === slot;
          const provenance = config?.defaultsProvenance?.[slot];
          const defaultText = defaultTextFor(entry);
          return (
            <li
              key={slot}
              data-testid={`mm-config-slot-${slot}`}
              className="border-border-medium rounded-md border p-2"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-text-primary text-sm font-medium">{slotLabel(slot)}</span>
                {entry?.source === 'revision' && (
                  <span
                    data-testid={`mm-config-override-badge-${slot}`}
                    className="text-status-warning bg-surface-hover rounded px-1.5 py-0.5 text-xs"
                  >
                    {localize('com_ui_mm_review_config_override_badge')}
                  </span>
                )}
                {provenance && (
                  <span
                    data-testid={`mm-config-provenance-${slot}`}
                    className="text-text-secondary text-xs"
                  >
                    {localize(
                      provenance === 'yaml'
                        ? 'com_ui_mm_review_config_provenance_yaml'
                        : 'com_ui_mm_review_config_provenance_file',
                    )}
                  </span>
                )}
              </div>

              {/* Current effective prompt (user content: never translated,
                  never hardcoded; read-only rendering). */}
              {entry ? (
                <pre
                  data-testid={`mm-config-effective-${slot}`}
                  className="bg-surface-secondary text-text-primary mt-2 max-h-40 overflow-y-auto whitespace-pre-wrap rounded p-2 font-mono text-xs"
                >
                  {entry.text}
                </pre>
              ) : (
                <p data-testid={`mm-config-effective-missing-${slot}`} className="text-text-secondary mt-2 text-xs">
                  {localize('com_ui_mm_review_config_slot_unavailable')}
                </p>
              )}

              {/* Default text underneath (honesty rule: never fabricated). */}
              <div className="mt-2">
                <span className="text-text-secondary text-xs">
                  {localize('com_ui_mm_review_config_default_label')}
                </span>
                {defaultText !== null ? (
                  <pre
                    data-testid={`mm-config-default-${slot}`}
                    className="text-text-secondary mt-1 max-h-32 overflow-y-auto whitespace-pre-wrap rounded border border-dashed border-border-medium p-2 font-mono text-xs"
                  >
                    {defaultText}
                  </pre>
                ) : (
                  <p data-testid={`mm-config-default-unavailable-${slot}`} className="text-text-secondary mt-1 text-xs">
                    {localize('com_ui_mm_review_config_default_unavailable')}
                  </p>
                )}
              </div>

              {/* Editing: append-only revision, ONLY when overridable. */}
              {overridable && (
                <div className="mt-2">
                  <textarea
                    data-testid={`mm-config-textarea-${slot}`}
                    aria-label={localize('com_ui_mm_review_config_edit_aria', { slot: slotLabel(slot) })}
                    className="border-border-medium bg-surface-primary h-16 w-full rounded-md border p-2 text-sm"
                    placeholder={localize('com_ui_mm_review_config_edit_placeholder', {
                      slot: slotLabel(slot),
                    })}
                    value={draft}
                    onChange={(e) => setDrafts((cur) => ({ ...cur, [slot]: e.target.value }))}
                  />
                  <Button
                    size="sm"
                    className="mt-1"
                    disabled={busy || !draft.trim()}
                    onClick={() => save(slot)}
                  >
                    {localize('com_ui_mm_review_config_save')}
                  </Button>
                </div>
              )}

              {/* Revision history: collapsible, append-only trail. */}
              <div className="mt-2">
                <button
                  type="button"
                  data-testid={`mm-config-history-toggle-${slot}`}
                  className="text-text-secondary flex items-center gap-1 text-xs"
                  aria-expanded={hist.open}
                  onClick={() => toggleHistory(slot)}
                >
                  {hist.open ? (
                    <ChevronDown className="size-3" aria-hidden="true" />
                  ) : (
                    <ChevronRight className="size-3" aria-hidden="true" />
                  )}
                  {localize('com_ui_mm_review_config_history_toggle')}
                </button>
                {hist.open && (
                  <div className="mt-1">
                    {hist.loading && (
                      <p data-testid={`mm-config-history-loading-${slot}`} className="text-text-secondary text-xs">
                        {localize('com_ui_mm_review_config_history_loading')}
                      </p>
                    )}
                    {hist.error && (
                      <p data-testid={`mm-config-history-error-${slot}`} className="text-text-secondary text-xs">
                        {localize('com_ui_mm_review_config_history_failed')}
                      </p>
                    )}
                    {!hist.loading && !hist.error && hist.history.length === 0 && (
                      <p data-testid={`mm-config-history-empty-${slot}`} className="text-text-secondary text-xs">
                        {localize('com_ui_mm_review_config_history_empty')}
                      </p>
                    )}
                    {hist.history.length > 0 && (
                      <ul className="space-y-1">
                        {hist.history.map((rev) => (
                          <li
                            key={`${rev.seq}-${rev.validFrom}`}
                            data-testid={`mm-config-history-entry-${slot}-${rev.seq}`}
                            className="text-text-secondary text-xs"
                          >
                            <span>{rev.validFrom}</span>
                            {rev.createdBy && <span> · {rev.createdBy}</span>}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ul>

      {saveError && (
        <p data-testid="mm-config-save-error" role="alert" className="text-text-secondary text-xs">
          {saveError}
        </p>
      )}

      {/* ── Per-pass toggles (MM-48): ceiling from deployment config,
          effective state per user; ceiling-disabled passes are locked. ── */}
      <div className="border-border-medium rounded-md border p-2">
        <h4 className="text-text-primary text-sm font-medium">
          {localize('com_ui_mm_review_config_passes_title')}
        </h4>
        <p className="text-text-secondary mt-1 text-xs">{localize('com_ui_mm_review_config_passes_note')}</p>
        {!passPrefs ? (
          <p data-testid="mm-config-passes-unavailable" className="text-text-secondary mt-2 text-xs">
            {localize('com_ui_mm_review_config_passes_unavailable')}
          </p>
        ) : (
          <ul className="mt-2 space-y-1.5">
            {Object.entries(PASS_LABEL_KEY).map(([passKey, labelKey]) => {
              const key = passKey as keyof MMPassFlags;
              const ceiling = passPrefs.ceiling[key] === true;
              const enabled = passPrefs.user[key] === true;
              /** Ceiling-disabled: not clickable, marked "set by admin". */
              const locked = !ceiling;
              const busy = savingPass === key;
              return (
                <li
                  key={passKey}
                  data-testid={`mm-config-pass-${passKey}`}
                  data-enabled={String(enabled)}
                  data-ceiling={String(ceiling)}
                  className="flex items-center justify-between gap-2"
                >
                  <span className="text-text-primary text-xs">{localize(labelKey)}</span>
                  <span className="flex items-center gap-1.5">
                    <TooltipAnchor
                      description={localize(PASS_HELP_KEY[passKey])}
                      side="top"
                      render={
                        <button
                          type="button"
                          className="text-text-secondary hover:text-text-primary rounded p-0.5"
                          aria-label={localize('com_ui_mm_review_help_aria', {
                            target: localize(labelKey),
                          })}
                          data-testid={`mm-config-pass-help-${passKey}`}
                        >
                          <CircleHelp className="size-3.5" aria-hidden="true" />
                        </button>
                      }
                    />
                    {locked && (
                      <span
                        data-testid={`mm-config-pass-admin-${passKey}`}
                        className="text-text-secondary rounded bg-surface-hover px-1.5 py-0.5 text-xs"
                      >
                        {localize('com_ui_mm_review_config_pass_admin_set')}
                      </span>
                    )}
                    {busy && (
                      <span
                        data-testid={`mm-config-pass-saving-${passKey}`}
                        role="status"
                        className="text-text-secondary text-xs"
                      >
                        {localize('com_ui_mm_review_config_pass_saving')}
                      </span>
                    )}
                    <input
                      type="checkbox"
                      role="switch"
                      aria-checked={enabled}
                      aria-label={localize(labelKey)}
                      checked={enabled}
                      disabled={locked}
                      onChange={() => togglePass(key)}
                      data-testid={`mm-config-pass-toggle-${passKey}`}
                      data-ceiling={String(ceiling)}
                      className="peer sr-only"
                    />
                    <span
                      aria-hidden="true"
                      className="bg-surface-hover h-4 w-7 rounded-full peer-checked:bg-status-success"
                    />
                    <span
                      className={
                        enabled
                          ? 'text-status-success text-xs'
                          : 'text-text-secondary rounded bg-surface-hover px-1.5 py-0.5 text-xs'
                      }
                    >
                      {localize(enabled ? 'com_ui_mm_review_config_pass_enabled' : 'com_ui_mm_review_config_pass_disabled')}
                    </span>
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        {passError && (
          <p data-testid="mm-config-pass-error" role="alert" className="text-text-secondary mt-2 text-xs">
            {passError}
          </p>
        )}
      </div>

      {/* ── Rebuild (BE-7): admin-only, estimate-first ── */}
      {isAdmin && (
        <div className="border-border-medium rounded-md border p-2" data-testid="mm-config-rebuild">
          <div className="flex items-start gap-1.5">
            <h4 className="text-text-primary text-sm font-medium">
              {localize('com_ui_mm_review_config_rebuild_title')}
            </h4>
            <TooltipAnchor
              description={localize('com_ui_mm_review_help_rebuild')}
              side="top"
              render={
                <button
                  type="button"
                  className="text-text-secondary hover:text-text-primary rounded p-0.5"
                  aria-label={localize('com_ui_mm_review_help_aria', {
                    target: localize('com_ui_mm_review_config_rebuild_title'),
                  })}
                  data-testid="mm-config-rebuild-help"
                >
                  <CircleHelp className="size-3.5" aria-hidden="true" />
                </button>
              }
            />
          </div>
          <p className="text-text-secondary mt-1 text-xs">{localize('com_ui_mm_review_config_rebuild_note')}</p>

          {rebuildError && (
            <p data-testid="mm-config-rebuild-error" role="alert" className="text-text-secondary mt-2 text-xs">
              {rebuildError}
            </p>
          )}

          {rebuildPhase === 'idle' && (
            <Button size="sm" variant="outline" className="mt-2" onClick={startEstimate}>
              {localize('com_ui_mm_review_config_rebuild')}
            </Button>
          )}
          {rebuildPhase === 'estimating' && (
            <p data-testid="mm-config-rebuild-estimating" role="status" className="text-text-secondary mt-2 text-xs">
              {localize('com_ui_mm_review_config_rebuild_estimating')}
            </p>
          )}
          {rebuildPhase === 'estimated' && estimate && (
            <div data-testid="mm-config-rebuild-estimate" className="mt-2">
              <ul className="text-text-secondary space-y-0.5 text-xs">
                <li>
                  {localize('com_ui_mm_review_config_rebuild_conversations', {
                    count: estimate.totals.conversations,
                  })}
                </li>
                <li>
                  {localize('com_ui_mm_review_config_rebuild_calls', {
                    count: estimate.totals.estimated_new_calls,
                  })}
                </li>
                <li>
                  {localize('com_ui_mm_review_config_rebuild_tokens', {
                    input: estimate.totals.estimated_input_tokens,
                    output: estimate.totals.estimated_output_tokens,
                    total: estimate.totals.estimated_total_tokens,
                  })}
                </li>
              </ul>
              <p className="text-text-secondary mt-1 text-xs">{estimate.note}</p>
              <div className="mt-2 flex gap-1.5">
                <Button size="sm" onClick={confirmRun}>
                  {localize('com_ui_mm_review_config_rebuild_confirm')}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setRebuildPhase('idle');
                    setEstimate(null);
                  }}
                >
                  {localize('com_ui_mm_review_config_rebuild_cancel')}
                </Button>
              </div>
            </div>
          )}
          {rebuildPhase === 'running' && (
            <p data-testid="mm-config-rebuild-running" role="status" className="text-text-secondary mt-2 text-xs">
              {localize('com_ui_mm_review_config_rebuild_running')}
            </p>
          )}
          {rebuildPhase === 'done' && runSummary && (
            <div data-testid="mm-config-rebuild-summary" className="mt-2">
              <ul className="text-text-secondary space-y-0.5 text-xs">
                {runSummary.users.map((u) => (
                  <li key={u.userId}>
                    {localize('com_ui_mm_review_config_rebuild_summary_user', {
                      conversations: u.conversations,
                      proposals: u.proposals,
                      persisted: u.persisted,
                      failedRows: u.failedRows,
                      pointersReStamped: u.pointersReStamped,
                    })}
                  </li>
                ))}
              </ul>
              <p className="text-text-secondary mt-1 text-xs">{runSummary.note}</p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
