import { useContext, useMemo, useRef } from 'react';
import { useAtomValue, useStore } from 'jotai';
import { Constants } from 'librechat-data-provider';
import {
  activeGenerationCreatedAtByConvoId,
  pendingApprovalActionFamily,
} from '@librechat/chat/react';
import { useResumeSubmit as resumeWithHost } from '@librechat/chat/components';
import type { ApprovalResumeHost } from '@librechat/chat/react';
import {
  fetchStreamStatus,
  useSubmitAskAnswerMutation,
  useSubmitToolApprovalMutation,
} from '~/data-provider';
import { useChatSettings } from '~/Providers/ChatSettingsContext';
import { ChatContext } from '~/Providers/ChatContext';

export {
  ApprovalProvider as default,
  ResumeSubmitContext,
  useApprovalContext,
  useAskSubmitStatus,
} from '@librechat/chat/components';
export type { ResumeSubmitTransport, ToolApprovalDecisionDraft } from '@librechat/chat/components';

/**
 * The app's resume adapter: conversation fields, ephemeral agent settings, and the
 * mutations that send a tool decision or an ask answer. The package hook owns the lock
 * and the status. Built here, not in the provider, so the composer can resume outside
 * `ApprovalProvider`. Package components that submit on their own (the composer review
 * panel) read it from `ApprovalResumeHostProvider`, so the app wraps them with this host.
 */
export function useChatApprovalHost(): ApprovalResumeHost {
  const chatContext = useContext(ChatContext);
  const { getEphemeralAgent } = useChatSettings();
  const approvalMutation = useSubmitToolApprovalMutation();
  const askMutation = useSubmitAskAnswerMutation();
  const jotaiStore = useStore();
  const conversationId = chatContext?.conversation?.conversationId ?? Constants.NEW_CONVO;
  const activeGenerationCreatedAt = useAtomValue(
    activeGenerationCreatedAtByConvoId(conversationId),
  );
  const latest = useRef({
    chatContext,
    getEphemeralAgent,
    approvalMutation,
    askMutation,
    activeGenerationCreatedAt,
    jotaiStore,
  });
  latest.current = {
    chatContext,
    getEphemeralAgent,
    approvalMutation,
    askMutation,
    activeGenerationCreatedAt,
    jotaiStore,
  };

  return useMemo<ApprovalResumeHost>(
    () => ({
      readFields: () => {
        const current = latest.current;
        const conversation = current.chatContext?.conversation;
        const id = conversation?.conversationId;
        if (!id || id === Constants.NEW_CONVO) {
          return null;
        }
        return {
          conversationId: id,
          ...(current.activeGenerationCreatedAt != null && {
            generationCreatedAt: current.activeGenerationCreatedAt,
          }),
          endpoint: conversation.endpoint,
          endpointType: conversation.endpointType,
          agent_id: conversation.agent_id,
          model: conversation.model,
          spec: conversation.spec,
          // Ephemeral agents derive their instructions from promptPrefix. Re-send it so
          // the resumed run rebuilds the same graph and matches the server fingerprint.
          promptPrefix: conversation.promptPrefix,
          ephemeralAgent: current.getEphemeralAgent(id),
        };
      },
      submitToolApproval: (body, callbacks) => {
        latest.current.approvalMutation.mutate(body, callbacks);
      },
      submitAskAnswer: (body, callbacks) => {
        latest.current.askMutation.mutate(body, callbacks);
      },
      readMessages: () => {
        const chat = latest.current.chatContext;
        const messages = chat?.getMessages?.();
        if (chat == null || messages == null || chat.setMessages == null) {
          return null;
        }
        return { messages, setMessages: chat.setMessages };
      },
      /** COW-65 self-heal: a 409 "stale action" can mean this surface held an old
       *  actionId while the server moved on to a LIVE one (a concurrent re-pause, or
       *  a background conversation that paused before this one was mounted). Re-read
       *  the authoritative status; when a live action remains, repoint this
       *  conversation's approval atom at it so the composer review panel renders the
       *  fresh, approvable action instead of leaving a dead card. Returns the adopted
       *  action, or null when nothing live remains (truly expired/resolved). */
      resyncAfterStale: async (staleActionId) => {
        const id = latest.current.chatContext?.conversation?.conversationId;
        if (!id || id === Constants.NEW_CONVO) {
          return null;
        }
        try {
          const status = await fetchStreamStatus(id);
          const live = status.pendingAction ?? status.resumeState?.pendingAction ?? null;
          if (live != null && live.actionId !== staleActionId) {
            latest.current.jotaiStore.set(pendingApprovalActionFamily(id), live);
            return live;
          }
          /** Nothing live (or the same action): clear the atom so no stale card lingers. */
          if (live == null) {
            latest.current.jotaiStore.set(pendingApprovalActionFamily(id), null);
          }
          return null;
        } catch {
          /** A failed status read is not proof the action is gone; leave the atom as-is
           *  and let the caller fall back to the expired state. */
          return null;
        }
      },
    }),
    [],
  );
}

/** App resume hook. The package owns readiness, locks and status; this supplies the host. */
export function useResumeSubmit() {
  const host = useChatApprovalHost();
  return resumeWithHost(host);
}
