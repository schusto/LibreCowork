/**
 * Shared message-shape types extracted from agents/client.ts to break a
 * circular dependency: utils/index -> contextReduction -> agents/client -> utils.
 *
 * agents/client.ts re-exports these for backward compatibility; consumers that
 * only need the types (e.g. contextReduction.ts) import from here directly.
 */

export type FormattedMessageContentPart = {
  type?: string;
  text?: string;
  [key: string]: unknown;
};

export type FormattedMessageWithContent = {
  role?: string;
  content?: string | FormattedMessageContentPart[];
};
