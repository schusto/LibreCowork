import { useEffect, useState } from 'react';
import { Button, useToastContext } from '@librechat/client';
import { mmAssumptions, mmResolve, MMAssumption } from './api';

/**
 * Assumptions review queue: every lifecycle=assumption row awaiting
 * confirmation, with its source count and the two-source ready flag.
 * confirm / reject act directly; correct opens an inline wording editor.
 * Token-free: resolve makes no model call server-side.
 */
export default function AssumptionsQueue() {
  const { showToast } = useToastContext();
  const [items, setItems] = useState<MMAssumption[]>([]);
  const [loading, setLoading] = useState(true);
  const [correctingId, setCorrectingId] = useState<string | null>(null);
  const [newText, setNewText] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = () => {
    setLoading(true);
    mmAssumptions({ limit: 100 })
      .then((res) => setItems(res.assumptions ?? []))
      .catch(() => setItems([]))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    load();
  }, []);

  const keyOf = (a: MMAssumption) => a.id ?? a.slug ?? a.text ?? '';

  const act = (
    a: MMAssumption,
    decision: 'confirm' | 'reject' | 'correct',
    extra?: Record<string, string>,
  ) => {
    const id = a.id ?? a.slug;
    setBusyId(keyOf(a));
    mmResolve({ id, decision, ...extra })
      .then(() => {
        showToast({ message: `${decision} applied`, status: 'success' });
        setCorrectingId(null);
        setNewText('');
        load();
      })
      .catch((e) => showToast({ message: `${decision} failed: ${e?.message ?? e}`, status: 'error' }))
      .finally(() => setBusyId(null));
  };

  if (loading) {
    return <p className="p-3 text-sm text-text-secondary">Loading assumptions…</p>;
  }
  if (items.length === 0) {
    return <p className="p-3 text-sm text-text-secondary">No assumptions awaiting review.</p>;
  }

  return (
    <ul className="space-y-2 p-3">
      {items.map((a) => {
        const k = keyOf(a);
        const text = (a.text as string) || (a.statement as string) || k;
        return (
          <li key={k} className="rounded-md border border-border/50 p-2">
            <div className="text-sm">{text}</div>
            <div className="mt-1 flex items-center gap-2 text-xs text-text-secondary">
              <span>{a.sources ?? 1} source{(a.sources ?? 1) === 1 ? '' : 's'}</span>
              {a.ready_to_promote && (
                <span className="rounded bg-success/15 px-1.5 py-0.5 text-success">
                  two-source ready
                </span>
              )}
            </div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              <Button
                size="sm"
                variant="outline"
                disabled={busyId === k}
                onClick={() => act(a, 'confirm')}
              >
                Confirm
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busyId === k}
                onClick={() => act(a, 'reject')}
              >
                Reject
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busyId === k}
                onClick={() => setCorrectingId(correctingId === k ? null : k)}
              >
                Correct
              </Button>
            </div>
            {correctingId === k && (
              <div className="mt-2">
                <textarea
                  className="h-16 w-full rounded-md border border-border bg-background p-2 text-sm"
                  placeholder="Your own wording (attested)"
                  value={newText}
                  onChange={(e) => setNewText(e.target.value)}
                />
                <Button
                  size="sm"
                  className="mt-1"
                  disabled={busyId === k || !newText.trim()}
                  onClick={() => act(a, 'correct', { new_text: newText.trim() })}
                >
                  Apply correction
                </Button>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
