import { useLocalize } from '~/hooks';

/**
 * MM-134 (step 6): the slot's default-text block, extracted verbatim
 * from ConfigRegion.tsx. Pure presentation; the default-provenance
 * resolution (source 'default' or oldest history seed row) stays in
 * the parent (defaultTextFor).
 *
 * Honesty rule (never fabricate a default): a null defaultText renders
 * the explicit "unavailable" note, never invented text (same
 * discipline as mm-quote-missing in DetailRegion).
 *
 * Testids preserved exactly: mm-config-default-{slot},
 * mm-config-default-unavailable-{slot}.
 */
export default function DefaultBlock({
  slot,
  defaultText,
}: {
  slot: string;
  /** The honest default text, or null when none is available. */
  defaultText: string | null;
}) {
  const localize = useLocalize();
  return (
    <div className="mt-2">
      <span className="text-text-secondary text-xs">
        {localize('com_ui_mm_review_config_default_label')}
      </span>
      {defaultText !== null ? (
        <pre
          data-testid={`mm-config-default-${slot}`}
          className="text-text-secondary border-border-medium mt-1 max-h-32 overflow-y-auto rounded border border-dashed p-2 font-mono text-xs whitespace-pre-wrap"
        >
          {defaultText}
        </pre>
      ) : (
        <p
          data-testid={`mm-config-default-unavailable-${slot}`}
          className="text-text-secondary mt-1 text-xs"
        >
          {localize('com_ui_mm_review_config_default_unavailable')}
        </p>
      )}
    </div>
  );
}
