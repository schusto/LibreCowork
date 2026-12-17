import { Button, TooltipAnchor } from '@librechat/client';
import { CircleHelp } from 'lucide-react';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks/useLocalize';
import type { MMPromptEntry } from '../api';

/** Pass key -> i18n label key (same table as PassToggleCard's, used here
 *  ONLY for the editor-help button's aria-label target, matching the
 *  original inline markup exactly). */
const PASS_LABEL_KEY: Record<string, TranslationKeys> = {
  extraction: 'com_ui_mm_review_config_pass_extraction',
  agentImprovement: 'com_ui_mm_review_config_pass_agent_improvement',
  personalLearning: 'com_ui_mm_review_config_pass_personal_learning',
  linkJudge: 'com_ui_mm_review_config_pass_link_judge',
};

/**
 * MM-134 (step 6): the slot's current-effective-prompt block, extracted
 * verbatim from ConfigRegion.tsx. Pure presentation: draft state, the
 * save handler and the edited-slot bookkeeping stay in the parent.
 *
 * Three branches (identical to the inline code they replace):
 *  - overridable AND an entry exists: the in-place editor (textarea,
 *    MM-59) plus the Save row with the no-rebuild disclosure (?) popup.
 *  - not overridable AND an entry exists: read-only <pre>, no save
 *    affordance.
 *  - no entry: the explicit missing-entry note (never a fake editor).
 *
 * Testids preserved exactly: mm-config-effective-{slot},
 * mm-config-effective-missing-{slot}, mm-config-editor-help-{slot}.
 */
export default function PromptEditor({
  slot,
  entry,
  draft,
  busy,
  overridable,
  passKey,
  slotLabel,
  onChange,
  onSave,
}: {
  slot: string;
  /** The effective entry for this slot, or undefined when missing. */
  entry: MMPromptEntry | undefined;
  /** Current editor draft (only meaningful when overridable). */
  draft: string;
  /** This slot's save is mid-flight. */
  busy: boolean;
  /** Server adminEditable flag: gates the textarea + Save row. */
  overridable: boolean;
  /** The ingestion pass this slot controls; drives the editor-help
   *  popup only (the toggle itself is PassToggleCard's). */
  passKey: string;
  /** Rendered slot label (parent-localized). */
  slotLabel: string;
  onChange: (value: string) => void;
  onSave: () => void;
}) {
  const localize = useLocalize();
  return (
    <>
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
              slot: slotLabel,
            })}
            placeholder={localize('com_ui_mm_review_config_edit_inplace_placeholder', {
              slot: slotLabel,
            })}
            className="border-border-medium bg-surface-secondary text-text-primary focus-visible:ring-focus-control mt-2 h-32 w-full rounded-md border p-2 font-mono text-xs focus-visible:ring-2 focus-visible:outline-hidden"
            value={draft}
            onChange={(e) => onChange(e.target.value)}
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
            onClick={onSave}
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
    </>
  );
}
