import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { MMRow } from '../api';
import type { CardUi, ResolveDecision } from './types';
import { refileSearchFor, refileSuggestionsFor } from './refileSuggestions';

/**
 * MM-88 (M10-B): the ledger-rows section, extracted verbatim from
 * DetailRegion.tsx (the mm-row-* units: per-row actions on every
 * non-tombstone row, the tombstone review actions, the superseded
 * toggle). The section owns NO state: the per-row inline UI state
 * (CardUi) stays in the parent ui map, keyed by row:<id>.
 */
export default function LedgerRowsSection({
  visibleRows,
  supersededCount,
  showSuperseded,
  onToggleSuperseded,
  ui,
  busyKey,
  distinctSubjects,
  currentSubject,
  patchUi,
  actRow,
}: {
  visibleRows: MMRow[];
  supersededCount: number;
  showSuperseded: boolean;
  onToggleSuperseded: () => void;
  ui: Record<string, CardUi>;
  busyKey: string | null;
  distinctSubjects: string[];
  currentSubject: string;
  patchUi: (key: string, patch: CardUi) => void;
  actRow: (r: MMRow, decision: ResolveDecision, extra?: Record<string, string>) => void;
}) {
  const localize = useLocalize();
  const refileSearch = (typed: string) => refileSearchFor(typed, distinctSubjects, currentSubject);
  const refileSuggestions = (seed: { text?: string; statement?: string; subject?: string }) =>
    refileSuggestionsFor(seed, distinctSubjects, currentSubject);
  const rowKey = (r: MMRow) => 'row:' + r.id;
  return (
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
                        ? refileSearch(rowUi.refileSubject ?? '')
                        : refileSuggestions(moveSeed);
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
                    onClick={onToggleSuperseded}
                  >
                    {localize('com_ui_mm_review_detail_show_superseded', {
                      count: supersededCount,
                    })}
                  </button>
                )}
              </div>
  );
}
