import { X } from 'lucide-react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { MMPage } from './api';

/**
 * Right-region detail placeholder (MM-36 / UI-2).
 *
 * Proves the row-selection contract: when a table row is clicked the page
 * object arrives here and is displayed (slug + subject) with a Close button
 * that clears the selection. MM-37 swaps this component for the real detail
 * view without touching MemoryReviewPage's selection state: keep the
 * { page, onClose } props and replace the body.
 */
export default function DetailRegionPlaceholder({
  page,
  onClose,
}: {
  page: MMPage;
  onClose: () => void;
}) {
  const localize = useLocalize();
  return (
    <div
      data-testid="mm-detail-placeholder"
      className="flex h-full flex-col gap-2 rounded-lg border border-border/60 p-4"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-text-primary truncate text-sm font-medium">
            {(page.subject as string) || page.slug}
          </h3>
          <p className="text-text-secondary text-xs">{page.slug}</p>
        </div>
        <Button
          variant="ghost"
          size="icon"
          className="size-8 shrink-0"
          aria-label={localize('com_ui_mm_review_detail_close')}
          onClick={onClose}
        >
          <X className="size-4" aria-hidden="true" />
        </Button>
      </div>
      <p className="text-text-secondary text-xs">{localize('com_ui_mm_review_detail_body')}</p>
    </div>
  );
}
