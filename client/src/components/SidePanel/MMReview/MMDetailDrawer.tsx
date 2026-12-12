import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { Button, useToastContext } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { mmPage, mmResolve, MMPage, MMRow } from './api';

/**
 * Detail drawer for one page: its facts, its ledger rows, and the lifecycle
 * actions (confirm / reject / correct). Correct opens an inline editor that
 * submits the user's own wording as the attested replacement (new_text).
 */
export default function MMDetailDrawer({
  slug,
  onClose,
}: {
  slug: string;
  onClose: () => void;
}) {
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
        showToast({ message: `${decision} applied`, status: 'success' });
        setCorrecting(false);
        setNewText('');
        // reload the drawer
        mmPage(slug).then((res) => {
          setPage(res.page ?? null);
          setRows(res.rows ?? []);
        });
      })
      .catch((e) => showToast({ message: `${decision} failed: ${e?.message ?? e}`, status: 'error' }))
      .finally(() => setBusy(false));
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/40" onClick={onClose}>
      <div
        className="h-full w-full max-w-md overflow-y-auto bg-surface p-4 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-start justify-between">
          <div>
            <h2 className="text-base font-semibold">
              {(page?.subject as string) || slug}
            </h2>
            <p className="text-text-secondary text-xs">{slug}</p>
          </div>
          <Button variant="ghost" size="icon" className="size-8" onClick={onClose} aria-label="Close">
            <X className="size-4" />
          </Button>
        </div>

        {loading ? (
          <p className="text-text-secondary text-sm">Loading…</p>
        ) : !page ? (
          <p className="text-text-secondary text-sm">Page not found.</p>
        ) : (
          <>
            <div className="mb-3 flex flex-wrap gap-1 text-xs">
              <span className="rounded bg-surface-hover px-2 py-0.5">
                status: {(page.status as string) || '—'}
              </span>
              <span className="rounded bg-surface-hover px-2 py-0.5">
                lifecycle: {(page.lifecycle as string) || '—'}
              </span>
            </div>

            {/* Actions */}
            <div className="mb-4 flex flex-wrap gap-2">
              <Button size="sm" variant="outline" disabled={busy} onClick={() => resolve('confirm')}>
                Confirm
              </Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => resolve('reject')}>
                Reject
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => setCorrecting((v) => !v)}
              >
                Correct
              </Button>
            </div>

            {correcting && (
              <div className="mb-4">
                <label className="mb-1 block text-xs font-medium" htmlFor="mm-correct-text">
                  Corrected wording (your own words, attested)
                </label>
                <textarea
                  id="mm-correct-text"
                  className="h-20 w-full rounded-md border border-border bg-background p-2 text-sm"
                  value={newText}
                  onChange={(e) => setNewText(e.target.value)}
                />
                <Button
                  size="sm"
                  className="mt-1"
                  disabled={busy || !newText.trim()}
                  onClick={() => resolve('correct', { new_text: newText.trim() })}
                >
                  Apply correction
                </Button>
              </div>
            )}

            {/* Facts */}
            <h3 className="mb-1 text-xs font-semibold uppercase text-text-secondary">Facts</h3>
            <ul className="mb-4 space-y-1">
              {(page.facts ?? []).map((f, i) => (
                <li key={i} className="rounded bg-surface-hover p-2 text-sm">
                  {(f.statement as string) || (f.lesson as string) || JSON.stringify(f)}
                </li>
              ))}
              {(page.facts ?? []).length === 0 && (
                <li className="text-text-secondary text-sm">No facts.</li>
              )}
            </ul>

            {/* Ledger rows */}
            <h3 className="mb-1 text-xs font-semibold uppercase text-text-secondary">
              Ledger rows ({rows.length})
            </h3>
            <ul className="space-y-1">
              {rows.map((r) => (
                <li key={r.id} className="rounded border border-border/50 p-2 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-text-secondary">{r.id.slice(0, 8)}</span>
                    <span>
                      {r.attested ? 'attested' : 'inferred'}
                      {r.lifecycle ? ` · ${r.lifecycle}` : ''}
                    </span>
                  </div>
                  <div className="mt-0.5">
                    {(r.lesson as string) || (r.statement as string) || r.kind || '—'}
                  </div>
                </li>
              ))}
              {rows.length === 0 && (
                <li className="text-text-secondary text-sm">No ledger rows.</li>
              )}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}
