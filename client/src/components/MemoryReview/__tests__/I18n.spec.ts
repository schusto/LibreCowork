/**
 * MM-111 (defect 1): every DYNAMIC translation key MMReviewPanel builds must
 * resolve in en/translation.json. The panel constructs keys at runtime
 * (`com_ui_mm_review_lifecycle_${value}` etc.); i18next returns the key
 * itself when a key is missing, so a missing entry renders as raw key text
 * in the UI. This spec enumerates every prefix the panel builds and asserts
 * the constructed key exists in the EN translation file as a non-empty
 * string that is not the key itself.
 *
 * Mirrors the panel's source constants (MMReviewPanel.tsx):
 *   LIFECYCLE_VALUES = ['assumption', 'confirmed', 'tombstone', 'superseded']
 *   STATUS_VALUES    = ['active', 'confirmed', 'draft', 'archived']
 *   STALENESS_VALUES = ['fresh', 'stale'] (pills) + 'unknown' (stalenessOf output)
 *   DOMAIN_VALUES    = ['personal', 'reflection', 'world', 'unsegmented']
 *   GROUP_MODES      = ['none', 'graph'] (MM-133: subject removed, toggle UI)
 * MM-121: the filter dropdowns are gone; the '*_any' and '*_filter' keys were
 * removed with them.
 */
import en from '~/locales/en/translation.json';

const translations = en as Record<string, unknown>;

/** The panel's dynamic key families: base prefix + every suffix it builds. */
const DYNAMIC_FAMILIES: Array<{ prefix: string; suffixes: string[] }> = [
  // LifecycleChip values (lifecycle row + MM-120 domain values share the
  // lifecycle key family).
  {
    prefix: 'com_ui_mm_review_lifecycle_',
    suffixes: [
      'assumption',
      'confirmed',
      'tombstone',
      'superseded',
      'personal',
      'reflection',
      'world',
      'unsegmented',
    ],
  },
  // Staleness pills ('fresh'|'stale') + stalenessOf output ('unknown').
  { prefix: 'com_ui_mm_review_staleness_', suffixes: ['fresh', 'stale', 'unknown'] },
  // Status pills (the contract enum: active|tombstone).
  {
    prefix: 'com_ui_mm_review_status_',
    suffixes: ['active', 'tombstone'],
  },
  // (no dynamic group-mode keys remain after MM-133)
  // MM-133: the group-by drop-down became a toggle; the dynamic
  // 'com_ui_mm_review_group_mode_*' key family is gone with it.
];

describe('MMReviewPanel dynamic i18n keys (MM-111 defect 1)', () => {
  it.each(DYNAMIC_FAMILIES)('$prefix resolves for every dynamic suffix', ({ prefix, suffixes }) => {
    for (const suffix of suffixes) {
      const key = `${prefix}${suffix}`;
      const value = translations[key];
      expect(typeof value).toBe('string');
      // i18next returns the key itself when the entry is missing.
      expect(value).not.toBe(key);
      expect((value as string).length).toBeGreaterThan(0);
    }
  });

  it('detail recurrence key resolves (i18next plural family)', () => {
    // DetailRegion.tsx builds com_ui_mm_review_detail_recurrence with
    // { count, convs }; useLocalize's TranslationKeys type accepts the plural
    // base key and i18next picks _one/_other from count.
    for (const suffix of ['one', 'other']) {
      const key = `com_ui_mm_review_detail_recurrence_${suffix}`;
      const value = translations[key];
      expect(typeof value).toBe('string');
      expect(value).not.toBe(key);
      expect(value as string).toContain('{{count}}');
      expect(value as string).toContain('{{convs}}');
    }
  });
});
