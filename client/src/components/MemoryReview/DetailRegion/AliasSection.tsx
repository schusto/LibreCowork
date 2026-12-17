import { useState } from 'react';
import { Button, useToastContext } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { mmAliasRevoke, mmPageAliases, MMAliasRow } from '../api';

/** MM-67 (scope 4): the page's alias state shape (the parent DetailRegion
 *  owns the loaded state; the type travels with the section). */
export interface AliasState {
  canonical: string;
  isAlias: boolean;
  aliasOf?: string;
  rows: MMAliasRow[];
}

/**
 * MM-88 (M10-B): the Alias section, extracted verbatim from
 * DetailRegion.tsx (MM-67 scope 4). Owns its own confirm/error state (the
 * two useStates that existed ONLY for this section) and the revoke action;
 * the parent passes the loaded alias state, the verdict row and the
 * navigate hook. The fetch + revoke logic is unchanged.
 */
export default function AliasSection({
  slug,
  aliases,
  aliasVerdictRow,
  busyRevoke,
  onNavigateToSlug,
  onSetAliases,
  onBusy,
}: {
  slug: string | null;
  aliases: AliasState | null;
  aliasVerdictRow: MMAliasRow | undefined;
  busyRevoke: boolean;
  onNavigateToSlug?: (slug: string) => void;
  onSetAliases: (a: AliasState | null) => void;
  onBusy: (busy: boolean) => void;
}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  /** MM-67: revoke confirm state (two-step, the reject pattern) and the
   *  inline error slot for a failed revoke (409 / network). */
  const [confirmingRevoke, setConfirmingRevoke] = useState(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  /** MM-67 (scope 4): revoke the live alias on this slug. POST appends the
   *  alias_revoke verdict row; on success the aliases section is refetched
   *  (the section then hides: canonical === slug). On 409 / error an inline
   *  message shows, the region never crashes. */
  const doRevokeAlias = () => {
    if (!slug) return;
    onBusy(true);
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
        onSetAliases({
          canonical: res.canonical,
          isAlias: res.isAlias === true,
          aliasOf: res.aliasOf,
          rows: Array.isArray(res.rows) ? res.rows : [],
        });
      })
      .catch((e) => {
        setRevokeError((e?.message as string) ?? String(e));
      })
      .finally(() => onBusy(false));
  };

  return (
    <>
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
                    disabled={busyRevoke}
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
                        disabled={busyRevoke}
                        data-testid="mm-alias-revoke-final"
                        onClick={doRevokeAlias}
                      >
                        {localize('com_ui_mm_review_detail_alias_revoke_yes')}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busyRevoke}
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
  );
}
