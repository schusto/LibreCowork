import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { MMAssumption, MMRow } from '../api';
import type { CardUi } from './types';
import QuoteBlock from './QuoteBlock';
import { refileSearchFor, refileSuggestionsFor } from './refileSuggestions';

/**
 * MM-88 (M10-B): one assumption detail card, extracted verbatim from
 * DetailRegion.tsx (the mm-assumption-card-* unit: statement, chips,
 * provenance, bi-temporal fields, quote, recurrence, and the
 * confirm/reject/correct/refile/forget action row with its inline boxes).
 * The quote block moved to QuoteBlock.tsx; the suggestion ranking to
 * refileSuggestions.ts. The card owns NO state: the per-card inline UI
 * state (CardUi) stays in the parent ui map, keyed by the card key.
 */
export default function AssumptionCard({
  a,
  cardKey,
  row,
  cardUi,
  busy,
  distinctSubjects,
  currentSubject,
  patchUi,
  act,
}: {
  a: MMAssumption;
  cardKey: string;
  row: MMRow | undefined;
  cardUi: CardUi;
  busy: boolean;
  distinctSubjects: string[];
  currentSubject: string;
  patchUi: (key: string, patch: CardUi) => void;
  act: (
    a: MMAssumption,
    decision: 'confirm' | 'reject' | 'correct' | 'refile' | 'forget',
    extra?: Record<string, string>,
  ) => void;
}) {
  const localize = useLocalize();
  const key = cardKey;
  const quote = row?.quote;
  const statement = (a.text as string) || (a.statement as string) || key;
  const refileSearch = (typed: string) => refileSearchFor(typed, distinctSubjects, currentSubject);
  const refileSuggestions = (seed: { text?: string; statement?: string; subject?: string }) =>
    refileSuggestionsFor(seed, distinctSubjects, currentSubject);
  return (
                    <li
                      key={key}
                      data-testid={`mm-assumption-card-${key}`}
                      className="border-border-medium rounded-md border p-2"
                    >
                      <p className="text-text-primary text-sm">{statement}</p>

                      {/* kind + lifecycle chip */}
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
                        <span className="text-text-secondary">
                          {localize('com_ui_mm_review_detail_kind')}
                        </span>
                        <span className="bg-surface-hover text-text-primary rounded-full px-1.5 py-0.5">
                          {localize('com_ui_mm_review_detail_kind_assumption')}
                        </span>
                        <span className="text-text-secondary">
                          {localize('com_ui_mm_review_detail_lifecycle_label')}
                        </span>
                        <span
                          data-testid={`mm-lifecycle-chip-${a.lifecycle ?? 'unknown'}`}
                          className="bg-surface-hover text-text-primary rounded-full px-1.5 py-0.5"
                        >
                          {a.lifecycle ?? '—'}
                        </span>
                      </div>

                      {/* subject / scope / date */}
                      {(a.subject || a.scope || a.date) && (
                        <div className="text-text-secondary mt-1 flex flex-wrap gap-x-2 text-xs">
                          {a.subject && <span>{a.subject}</span>}
                          {a.scope && <span>{a.scope}</span>}
                          {a.date && <span>{a.date}</span>}
                        </div>
                      )}

                      {/* provenance: two-source ready vs single-source */}
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
                        {a.ready_to_promote ? (
                          <span className="bg-status-success-subtle text-status-success rounded px-1.5 py-0.5">
                            {localize('com_ui_mm_review_detail_two_source_ready')}
                          </span>
                        ) : (
                          <span className="text-text-secondary">
                            {localize('com_ui_mm_review_detail_single_source')}
                          </span>
                        )}
                        {a.seen_in && a.seen_in.length > 0 && (
                          <span className="text-text-secondary">
                            {localize('com_ui_mm_review_detail_seen_in', {
                              count: a.seen_in.length,
                            })}
                          </span>
                        )}
                      </div>

                      {/* bi-temporal fields when the matching ledger row has them */}
                      {(row?.valid_from || row?.invalid_at) && (
                        <div className="text-text-secondary mt-1 flex flex-wrap gap-x-2 text-xs">
                          {row?.valid_from && (
                            <span>
                              {localize('com_ui_mm_review_detail_valid_from', {
                                date: row.valid_from,
                              })}
                            </span>
                          )}
                          {row?.invalid_at && (
                            <span>
                              {localize('com_ui_mm_review_detail_invalid_at', {
                                date: row.invalid_at,
                              })}
                            </span>
                          )}
                        </div>
                      )}

              {/* source quote: verbatim from the ledger row, or an explicit
                  "not available" note. Never fabricated. */}
            <QuoteBlock row={row} />

                      {/* MM-50: recurrence indicator. Only what the payload
                          actually carries: ids[] length for the statement group,
                          seen_in conv ids for the conversations. Never invented. */}
                      {((a.ids && a.ids.length > 1) || (a.seen_in && a.seen_in.length > 1)) && (
                        <p
                          data-testid={`mm-recurrence-${key}`}
                          className="text-text-secondary mt-1 text-xs"
                        >
                          {localize('com_ui_mm_review_detail_recurrence', {
                            count: a.ids?.length ?? a.seen_in?.length ?? 0,
                            convs: (a.seen_in ?? []).join(', '),
                          })}
                        </p>
                      )}

                      {/* actions */}
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        <Button
                          size="sm"
                          variant="outline"
                          className=""
                          disabled={busy}
                          data-testid={`mm-confirm-${key}`}
                          onClick={() => act(a, 'confirm', quote ? { quote } : undefined)}
                        >
                          {localize('com_ui_mm_review_assumption_confirm')}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          className=""
                          disabled={busy}
                          data-testid={`mm-reject-${key}`}
                          onClick={() => patchUi(key, { confirmingReject: !cardUi.confirmingReject })}
                        >
                          {localize('com_ui_mm_review_assumption_reject')}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          className=""
                          disabled={busy}
                          data-testid={`mm-correct-${key}`}
                          // MM-52: open the editor pre-filled with the current
                          // statement; the stored attested wording outranks the
                          // algorithmic phrasing, so the user edits the fact.
                          onClick={() =>
                            patchUi(key, {
                              correcting: !cardUi.correcting,
                              newText: cardUi.correcting ? cardUi.newText : statement,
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
                          data-testid={`mm-refile-${key}`}
                          // MM-52: opening the panel also opens the ranked
                          // suggestion list (suggestions on open, no typing).
                          onClick={() =>
                            patchUi(key, {
                              refileOpen: !cardUi.refileOpen,
                              refileListOpen: !cardUi.refileOpen,
                              refileHighlight: !cardUi.refileOpen ? 0 : -1,
                            })
                          }
                        >
                          {localize('com_ui_mm_review_detail_refile')}
                        </Button>
                        {/* MM-119: Forget — a true-but-unwanted fact leaves the
                            live store. Two-step (destructive), like reject. */}
                        <Button
                          size="sm"
                          variant="outline"
                          className=""
                          disabled={busy}
                          data-testid={`mm-forget-${key}`}
                          onClick={() => patchUi(key, { confirmingForget: !cardUi.confirmingForget })}
                        >
                          {localize('com_ui_mm_review_assumption_forget')}
                        </Button>
                      </div>

                      {/* forget: confirmation step first (the fact leaves the
                          live store; a similar future finding may be suggested
                          again — that is the point). */}
                      {cardUi.confirmingForget && (
                        <div
                          data-testid={`mm-forget-confirm-${key}`}
                          className="border-border-medium bg-surface-secondary mt-2 rounded-md border p-2"
                        >
                          <p className="text-text-primary text-xs">
                            {localize('com_ui_mm_review_detail_forget_confirm')}
                          </p>
                          <div className="mt-1 flex gap-1.5">
                            <Button
                              size="sm"
                              variant="destructive"
                              disabled={busy}
                              data-testid={`mm-forget-final-${key}`}
                              onClick={() => act(a, 'forget')}
                            >
                              {localize('com_ui_mm_review_detail_forget_yes')}
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={busy}
                              data-testid={`mm-forget-cancel-${key}`}
                              onClick={() => patchUi(key, { confirmingForget: false })}
                            >
                              {localize('com_ui_mm_review_detail_forget_no')}
                            </Button>
                          </div>
                        </div>
                      )}

                      {/* reject: confirmation step first (tombstone consequence) */}
                      {cardUi.confirmingReject && (
                        <div
                          data-testid={`mm-reject-confirm-${key}`}
                          className="border-border-medium bg-surface-secondary mt-2 rounded-md border p-2"
                        >
                          <p className="text-text-primary text-xs">
                            {localize('com_ui_mm_review_detail_reject_confirm')}
                          </p>
                          <textarea
                            className="border-border-medium bg-surface-primary mt-1 h-12 w-full rounded-md border p-1.5 text-xs"
                            placeholder={localize('com_ui_mm_review_detail_reject_reason_placeholder')}
                            value={cardUi.rejectReason ?? ''}
                            onChange={(e) => patchUi(key, { rejectReason: e.target.value })}
                          />
                          <div className="mt-1 flex gap-1.5">
                            <Button
                              size="sm"
                              variant="destructive"
                              disabled={busy}
                              data-testid={`mm-reject-final-${key}`}
                              onClick={() =>
                                act(
                                  a,
                                  'reject',
                                  cardUi.rejectReason?.trim()
                                    ? { reason: cardUi.rejectReason.trim() }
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
                              data-testid={`mm-reject-cancel-${key}`}
                              onClick={() => patchUi(key, { confirmingReject: false })}
                            >
                              {localize('com_ui_mm_review_detail_reject_no')}
                            </Button>
                          </div>
                        </div>
                      )}

                      {/* correct: inline attested-wording editor */}
                      {cardUi.correcting && (
                        <div
                          data-testid={`mm-correct-editor-${key}`}
                          className="border-border-medium bg-surface-secondary mt-2 rounded-md border p-2"
                        >
                          <label className="text-text-primary block text-xs font-medium">
                            {localize('com_ui_mm_review_detail_correct_label')}
                          </label>
                          <p className="text-text-secondary mt-0.5 text-xs">
                            {localize('com_ui_mm_review_detail_correct_helper')}
                          </p>
                          {/* MM-52: honest consequence of the pre-fill: the field starts from the stored statement, so applying without edits re-attests the current wording unchanged. */}
                          <p
                            data-testid={`mm-correct-prefill-note-${key}`}
                            className="text-text-secondary mt-0.5 text-xs italic"
                          >
                            {localize('com_ui_mm_review_detail_correct_prefill_note')}
                          </p>
                          <textarea
                            className="border-border-medium bg-surface-primary mt-1 h-16 w-full rounded-md border p-1.5 text-xs"
                            placeholder={localize('com_ui_mm_review_assumption_correct_placeholder')}
                            value={cardUi.newText ?? ''}
                            onChange={(e) => patchUi(key, { newText: e.target.value })}
                          />
                          <Button
                            size="sm"
                            className="mt-1"
                            disabled={busy || !(cardUi.newText ?? '').trim()}
                            data-testid={`mm-correct-apply-${key}`}
                            onClick={() =>
                              act(a, 'correct', {
                                new_text: (cardUi.newText ?? '').trim(),
                                ...(quote ? { quote } : {}),
                              })
                            }
                          >
                            {localize('com_ui_mm_review_assumption_apply_correction')}
                          </Button>
                        </div>
                      )}

                      {/* refile: MM-42 (BE-4) — live; submit needs a target subject */}
                      {cardUi.refileOpen && (
                        <div
                          data-testid={`mm-refile-panel-${key}`}
                          className="border-border-medium bg-surface-secondary mt-2 rounded-md border p-2"
                        >
                          <label className="text-text-primary block text-xs font-medium">
                            {localize('com_ui_mm_review_detail_refile_subject_label')}
                          </label>
                          <p className="text-text-secondary mt-0.5 text-xs">
                            {localize('com_ui_mm_review_detail_refile_helper')}
                          </p>
                          {/* MM-50: honest semantics note (generic wording): the
                              server relabels entity.subject on the SAME page; the
                              slug does not change and no page is moved. */}
                          <p
                            data-testid={`mm-refile-relabel-note-${key}`}
                            className="text-text-secondary mt-0.5 text-xs italic"
                          >
                            {localize('com_ui_mm_review_detail_refile_relabel_note')}
                          </p>
                          {/* MM-52 (UI-7): custom suggestion dropdown, replacing
                              the MM-50 datalist. Reason for the replacement: a
                              datalist cannot open programmatically, cannot rank,
                              and cannot annotate; the 2026-12-11 finding requires
                              ranked suggestions visible the moment the panel
                              opens, before any typing. The input value is still
                              what submits (free-text new subject stays the
                              backup path); clicking a suggestion sets the same
                              refileSubject state the datalist selection used. */}
                          <div className="relative mt-1">
                            <input
                              className="bg-surface-primary text-text-primary border-border-medium h-7 w-full rounded-md border px-1.5 text-xs"
                              placeholder={localize(
                                'com_ui_mm_review_detail_refile_subject_placeholder',
                              )}
                              aria-label={localize('com_ui_mm_review_detail_refile_subject_label')}
                              role="combobox"
                              aria-expanded={cardUi.refileListOpen ?? false}
                              aria-controls={'mm-refile-suggestions-' + key}
                              aria-activedescendant={
                                cardUi.refileListOpen && (cardUi.refileHighlight ?? -1) >= 0
                                  ? 'mm-refile-suggestion-' + key + '-' + cardUi.refileHighlight
                                  : undefined
                              }
                              value={cardUi.refileSubject ?? ''}
                              onChange={(e) => patchUi(key, { refileSubject: e.target.value })}
                              onFocus={() => patchUi(key, { refileListOpen: true })}
                              onKeyDown={(e) => {
                                // MM-119 IMPROVE: when text is typed, the rendered
                                // list is the SEARCH result; arrow/enter must walk
                                // THAT list, not the automatic suggestions.
                                const typed = (cardUi.refileSubject ?? '').trim();
                                const list = typed
                                  ? refileSearch(cardUi.refileSubject ?? '')
                                  : refileSuggestions(a);
                                if (e.key === 'Escape') {
                                  if (cardUi.refileListOpen) {
                                    e.stopPropagation();
                                    patchUi(key, { refileListOpen: false, refileHighlight: -1 });
                                  }
                                  return;
                                }
                                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                                  e.preventDefault();
                                  if (!list.length) return;
                                  const cur = cardUi.refileHighlight ?? -1;
                                  const next =
                                    e.key === 'ArrowDown'
                                      ? (cur + 1) % list.length
                                      : (cur - 1 + list.length) % list.length;
                                  patchUi(key, { refileListOpen: true, refileHighlight: next });
                                  return;
                                }
                                if (e.key === 'Enter') {
                                  const idx = cardUi.refileHighlight ?? -1;
                                  if (cardUi.refileListOpen && idx >= 0 && list[idx]) {
                                    e.preventDefault();
                                    patchUi(key, {
                                      refileSubject: list[idx].subject,
                                      refileListOpen: false,
                                      refileHighlight: -1,
                                    });
                                  }
                                }
                              }}
                            />
                            {cardUi.refileListOpen && (
                              <ul
                                id={'mm-refile-suggestions-' + key}
                                role="listbox"
                                data-testid={'mm-refile-suggestions-' + key}
                                className="border-border-medium bg-surface-primary absolute z-10 mt-0.5 max-h-48 w-full overflow-y-auto rounded-md border shadow-md"
                              >
                                {(cardUi.refileSubject ?? '').trim()
                                  ? refileSearch(cardUi.refileSubject ?? '').map((sug, idx) => (
                                      <li
                                        key={sug.subject + (sug.createNew ? '-new' : '')}
                                        id={'mm-refile-suggestion-' + key + '-' + idx}
                                        role="option"
                                        aria-selected={idx === (cardUi.refileHighlight ?? -1)}
                                        data-testid={'mm-refile-suggestion-' + key + '-' + idx}
                                        className={cn(
                                          'flex cursor-pointer items-center justify-between gap-2 px-1.5 py-1 text-xs',
                                          idx === (cardUi.refileHighlight ?? -1)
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
                                        {/* MM-119 IMPROVE: the first item is the bold
                                            "Create new page" entry. */}
                                        <span
                                          className={cn(
                                            'truncate',
                                            sug.createNew
                                              ? 'text-text-primary font-bold'
                                              : 'text-text-primary',
                                          )}
                                        >
                                          {sug.createNew
                                            ? localize('com_ui_mm_review_detail_refile_create_new', {
                                                subject: sug.subject,
                                              })
                                            : sug.subject}
                                        </span>
                                        {sug.current && (
                                          <span className="text-text-secondary text-3xs shrink-0 uppercase">
                                            {localize('com_ui_mm_review_detail_refile_suggestion_current')}
                                          </span>
                                        )}
                                      </li>
                                    ))
                                  : refileSuggestions(a).map((sug, idx) => (
                                      <li
                                        key={sug.subject}
                                        id={'mm-refile-suggestion-' + key + '-' + idx}
                                        role="option"
                                        aria-selected={idx === (cardUi.refileHighlight ?? -1)}
                                        data-testid={'mm-refile-suggestion-' + key + '-' + idx}
                                        className={cn(
                                          'flex cursor-pointer items-center justify-between gap-2 px-1.5 py-1 text-xs',
                                          idx === (cardUi.refileHighlight ?? -1)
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
                                        <span className="text-text-primary truncate">{sug.subject}</span>
                                        {sug.current && (
                                          <span className="text-text-secondary text-3xs shrink-0 uppercase">
                                            {localize('com_ui_mm_review_detail_refile_suggestion_current')}
                                          </span>
                                        )}
                                      </li>
                                    ))}
                                {(cardUi.refileSubject ?? '').trim() === '' &&
                                  refileSuggestions(a).length === 0 && (
                                  <li className="text-text-secondary px-1.5 py-1 text-xs">
                                    {localize('com_ui_mm_review_detail_refile_suggestion_empty')}
                                  </li>
                                )}
                              </ul>
                            )}
                          </div>
                          <input
                            className="bg-surface-primary text-text-primary border-border-medium mt-1 h-7 w-full rounded-md border px-1.5 text-xs"
                            placeholder={localize('com_ui_mm_review_detail_refile_note_placeholder')}
                            value={cardUi.refileNote ?? ''}
                            onChange={(e) => patchUi(key, { refileNote: e.target.value })}
                          />
                          <Button
                            size="sm"
                            className="mt-1"
                            disabled={busy || !(cardUi.refileSubject ?? '').trim()}
                            data-testid={`mm-refile-submit-${key}`}
                            onClick={() =>
                              act(a, 'refile', {
                                title: (cardUi.refileSubject ?? '').trim(),
                                ...(cardUi.refileNote?.trim()
                                  ? { reason: cardUi.refileNote.trim() }
                                  : {}),
                              })
                            }
                          >
                            {localize('com_ui_mm_review_detail_refile')}
                          </Button>
                        </div>
                      )}
                    </li>
  );
}
