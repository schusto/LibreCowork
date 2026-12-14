import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { Button, useToastContext } from '@librechat/client';
import { mmPage, mmResolve, MMPage, MMRow } from './api';
import { useLocalize } from '~/hooks';

/**
 * Detail drawer for one page: its facts, its ledger rows, and the lifecycle
 * actions (confirm / reject / correct). Correct opens an inline editor that
 * submits the user's own wording as the attested replacement (new_text).
 */
/** Loading / not-found states as flat early returns; keeps the drawer body's
 *  single condition free of nesting. */
function DrawerState({ loading, notFound }: { loading: boolean; notFound: boolean }) {
  const localize = useLocalize();
  if (loading) {
    return (
      <p className="text-text-secondary text-sm">{localize('com_ui_mm_review_drawer_loading')}</p>
    );
  }
  if (notFound) {
    return (
      <p className="text-text-secondary text-sm">{localize('com_ui_mm_review_drawer_not_found')}</p>
    );
  }
  return null;
}

export default function MMDetailDrawer({ slug, onClose }: { slug: string; onClose: () => void }) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const [page, setPage] = useState<MMPage | null>(null);
  const [rows, setRows] = useState<MMRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [correcting, setCorrecting] = useState(false);
  const [newText, setNewText] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setLoading(true);
    mmPage(slug)
      .then((res) => {
        setPage(res.page ?? null);
        setRows(res.rows ?? []);
      })
      .catch(() => {
        setPage(null);
        setRows([]);
      })
      .finally(() => setLoading(false));
  }, [slug]);

  const resolve = (decision: 'confirm' | 'reject' | 'correct', extra?: Record<string, string>) => {
    setBusy(true);
    mmResolve({ slug, decision, ...extra })
      .then(() => {
        showToast({
          message: localize('com_ui_mm_review_assumption_applied', { decision }),
          status: 'success',
        });
        setCorrecting(false);
        setNewText('');
        // reload the drawer
        mmPage(slug).then((res) => {
          setPage(res.page ?? null);
          setRows(res.rows ?? []);
        });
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
      .finally(() => setBusy(false));
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/40" onClick={onClose}>
      <div
        className="bg-surface-secondary h-full w-full max-w-md overflow-y-auto p-4 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-start justify-between">
          <div>
            <h2 className="text-text-primary text-base font-semibold">
              {(page?.subject as string) || slug}
            </h2>
            <p className="text-text-secondary text-xs">{slug}</p>
          </div>
          <Button
            variant="ghost"
            size="icon"
            className="size-8"
            onClick={onClose}
            aria-label={localize('com_ui_mm_review_detail_close')}
          >
            <X className="size-4" />
          </Button>
        </div>

        {(loading || !page) && <DrawerState loading={loading} notFound={!page} />}
        {!loading && page && (
          <>
            <div className="mb-3 flex flex-wrap gap-1 text-xs">
              <span className="bg-surface-hover text-text-primary rounded px-2 py-0.5">
                {localize('com_ui_mm_review_drawer_status_label', {
                  value: (page.status as string) || '—',
                })}
              </span>
              <span className="bg-surface-hover text-text-primary rounded px-2 py-0.5">
                {localize('com_ui_mm_review_drawer_lifecycle_label', {
                  value: (page.lifecycle as string) || '—',
                })}
              </span>
            </div>

            {/* Actions */}
            <div className="mb-4 flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="outline"
                className="border-border-medium"
                disabled={busy}
                onClick={() => resolve('confirm')}
              >
                {localize('com_ui_mm_review_assumption_confirm')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="border-border-medium"
                disabled={busy}
                onClick={() => resolve('reject')}
              >
                {localize('com_ui_mm_review_assumption_reject')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="border-border-medium"
                disabled={busy}
                onClick={() => setCorrecting((v) => !v)}
              >
                {localize('com_ui_mm_review_assumption_correct')}
              </Button>
            </div>

            {correcting && (
              <div className="mb-4">
                <label
                  className="text-text-primary mb-1 block text-xs font-medium"
                  htmlFor="mm-correct-text"
                >
                  {localize('com_ui_mm_review_detail_correct_label')}
                </label>
                <textarea
                  id="mm-correct-text"
                  className="border-border-medium bg-surface-primary h-20 w-full rounded-md border p-2 text-sm"
                  value={newText}
                  onChange={(e) => setNewText(e.target.value)}
                />
                <Button
                  size="sm"
                  className="mt-1"
                  disabled={busy || !newText.trim()}
                  onClick={() => resolve('correct', { new_text: newText.trim() })}
                >
                  {localize('com_ui_mm_review_assumption_apply_correction')}
                </Button>
              </div>
            )}

            {/* Facts */}
            <h3 className="text-text-secondary mb-1 text-xs font-semibold uppercase">
              {localize('com_ui_mm_review_drawer_facts_title')}
            </h3>
            <ul className="text-text-primary mb-4 space-y-1">
              {(page.facts ?? []).map((f, i) => (
                <li key={i} className="bg-surface-hover rounded p-2 text-sm">
                  {(f.statement as string) || (f.lesson as string) || JSON.stringify(f)}
                </li>
              ))}
              {(page.facts ?? []).length === 0 && (
                <li className="text-text-secondary text-sm">
                  {localize('com_ui_mm_review_drawer_facts_empty')}
                </li>
              )}
            </ul>

            {/* Ledger rows */}
            <h3 className="text-text-secondary mb-1 text-xs font-semibold uppercase">
              {localize('com_ui_mm_review_drawer_ledger_title', { count: rows.length })}
            </h3>
            <ul className="text-text-primary space-y-1">
              {rows.map((r) => (
                <li key={r.id} className="border-border-medium rounded border p-2 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="text-text-secondary font-mono">{r.id.slice(0, 8)}</span>
                    <span className="text-text-secondary">
                      {r.attested
                        ? localize('com_ui_mm_review_drawer_attested')
                        : localize('com_ui_mm_review_drawer_inferred')}
                      {r.lifecycle ? ` · ${r.lifecycle}` : ''}
                    </span>
                  </div>
                  <div className="text-text-primary mt-0.5">
                    {(r.lesson as string) || (r.statement as string) || r.kind || '—'}
                  </div>
                </li>
              ))}
              {rows.length === 0 && (
                <li className="text-text-secondary text-sm">
                  {localize('com_ui_mm_review_drawer_ledger_empty')}
                </li>
              )}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}
