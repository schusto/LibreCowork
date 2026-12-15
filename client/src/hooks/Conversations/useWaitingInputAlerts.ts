import { useMemo, useRef, useEffect, useState, type MutableRefObject } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useLocation } from 'react-router-dom';
import {
  canNotify,
  claimReplyAnnouncement,
  releaseReplyAnnouncement,
  playChime,
  notificationPermission,
  subscribeToPermission,
} from './useReplyAlerts';
import { anotherTabLeaseRemainingMs, subscribeToFocusLease } from './focusLease';
import { suppressFocusAcknowledgement } from './notificationNavigation';
import { useReplyAlertPreferences } from './replyNotificationSettings';
import { useActiveJobs } from '~/data-provider';
import { findConvoInAllQueries } from '~/utils';
import { useLocalize } from '~/hooks';

type WaitingArrival = {
  conversationId: string;
  title: string;
  /** Episode identity for the cross-tab claim. A monotonically increasing per-tab episode
   *  counter: each new wait episode on a chat gets a fresh number, so a second wait is a
   *  new claim and alerts again, while repeated polls of one episode collapse to a single
   *  announcement. The reply stamp is folded in when known so two episodes that share a
   *  counter across tabs still differ when their replies differ. */
  claimStamp: string;
};

const arrivalFor = (
  queryClient: ReturnType<typeof useQueryClient>,
  conversationId: string,
  episode: number,
): WaitingArrival => {
  const convo = findConvoInAllQueries(queryClient, conversationId);
  const stamp = convo?.lastResponseAt;
  return {
    conversationId,
    title: convo?.title ?? '',
    claimStamp: `${episode}:${typeof stamp === 'string' && stamp !== '' ? stamp : 'pending'}`,
  };
};

/**
 * Hands out the episode number for a chat that just entered the waiting set.
 *
 * The waiting list carries conversation ids, so two waits on the same chat look identical
 * to the server. A per-tab counter makes each episode distinct: the first wait on a chat
 * claims `1:<stamp>`, and if the chat is answered and pauses again the second wait claims
 * `2:<stamp>`. Repeated polls of one episode reuse the number already recorded, so they
 * collapse to a single announcement; a fresh episode never collides with the old claim.
 */
const nextEpisode = (
  episodesRef: MutableRefObject<Map<string, number>>,
  conversationId: string,
): number => {
  const next = (episodesRef.current.get(conversationId) ?? 0) + 1;
  episodesRef.current.set(conversationId, next);
  return next;
};

/**
 * Announces chats that paused on the user (COW-84), on the finished-reply machinery.
 *
 * The waiting set arrives with the active-jobs poll (`waitingInputIds`, a subset of
 * `activeJobIds`), so this hook costs no request of its own: the sidebar's poll is the
 * source. A conversation newly ENTERING the set is the alert; leaving it (answered,
 * stale, aborted) is silent. The first resolved poll only baselines, so a chat that was
 * already waiting when the tab opened does not announce a backlog.
 *
 * Channels follow the finished-reply settings exactly: `soundEnabled` chimes,
 * `notificationsEnabled` (with granted permission) posts a desktop notification, both off
 * announces nothing and claims nothing. The focus guard, the cross-tab focus lease and the
 * per-tab notification permission are the same mechanisms `useReplyAlerts` uses, on their
 * own claim channels so a waiting alert never consumes a reply announcement or vice versa.
 *
 * Returns the waiting conversation ids for the tab-badge count, which merges them with the
 * unseen-reply count (deduped by conversation id) in `Root`.
 */
export default function useWaitingInputAlerts(): string[] {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { notificationsEnabled, soundEnabled } = useReplyAlertPreferences();
  const localize = useLocalize();
  const { pathname } = useLocation();
  /** Read from the click handler, which outlives the render that created it. */
  const locationRef = useRef(pathname);
  locationRef.current = pathname;

  const { data: activeJobsData } = useActiveJobs();
  const waitingIds = useMemo(
    () => activeJobsData?.waitingInputIds ?? [],
    [activeJobsData?.waitingInputIds],
  );

  /** The prompt the settings toggle opens settles long after its click, and nothing else would
   *  tell this hook that the tab may now notify. */
  const [permission, setPermission] = useState(notificationPermission);
  useEffect(() => subscribeToPermission(() => setPermission(notificationPermission())), []);

  /** The set the previous pass observed; null until the first poll has resolved. */
  const previousRef = useRef<Set<string> | null>(null);
  /** Wait-episode counter per conversation; see `nextEpisode`. */
  const episodesRef = useRef<Map<string, number>>(new Map());
  /** Arrivals held back only by another tab's focus lease, replayed when it lapses. */
  const heldRef = useRef<Map<string, WaitingArrival>>(new Map());
  const leaseTimerRef = useRef<number | null>(null);
  const [leaseRecheck, setLeaseRecheck] = useState(0);
  useEffect(() => {
    const unsubscribe = subscribeToFocusLease(() => {
      if (heldRef.current.size > 0) {
        setLeaseRecheck((count) => count + 1);
      }
    });
    return () => {
      unsubscribe();
      if (leaseTimerRef.current !== null) {
        window.clearTimeout(leaseTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    /* An unanswered jobs response reads as no information, not as "nothing waiting":
       baselining from it would retire every paused chat unannounced. */
    if (activeJobsData === undefined) {
      return;
    }
    const waiting = new Set(activeJobsData.waitingInputIds ?? []);
    const previous = previousRef.current;

    /* A notification prompt this tab has not answered yet may still grant. Holding the
       baseline back lets the entry re-arrive as new once the answer lands. */
    const awaitingPermission = notificationsEnabled && permission === 'default';
    if (!awaitingPermission) {
      previousRef.current = waiting;
    }
    if (previous === null || awaitingPermission) {
      return;
    }

    const entered = [...waiting].filter((conversationId) => !previous.has(conversationId));
    if (entered.length === 0 && heldRef.current.size === 0) {
      return;
    }
    if (document.hasFocus()) {
      return;
    }

    const arrivedNow = entered.map((conversationId) =>
      arrivalFor(queryClient, conversationId, nextEpisode(episodesRef, conversationId)),
    );
    /* "Away" means away from LibreChat, not away from this tab: a second tab holding focus
       is the user reading the app, and the sidebar marker already covers them there. */
    const leaseRemainingMs = anotherTabLeaseRemainingMs();
    if (leaseRemainingMs !== null && arrivedNow.length > 0) {
      for (const arrival of arrivedNow) {
        heldRef.current.set(arrival.conversationId, arrival);
      }
      if (leaseTimerRef.current !== null) {
        window.clearTimeout(leaseTimerRef.current);
      }
      leaseTimerRef.current = window.setTimeout(() => {
        leaseTimerRef.current = null;
        setLeaseRecheck((count) => count + 1);
      }, leaseRemainingMs + 1);
      return;
    }

    const arrivals = [...heldRef.current.values(), ...arrivedNow];
    heldRef.current.clear();
    if (arrivals.length === 0) {
      return;
    }

    /* Only a tab that will actually announce may claim, and only for the channel it will
       announce on; a focused tab never claims what it would not announce either. */
    const willNotify = notificationsEnabled && canNotify();
    if (!soundEnabled && !willNotify) {
      return;
    }

    if (soundEnabled) {
      playChime(
        arrivals.map(({ conversationId, claimStamp }) => ({
          conversationId,
          lastResponseAt: claimStamp,
        })),
        'waitingSound',
      );
    }
    if (!willNotify) {
      return;
    }

    const announced = arrivals.filter((arrival) =>
      claimReplyAnnouncement('waitingNotification', arrival.conversationId, arrival.claimStamp),
    );

    for (const arrival of announced) {
      try {
        const notification = new Notification(localize('com_ui_action_needed'), {
          body: arrival.title || localize('com_ui_untitled'),
          tag: arrival.conversationId,
        });
        const target = `/c/${arrival.conversationId}`;
        notification.onclick = () => {
          /* Same rule as the reply notification: only a click leaving for a different
             conversation flags the focus it causes. */
          if (locationRef.current !== target) {
            suppressFocusAcknowledgement();
          }
          navigate(target);
          window.focus();
          notification.close();
        };
      } catch {
        /* Constructor unsupported or rejected; hand the claim back rather than silence
           this wait in every tab for good. */
        releaseReplyAnnouncement('waitingNotification', arrival.conversationId, arrival.claimStamp);
      }
    }
  }, [
    activeJobsData,
    queryClient,
    notificationsEnabled,
    soundEnabled,
    permission,
    leaseRecheck,
    localize,
    navigate,
  ]);

  return waitingIds;
}
