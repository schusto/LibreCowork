import { useLocalize } from '~/hooks';
import type { MMRow } from '../api';

/**
 * MM-88 (M10-B): the source-quote block, extracted verbatim from
 * DetailRegion.tsx (the mm-source-quote / mm-quote-missing pair).
 * Pure presentation: the quote comes from the matching ledger row or the
 * explicit "not available" note renders. Never fabricated.
 */
export default function QuoteBlock({ row }: { row?: MMRow }) {
  const localize = useLocalize();
  const quote = row?.quote;
  return (
    <>
                    {quote ? (
                      <blockquote
                        data-testid="mm-source-quote"
                        className="border-border-medium mt-2 border-s-2 ps-2 text-xs italic"
                      >
                        {quote}
                      </blockquote>
                    ) : (
                      <p data-testid="mm-quote-missing" className="text-text-secondary mt-2 text-xs">
                        {localize('com_ui_mm_review_detail_quote_missing')}
                      </p>
                    )}
    </>
  );
}
