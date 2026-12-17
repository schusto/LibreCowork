import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button, Spinner } from '@librechat/client';
import { AlertCircle } from 'lucide-react';
import ConfigRegion from './ConfigRegion';
import { useLocalize } from '~/hooks';
import { mmState } from './api';

/**
 * Left-panel MM review surface (MM-59 item 5): the sidebar entry opens this panel
 * instead of navigating to /memory-review, mirroring the SkillsAccordion
 * registration pattern (NavLink Component without onClick).
 *
 * The panel owns the module state probe that MemoryReviewPage used to own while
 * the config region lived in the routed page: while /api/mm-memory/state is in
 * flight it shows a loader, and when the endpoint errors (the module 404s when
 * MM is disabled server-side) it shows a "module disabled" state with Retry
 * instead of mounting the config region, so a disabled module reads as disabled
 * rather than as a broken panel. When ready it renders ConfigRegion (MM-40 /
 * UI-4), which is h-full overflow-y-auto already.
 */

type PanelPhase = 'loading' | 'disabled' | 'ready';

export default function MMSidePanel() {
  const localize = useLocalize();
  /** useNavigate stays: the mount-time effect below opens /memory-review in
   *  the main area when the panel opens (2026-12-14 behavior). */
  const navigate = useNavigate();

  const [phase, setPhase] = useState<PanelPhase>('loading');

  /** The state probe is the module availability signal: the endpoint 404s
   *  whenever the MM module is not enabled, which is exactly the disabled
   *  condition this panel must render rather than crash on. */
  const probe = useCallback(() => {
    setPhase('loading');
    mmState()
      .then(() => setPhase('ready'))
      .catch(() => setPhase('disabled'));
  }, []);

  useEffect(() => {
    probe();
  }, [probe]);

  /** 2026-12-14: clicking the memory sidebar entry should open BOTH the
   *  side panel (config) AND the /memory-review page in the main area, in one
   *  click. The side panel is independent of the route, so navigating here
   *  does not close it. The ref ensures we navigate only on the first mount
   *  (the panel opening), not on every re-render. */
  const hasNavigated = useRef(false);
  useEffect(() => {
    if (!hasNavigated.current) {
      hasNavigated.current = true;
      navigate('/memory-review', { replace: true });
    }
  }, [navigate]);

  if (phase === 'loading') {
    return (
      <div
        data-testid="mm-side-panel"
        role="status"
        className="bg-surface-canvas flex h-full w-full flex-col items-center justify-center gap-3"
      >
        <Spinner size={24} />
        <span className="sr-only">{localize('com_ui_loading')}</span>
      </div>
    );
  }

  if (phase === 'disabled') {
    return (
      <div
        data-testid="mm-side-panel"
        className="bg-surface-canvas flex h-full w-full items-center justify-center p-6"
      >
        <div className="flex max-w-md flex-col items-center gap-3 text-center">
          <AlertCircle className="text-text-secondary size-6" aria-hidden="true" />
          <h2 className="text-text-primary text-base font-medium">
            {localize('com_ui_mm_review_disabled_title')}
          </h2>
          <p className="text-text-secondary text-sm">
            {localize('com_ui_mm_review_disabled_body')}
          </p>
          <Button variant="outline" size="sm" className="" onClick={probe}>
            {localize('com_ui_mm_review_retry')}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div data-testid="mm-side-panel" className="flex h-full w-full flex-col overflow-hidden">
      <ConfigRegion />
    </div>
  );
}
