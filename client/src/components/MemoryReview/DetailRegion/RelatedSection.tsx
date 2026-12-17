import { useLocalize } from '~/hooks';
import type { MMRelatedEdge } from '../api';
import { RELATED_TYPE_KEY } from './types';

/**
 * MM-88 (M10-B): the Related (see_also) section, extracted verbatim from
 * DetailRegion.tsx (MM-65 scope D). Pure presentation over the edges the
 * parent loads; rendered ONLY when edges exist.
 */
export default function RelatedSection({
  related,
  onNavigateToSlug,
}: {
  related: MMRelatedEdge[];
  onNavigateToSlug?: (slug: string) => void;
}) {
  const localize = useLocalize();
  return (
    <>
            {related.length > 0 && (
              <div className="border-border-medium border-t pt-2">
                <h4 className="text-text-secondary text-xs font-medium">
                  {localize('com_ui_mm_review_detail_related_title')}
                </h4>
                <ul className="text-text-primary mt-1 space-y-1.5">
                  {related.map((edge, idx) => (
                    <li
                      key={`${edge.type}:${edge.to}:${idx}`}
                      data-testid={`mm-related-${idx}`}
                      className="border-border-medium rounded-md border p-1.5 text-xs"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        {onNavigateToSlug ? (
                          <button
                            type="button"
                            className="text-text-primary font-mono underline"
                            aria-label={localize('com_ui_mm_review_detail_related_open_aria', {
                              slug: edge.to,
                            })}
                            onClick={() => onNavigateToSlug(edge.to)}
                          >
                            {edge.to}
                          </button>
                        ) : (
                          <span className="text-text-primary font-mono">{edge.to}</span>
                        )}
                        <span className="bg-surface-hover text-text-primary rounded-full px-1.5 py-0.5">
                          {localize(
                            (RELATED_TYPE_KEY[edge.type] ??
                              'com_ui_mm_review_detail_related_type_related') as Parameters<
                              typeof localize
                            >[0],
                          )}
                        </span>
                      </div>
                      {edge.why && (
                        <p
                          data-testid={`mm-related-why-${idx}`}
                          className="text-text-secondary mt-0.5 truncate"
                          title={edge.why}
                        >
                          {edge.why}
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
    </>
  );
}
