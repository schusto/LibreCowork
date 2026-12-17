import type { MMAliasRow, MMAssumption, MMRow } from '../api';

/**
 * MM-88 (M10-B): shared types + constants for the DetailRegion
 * decomposition. Pure move out of DetailRegion.tsx: no logic changed.
 */

type LoadPhase = 'loading' | 'ready' | 'error';

/** MM-65 (scope D): explicit map from see_also edge type to its i18n key,
 *  so the localize() call stays type-checked (template-literal keys are not
 *  assignable to TranslationKeys). An unknown edge type falls back to the
 *  generic 'related' label rather than rendering a raw key. */
const RELATED_TYPE_KEY: Record<string, string> = {
  related: 'com_ui_mm_review_detail_related_type_related',
  cooccur: 'com_ui_mm_review_detail_related_type_cooccur',
  supersedes: 'com_ui_mm_review_detail_related_type_supersedes',
  superseded_by: 'com_ui_mm_review_detail_related_type_superseded_by',
};

interface DetailData {
  rows: MMRow[];
  assumptions: MMAssumption[];
}

/** Per-card inline UI state (reject confirmation, correction text, refile). */
interface CardUi {
  confirmingReject?: boolean;
  /** MM-119: forget confirm state (two-step, the reject pattern: forget is
   *  destructive — the fact leaves the live store). */
  confirmingForget?: boolean;
  rejectReason?: string;
  correcting?: boolean;
  newText?: string;
  refileOpen?: boolean;
  refileSubject?: string;
  refileNote?: string;
  /** MM-52: suggestion dropdown visibility, independent of refileOpen so
   *  Escape can close the list without closing the panel. */
  refileListOpen?: boolean;
  /** MM-52: keyboard-highlighted suggestion index, -1 = none. */
  refileHighlight?: number;
}

/** MM-54: 'move' joins the resolve vocabulary for per-row decisions.
 *  MM-130: 'supersede' joins too (recorded as supersede, never correct). */
export type ResolveDecision =
  | 'confirm'
  | 'reject'
  | 'correct'
  | 'refile'
  | 'move'
  | 'forget'
  | 'resurrect'
  | 'supersede';

export type { LoadPhase, CardUi, DetailData };
export { RELATED_TYPE_KEY };
