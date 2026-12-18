import { CircleHelp } from 'lucide-react';
import { Switch, TooltipAnchor } from '@librechat/client';
import type { MMPassFlags, MMPassPrefsResponse } from '../api';
import type { TranslationKeys } from '~/hooks/useLocalize';
import { useLocalize } from '~/hooks';

/** Pass key -> i18n label key (same table as ConfigRegion's PASS_LABEL_KEY). */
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

/**
 * MM-134 (step 4): ONE implementation of the MM-48 ceiling/user pass
 * toggle card, extracted verbatim from ConfigRegion.tsx. Pure
 * presentation: the optimistic toggle handler and all state stay in the
 * parent. Ceiling from the deployment config, effective state per user;
 * a ceiling-disabled pass renders as a locked switch with the "set by
 * admin" badge. Prefs-unavailable renders an explicit note, never a
 * fake toggle (honesty rule).
 *
 * The error note differs between the two historical call sites and is
 * preserved per-site via `errorPlacement` (additive extraction, no
 * behavior unification):
 *  - 'sibling': the slot-card copy. The <p> renders OUTSIDE the card
 *    (next sibling in the parent) and carries testid mm-config-pass-error.
 *  - 'inside': the standalone link-judge card copy. The <p> renders
 *    INSIDE the card with NO testid (matches the original link-judge
 *    markup exactly; do not "fix" this).
 */
export default function PassToggleCard({
  passKey,
  passPrefs,
  saving,
  errorMessage,
  errorPlacement,
  onToggle,
  className,
  renderError,
}: {
  passKey: keyof MMPassFlags;
  /** Full prefs response, or null while unavailable / failed. */
  passPrefs: MMPassPrefsResponse | null;
  /** This pass is mid-PUT. */
  saving: boolean;
  /** Error message for THIS passKey, or null. */
  errorMessage: string | null;
  /** Where the error <p> renders (see doc comment above). */
  errorPlacement: 'sibling' | 'inside';
  onToggle: () => void;
  /** Outer wrapper classes; default = the slot-card inline variant
   *  (dashed bottom border). The link-judge card passes its own. */
  className?: string;
  /** 'sibling' sites only: render the error <p> outside the card. */
  renderError?: boolean;
}) {
  const localize = useLocalize();
  const errorNote = errorMessage ? (
    <p
      {...(errorPlacement === 'sibling' ? { 'data-testid': 'mm-config-pass-error' } : {})}
      role="alert"
      className="text-text-secondary mt-1 text-xs"
    >
      {errorMessage}
    </p>
  ) : null;

  return (
    <div
      data-testid={`mm-config-pass-${passKey}`}
      data-enabled={String(passPrefs?.user[passKey] === true)}
      data-ceiling={String(passPrefs?.ceiling[passKey] === true)}
      className={
        className ??
        'border-border-medium mt-1.5 flex items-center gap-1.5 border-b border-dashed pb-1.5'
      }
    >
      {!passPrefs ? (
        <span className="text-text-secondary text-xs">
          {localize('com_ui_mm_review_config_passes_unavailable')}
        </span>
      ) : (
        <>
          <span className="text-text-primary text-xs">{localize(PASS_LABEL_KEY[passKey])}</span>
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
          {saving && (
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
              onCheckedChange={onToggle}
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
      {errorPlacement === 'inside' && errorNote}
      {errorPlacement === 'sibling' && renderError && errorNote}
    </div>
  );
}
