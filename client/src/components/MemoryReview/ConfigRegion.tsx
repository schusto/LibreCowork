import { useCallback, useEffect, useState } from 'react';
import { SystemRoles } from 'librechat-data-provider';
import { Button, Spinner, Switch, TooltipAnchor } from '@librechat/client';
import { AlertCircle, ChevronDown, ChevronRight, CircleHelp } from 'lucide-react';
import type { TranslationKeys } from '~/hooks/useLocalize';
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
import { useLocalize, useAuthContext } from '~/hooks';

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
 * Per-pass toggles (MM-48, relocated per-slot by MM-58) come from GET
 * /api/mm-memory/pass-prefs: the deployment config (librechat.yaml
 * memory.mm.ingest.passes) is the ADMIN CEILING; a config-disabled pass
 * renders as a disabled switch with a "set by admin" note, a
 * config-enabled pass is a user toggle that PUTs the new state and
 * reconciles from the response (server clamps to the ceiling). Each
 * toggle sits inside its slot card, before the prompt content. GET /config still drives the defaults-provenance labels.
 * Defaults provenance (BE-6) labels each slot's default as shipped text
 * file or yaml override.
 *
 * Rebuild (BE-7) is admin-gated client-side via SystemRoles.ADMIN (the
 * server enforces it too): estimate first, explicit "Confirm rebuild"
 * second, then the run summary. Non-admins never see the control.
 */

/** The three slots, in display order. */
const SLOTS = ['memory-extraction', 'agent-improvement', 'personal-learning'] as const;

/** MM-70: the LLM link judge toggle (pass key linkJudge) has NO prompt slot
 *  card of its own; the 'link-judge' prompt is admin-managed server-side.
 *  The toggle renders in a dedicated card after the three slot cards. */
const LINK_JUDGE_PASS_KEY = 'linkJudge';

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
  linkJudge: 'com_ui_mm_review_config_pass_link_judge',
};

/** Pass key -> i18n help-popup key (MM-49 / UI-5c). */
const PASS_HELP_KEY: Record<string, TranslationKeys> = {
  extraction: 'com_ui_mm_review_help_pass_extraction',
  agentImprovement: 'com_ui_mm_review_help_pass_agent_improvement',
  personalLearning: 'com_ui_mm_review_help_pass_personal_learning',
  linkJudge: 'com_ui_mm_review_help_pass_link_judge',
};

/** Slot -> ingestion pass key (MM-58). Verified against MMPassFlags in
 *  api.ts: extraction / agentImprovement / personalLearning. */
const SLOT_PASS_KEY: Record<string, keyof MMPassFlags> = {
  'memory-extraction': 'extraction',
  'agent-improvement': 'agentImprovement',
  'personal-learning': 'personalLearning',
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

/** MM-59: seed the in-place editor draft from the effective text. A slot
 *  the user has typed in (present in `edited`) keeps its draft; every other
 *  slot is re-seeded from the live effective entry so the editor always
 *  shows the current text until the user edits it. */
const seedDrafts = (
  list: MMPromptEntry[],
  current: Record<string, string>,
  edited: ReadonlySet<string> = new Set(),
): Record<string, string> => {
  const next = { ...current };
  for (const p of list ?? []) {
    if (!edited.has(p.slot)) next[p.slot] = p.text;
  }
  return next;
};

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
  const [passError, setPassError] = useState<{ passKey: string; message: string } | null>(null);
  const [histories, setHistories] = useState<Record<string, HistoryState>>({});
  /** Per-slot editor draft + busy flag (only meaningful when overridable). */
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  /** MM-59: slots whose draft the user has typed in. A slot NOT in this set
   *  gets its draft re-seeded from the effective text on every refresh, so
   *  the in-place editor always shows the live effective text until edited. */
  const [editedSlots, setEditedSlots] = useState<Set<string>>(new Set());
  const [savingSlot, setSavingSlot] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  /** Rebuild state machine (admin only; estimate-first, no shortcut). */
  const [rebuildPhase, setRebuildPhase] = useState<RebuildPhase>('idle');
  const [estimate, setEstimate] = useState<MMRebuildEstimate | null>(null);
  const [runSummary, setRunSummary] = useState<MMRebuildSummary | null>(null);
  const [rebuildError, setRebuildError] = useState<string | null>(null);

  /** MM-58 defect fix: prefetch history for revision-sourced slots so the
   *  default (the oldest 'seed' row) is visible underneath the override
   *  WITHOUT the user expanding history. Honesty rule intact: a failed
   *  fetch or a missing seed row keeps the explicit "default unavailable"
   *  note; nothing is fabricated. */
  const prefetchRevisionHistory = useCallback((list: MMPromptEntry[]) => {
    const revisions = (list ?? []).filter((p) => p.source === 'revision');
    if (revisions.length === 0) return;
    setHistories((h) => {
      const next = { ...h };
      for (const p of revisions) {
        next[p.slot] = { ...(next[p.slot] ?? emptyHistory()), loading: true };
      }
      return next;
    });
    for (const p of revisions) {
      mmPromptHistory(p.slot)
        .then((res) =>
          setHistories((h) => ({
            ...h,
            [p.slot]: {
              ...(h[p.slot] ?? emptyHistory()),
              loading: false,
              error: false,
              history: res.history ?? [],
            },
          })),
        )
        .catch(() =>
          setHistories((h) => ({
            ...h,
            [p.slot]: { ...(h[p.slot] ?? emptyHistory()), loading: false, error: true },
          })),
        );
    }
  }, []);

  /** Load prompts + deployment config. Config failure must not take the
   *  prompts down with it: the toggles are secondary, the slots are not. */
  const load = useCallback(() => {
    setPhase('loading');
    setError(null);
    mmPrompts()
      .then((res) => {
        const list = res.prompts ?? [];
        setPrompts(list);
        setOverridable(res.overridable === true);
        setHistories({});
        // MM-59: seed the in-place editor draft from the effective text.
        setDrafts(seedDrafts(list, {}));
        setEditedSlots(new Set());
        setSaveError(null);
        setPhase('ready');
        prefetchRevisionHistory(list);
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
  }, [prefetchRevisionHistory]);

  useEffect(() => {
    load();
  }, [load]);

  /** Refresh one slot after a save (the endpoint is append-only; the list
   *  endpoint re-resolves the effective entry). */
  const refreshSlot = useCallback(
    (_slot: string) => {
      return mmPrompts().then((res) => {
        const list = res.prompts ?? [];
        setPrompts(list);
        setOverridable(res.overridable === true);
        // MM-59: the refreshed effective text stays in the editor for slots
        // the user has not typed in; edited slots keep their draft.
        setDrafts((cur) => seedDrafts(list, cur, editedSlots));
        // MM-58: keep revision-sourced slots' history cache current so the
        // default text underneath an override stays honest.
        prefetchRevisionHistory(list);
      });
    },
    [prefetchRevisionHistory, editedSlots],
  );

  /** MM-58 defect fix: (re-)fetch one slot's history trail, resetting the
   *  cache so a save's new revision shows without manual toggling. */
  const refreshHistory = useCallback((slot: string) => {
    setHistories((h) => ({ ...h, [slot]: { ...(h[slot] ?? emptyHistory()), loading: true } }));
    return mmPromptHistory(slot)
      .then((res) =>
        setHistories((h) => ({
          ...h,
          [slot]: {
            ...(h[slot] ?? emptyHistory()),
            loading: false,
            error: false,
            history: res.history ?? [],
          },
        })),
      )
      .catch(() =>
        setHistories((h) => ({
          ...h,
          [slot]: { ...(h[slot] ?? emptyHistory()), loading: false, error: true },
        })),
      );
  }, []);

  const save = (slot: string) => {
    const text = (drafts[slot] ?? '').trim();
    if (!text) return;
    // MM-59: suppress no-op revisions — saving text identical to the
    // current effective text would append a pointless revision.
    const effective = prompts.find((p) => p.slot === slot)?.text;
    if (effective !== undefined && text === effective.trim()) return;
    setSavingSlot(slot);
    setSaveError(null);
    mmPromptSave(slot, text)
      .then(() => refreshSlot(slot))
      .then(() => {
        // MM-58 defect fix: a save appends a revision, so an OPEN history
        // section must re-fetch immediately (the cache would otherwise go
        // stale and hide the new revision).
        if (histories[slot]?.open) return refreshHistory(slot);
      })
      // MM-59: no draft clearing here. The refreshed effective text IS the
      // edited text; refreshSlot above keeps the edited slot's draft (the
      // slot stays marked 'edited') so the editor never goes empty after
      // a save.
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
    // MM-59 persistence fix: the server clampToCeiling treats ABSENT keys
    // as reset-to-ceiling, so a single-key PUT silently clobbers the other
    // passes. Send the FULL desired state for every pass key (MM-70: four).
    mmPutPassPrefs({ ...passPrefs.user, [passKey]: next })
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
        setPassError({
          passKey,
          message: localize('com_ui_mm_review_config_pass_save_failed', {
            error: (e?.message as string) ?? String(e),
          }),
        });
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
        <p className="text-text-primary text-sm">
          {localize('com_ui_mm_review_config_load_failed')}
        </p>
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
          /** MM-58: the ingestion pass this slot controls (toggle lives here). */
          const passKey = SLOT_PASS_KEY[slot];
          const passBusy = passKey ? savingPass === passKey : false;
          const passErr = passError && passError.passKey === passKey ? passError.message : null;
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
                        : 'com_ui_mm_review_config_provenance_prompt_file',
                    )}
                  </span>
                )}
              </div>

              {/* MM-58: the per-pass toggle lives INSIDE the slot, BEFORE the
                  prompt content. Ceiling from deployment config, effective
                  state per user; ceiling-disabled passes are locked with the
                  "set by admin" badge. Prefs-unavailable renders an explicit
                  note, never a fake toggle. */}
              {passKey && (
                <div
                  data-testid={`mm-config-pass-${passKey}`}
                  data-enabled={String(passPrefs?.user[passKey] === true)}
                  data-ceiling={String(passPrefs?.ceiling[passKey] === true)}
                  className="border-border-medium mt-1.5 flex items-center gap-1.5 border-b border-dashed pb-1.5"
                >
                  {!passPrefs ? (
                    <span className="text-text-secondary text-xs">
                      {localize('com_ui_mm_review_config_passes_unavailable')}
                    </span>
                  ) : (
                    <>
                      <span className="text-text-primary text-xs">
                        {localize(PASS_LABEL_KEY[passKey])}
                      </span>
                      <TooltipAnchor
                        description={localize(PASS_HELP_KEY[passKey])}
                        side="top"
                        render={
                          <button
                            type="button"
                            className="text-text-secondary hover:text-text-primary rounded p-0.5"
                            aria-label={localize('com_ui_mm_review_help_aria', {
                              target: localize(PASS_LABEL_KEY[passKey]),
                            })}
                            data-testid={`mm-config-pass-help-${passKey}`}
                          >
                            <CircleHelp className="size-3.5" aria-hidden="true" />
                          </button>
                        }
                      />
                      {passPrefs.ceiling[passKey] !== true && (
                        <span
                          data-testid={`mm-config-pass-admin-${passKey}`}
                          className="text-text-secondary bg-surface-hover rounded px-1.5 py-0.5 text-xs"
                        >
                          {localize('com_ui_mm_review_config_pass_admin_set')}
                        </span>
                      )}
                      {passBusy && (
                        <span
                          data-testid={`mm-config-pass-saving-${passKey}`}
                          role="status"
                          className="text-text-secondary text-xs"
                        >
                          {localize('com_ui_mm_review_config_pass_saving')}
                        </span>
                      )}
                      <span className="ml-auto flex items-center gap-1.5">
                        {/* MM-59: the app-standard Switch (Radix role="switch",
                            theme tokens bg-surface-inverted / bg-switch-unchecked). */}
                        <Switch
                          checked={passPrefs.user[passKey] === true}
                          onCheckedChange={() => togglePass(passKey)}
                          disabled={passPrefs.ceiling[passKey] !== true}
                          aria-label={localize(PASS_LABEL_KEY[passKey])}
                          data-testid={`mm-config-pass-toggle-${passKey}`}
                        />
                        <span
                          className={
                            passPrefs.user[passKey] === true
                              ? 'text-status-success text-xs'
                              : 'text-text-secondary bg-surface-hover rounded px-1.5 py-0.5 text-xs'
                          }
                        >
                          {localize(
                            passPrefs.user[passKey] === true
                              ? 'com_ui_mm_review_config_pass_enabled'
                              : 'com_ui_mm_review_config_pass_disabled',
                          )}
                        </span>
                      </span>
                    </>
                  )}
                </div>
              )}
              {passErr && (
                <p
                  data-testid="mm-config-pass-error"
                  role="alert"
                  className="text-text-secondary mt-1 text-xs"
                >
                  {passErr}
                </p>
              )}

              {/* Current effective prompt (user content: never translated,
                  never hardcoded). MM-59: when overridable AND an entry
                  exists the effective text is the EDITOR itself — the same
                  testid, an in-place textarea seeded from entry.text; a
                  save appends a new revision server-side. When not
                  overridable the read-only <pre> rendering is unchanged. */}
              {/* eslint-disable-next-line no-nested-ternary */}
              {entry ? (
                overridable ? (
                  <textarea
                    data-testid={`mm-config-effective-${slot}`}
                    aria-label={localize('com_ui_mm_review_config_edit_inplace_aria', {
                      slot: slotLabel(slot),
                    })}
                    placeholder={localize('com_ui_mm_review_config_edit_inplace_placeholder', {
                      slot: slotLabel(slot),
                    })}
                    className="border-border-medium bg-surface-secondary text-text-primary focus-visible:ring-focus-control mt-2 h-32 w-full rounded-md border p-2 font-mono text-xs focus-visible:ring-2 focus-visible:outline-hidden"
                    value={draft}
                    onChange={(e) => {
                      const value = e.target.value;
                      setDrafts((cur) => ({ ...cur, [slot]: value }));
                      setEditedSlots((cur) => new Set(cur).add(slot));
                    }}
                  />
                ) : (
                  <pre
                    data-testid={`mm-config-effective-${slot}`}
                    className="bg-surface-secondary text-text-primary mt-2 max-h-40 overflow-y-auto rounded p-2 font-mono text-xs whitespace-pre-wrap"
                  >
                    {entry.text}
                  </pre>
                )
              ) : (
                <p
                  data-testid={`mm-config-effective-missing-${slot}`}
                  className="text-text-secondary mt-2 text-xs"
                >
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
                    className="text-text-secondary border-border-medium mt-1 max-h-32 overflow-y-auto rounded border border-dashed p-2 font-mono text-xs whitespace-pre-wrap"
                  >
                    {defaultText}
                  </pre>
                ) : (
                  <p
                    data-testid={`mm-config-default-unavailable-${slot}`}
                    className="text-text-secondary mt-1 text-xs"
                  >
                    {localize('com_ui_mm_review_config_default_unavailable')}
                  </p>
                )}
              </div>

              {/* MM-59: the in-place editor IS the only way to change the
                  active prompt (the old append-only textarea is gone). This
                  row carries the Save button + the editor help popup. Save
                  stays disabled while the text is empty or unchanged from
                  the effective text (no no-op revisions). */}
              {overridable && entry && (
                <div className="mt-1 flex items-center gap-1.5">
                  <Button
                    size="sm"
                    disabled={busy || !draft.trim() || draft.trim() === (entry.text ?? '').trim()}
                    onClick={() => save(slot)}
                  >
                    {localize('com_ui_mm_review_config_save')}
                  </Button>
                  {/* MM-62 (UI-13): the Save-row (?) carries the no-rebuild
                      disclosure (NEW key), not the frozen MM-49 pass help the
                      toggle's (?) already shows. The duplicate is gone. */}
                  {passKey && (
                    <TooltipAnchor
                      description={localize('com_ui_mm_review_config_save_help')}
                      side="top"
                      render={
                        <button
                          type="button"
                          className="text-text-secondary hover:text-text-primary rounded p-0.5"
                          aria-label={localize('com_ui_mm_review_help_aria', {
                            target: localize(PASS_LABEL_KEY[passKey]),
                          })}
                          data-testid={`mm-config-editor-help-${slot}`}
                        >
                          <CircleHelp className="size-3.5" aria-hidden="true" />
                        </button>
                      }
                    />
                  )}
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
                      <p
                        data-testid={`mm-config-history-loading-${slot}`}
                        className="text-text-secondary text-xs"
                      >
                        {localize('com_ui_mm_review_config_history_loading')}
                      </p>
                    )}
                    {hist.error && (
                      <p
                        data-testid={`mm-config-history-error-${slot}`}
                        className="text-text-secondary text-xs"
                      >
                        {localize('com_ui_mm_review_config_history_failed')}
                      </p>
                    )}
                    {!hist.loading && !hist.error && hist.history.length === 0 && (
                      <p
                        data-testid={`mm-config-history-empty-${slot}`}
                        className="text-text-secondary text-xs"
                      >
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

      {/* MM-70: the LLM link judge toggle. Same MM-48 discipline as the
          per-slot toggles (ceiling from the deployment config, per-user
          choice, "set by admin" badge when the ceiling disables it) but in
          its own card: the judge has no prompt-slot card here (the
          'link-judge' prompt is admin-managed server-side). The
          deterministic linkage stays background: always on, no toggle. */}
      <div
        data-testid={`mm-config-pass-${LINK_JUDGE_PASS_KEY}`}
        data-enabled={String(passPrefs?.user[LINK_JUDGE_PASS_KEY] === true)}
        data-ceiling={String(passPrefs?.ceiling[LINK_JUDGE_PASS_KEY] === true)}
        className="border-border-medium rounded-md border p-2"
      >
        {!passPrefs ? (
          <span className="text-text-secondary text-xs">
            {localize('com_ui_mm_review_config_passes_unavailable')}
          </span>
        ) : (
          <div className="flex items-center gap-1.5">
            <span className="text-text-primary text-xs">
              {localize(PASS_LABEL_KEY[LINK_JUDGE_PASS_KEY])}
            </span>
            <TooltipAnchor
              description={localize(PASS_HELP_KEY[LINK_JUDGE_PASS_KEY])}
              side="top"
              render={
                <button
                  type="button"
                  className="text-text-secondary hover:text-text-primary rounded p-0.5"
                  aria-label={localize('com_ui_mm_review_help_aria', {
                    target: localize(PASS_LABEL_KEY[LINK_JUDGE_PASS_KEY]),
                  })}
                  data-testid={`mm-config-pass-help-${LINK_JUDGE_PASS_KEY}`}
                >
                  <CircleHelp className="size-3.5" aria-hidden="true" />
                </button>
              }
            />
            {passPrefs.ceiling[LINK_JUDGE_PASS_KEY] !== true && (
              <span
                data-testid={`mm-config-pass-admin-${LINK_JUDGE_PASS_KEY}`}
                className="text-text-secondary bg-surface-hover rounded px-1.5 py-0.5 text-xs"
              >
                {localize('com_ui_mm_review_config_pass_admin_set')}
              </span>
            )}
            {savingPass === LINK_JUDGE_PASS_KEY && (
              <span
                data-testid={`mm-config-pass-saving-${LINK_JUDGE_PASS_KEY}`}
                role="status"
                className="text-text-secondary text-xs"
              >
                {localize('com_ui_mm_review_config_pass_saving')}
              </span>
            )}
            <span className="ml-auto flex items-center gap-1.5">
              <Switch
                checked={passPrefs.user[LINK_JUDGE_PASS_KEY] === true}
                onCheckedChange={() => togglePass(LINK_JUDGE_PASS_KEY)}
                disabled={passPrefs.ceiling[LINK_JUDGE_PASS_KEY] !== true}
                aria-label={localize(PASS_LABEL_KEY[LINK_JUDGE_PASS_KEY])}
                data-testid={`mm-config-pass-toggle-${LINK_JUDGE_PASS_KEY}`}
              />
              <span
                className={
                  passPrefs.user[LINK_JUDGE_PASS_KEY] === true
                    ? 'text-status-success text-xs'
                    : 'text-text-secondary bg-surface-hover rounded px-1.5 py-0.5 text-xs'
                }
              >
                {localize(
                  passPrefs.user[LINK_JUDGE_PASS_KEY] === true
                    ? 'com_ui_mm_review_config_pass_enabled'
                    : 'com_ui_mm_review_config_pass_disabled',
                )}
              </span>
            </span>
          </div>
        )}
        {passError && passError.passKey === LINK_JUDGE_PASS_KEY && (
          <p role="alert" className="text-text-secondary mt-1 text-xs">
            {passError.message}
          </p>
        )}
      </div>

      {saveError && (
        <p data-testid="mm-config-save-error" role="alert" className="text-text-secondary text-xs">
          {saveError}
        </p>
      )}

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
          <p className="text-text-secondary mt-1 text-xs">
            {localize('com_ui_mm_review_config_rebuild_note')}
          </p>

          {rebuildError && (
            <p
              data-testid="mm-config-rebuild-error"
              role="alert"
              className="text-text-secondary mt-2 text-xs"
            >
              {rebuildError}
            </p>
          )}

          {rebuildPhase === 'idle' && (
            <Button size="sm" variant="outline" className="mt-2" onClick={startEstimate}>
              {localize('com_ui_mm_review_config_rebuild')}
            </Button>
          )}
          {rebuildPhase === 'estimating' && (
            <p
              data-testid="mm-config-rebuild-estimating"
              role="status"
              className="text-text-secondary mt-2 text-xs"
            >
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
                  className=""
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
            <p
              data-testid="mm-config-rebuild-running"
              role="status"
              className="text-text-secondary mt-2 text-xs"
            >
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
