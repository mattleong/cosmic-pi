import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as Predicate from "effect/Predicate";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { clipText } from "pi-cosmic-core/display";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import { sanitizeDiagnosticContent } from "pi-cosmic-core/security";
import { type SessionWakeDelivery } from "pi-cosmic-core/host-wake";
import { MAX_NOTIFICATION_CHARS } from "../run/limits.ts";
import type {
  SubagentNextCandidate,
  SubagentReportArchive,
  SubagentReportTruncation,
  SubagentUsage,
  SubagentUserGuidance,
  SubagentWorkspaceOutcome,
} from "../run/model.ts";
import { indentQuestionLines, proposalGuidance, runResourceFacts } from "../tools/format.ts";
import { completionNoticeRuns, reportPartlySaved } from "../ui/notice-facts.ts";
import { displayName, noticeName, noticeText, type NoticeDetails } from "../ui/notice-details.ts";
import {
  formatRunBlocks,
  nextCandidateAction,
  userGuidanceAction,
  wholeSavedReport,
  withInlineReports,
  type InlineReport,
  type RunBlock,
} from "../tools/run-block.ts";

export interface SubagentCompletionNotification {
  readonly id: string;
  readonly name: string;
  readonly generation: number;
  readonly outcome: "completed" | "failed";
  readonly finalText?: string | undefined;
  /** `finalText` holds only the start of a longer report. */
  readonly finalTextTruncation?: SubagentReportTruncation | undefined;
  /** The report's file, saved at settlement; absent when it couldn't be written. */
  readonly reportArchive?: SubagentReportArchive | undefined;
  readonly error?: string | undefined;
  /** `error` and `warning` without the agent procedures they carry; absent when they match. */
  readonly userError?: string | undefined;
  /** The failure's file, saved at settlement when the error is longer than its preview. */
  readonly errorArchive?: SubagentReportArchive | undefined;
  readonly warning?: string | undefined;
  readonly userWarning?: string | undefined;
  readonly profile?: string | undefined;
  /** A failure's next frozen route candidate. */
  readonly nextCandidate?: SubagentNextCandidate | undefined;
  /** A worktree writer's workspace; its outcome is known once the writer's cleanup settled. */
  readonly workspaceId?: string | undefined;
  readonly workspaceOutcome?: SubagentWorkspaceOutcome | undefined;
  /** Times the report was handed on by an ancestor run that took it; see `CompletionGenerationRecord`. */
  readonly handOns?: number | undefined;
  /** What the user told the run directly during the assignment that ended in this outcome. */
  readonly userGuidance?: SubagentUserGuidance | undefined;
  /** The run's time from its start to this outcome, in milliseconds. */
  readonly duration?: number | undefined;
  /** The run's usage up to this outcome. */
  readonly usage?: SubagentUsage | undefined;
}

export type SubagentNotification =
  | {
      readonly type: "completed";
      readonly runs: ReadonlyArray<SubagentCompletionNotification>;
    }
  | {
      readonly type: "question";
      readonly id: string;
      readonly name: string;
      readonly requestId: string;
      readonly questionId?: string | undefined;
      readonly message: string;
      readonly generation: number;
    };

export interface SubagentNotificationDelivery {
  readonly deliveredCompletionKeys?: ReadonlyArray<string> | undefined;
  readonly actionAccepted?: boolean | undefined;
  /** The ancestor run that took a question notice; absent when the root session took it. */
  readonly recipientRunId?: string | undefined;
}

export type SubagentNotifier = (
  notification: SubagentNotification,
) => SubagentNotificationDelivery | undefined;

const sanitizeNotificationContent = (
  value: string,
  maximumLength = Number.POSITIVE_INFINITY,
): string => Str.trim(sanitizeDiagnosticContent(value, { maximumLength }));

const clip = (value: string, maximumLength = MAX_NOTIFICATION_CHARS): string =>
  clipText(sanitizeNotificationContent(value, maximumLength + 2), maximumLength);

const workspaceAction = (run: SubagentCompletionNotification): string | undefined => {
  const { workspaceId, workspaceOutcome } = run;
  if (workspaceId === undefined) return undefined;
  return run.outcome === "failed"
    ? `Workspace: ${workspaceId} is kept.`
    : `Workspace: ${proposalGuidance(workspaceId, workspaceOutcome)}`;
};

/** A finished run's block, the same bounded block an await shows. */
export const completionBlock = (run: SubagentCompletionNotification): RunBlock => {
  const warning = Str.trim(run.warning ?? "");
  const error = Str.trim(run.error ?? "");
  return {
    id: run.id,
    name: run.name,
    facts: [
      ...runResourceFacts(run.outcome, run.duration, run.usage),
      run.profile,
      run.generation > 1
        ? `${run.outcome === "failed" ? "outcome" : "report"} ${run.generation}`
        : undefined,
    ],
    outcome:
      run.outcome === "failed"
        ? {
            kind: "failure",
            text: error || "Run failed without an error report.",
            archive: run.errorArchive,
          }
        : {
            kind: "report",
            text: run.finalText,
            archive: run.reportArchive,
            truncation: run.finalTextTruncation,
          },
    actions: {
      candidate: nextCandidateAction(run.nextCandidate),
      workspace: workspaceAction(run),
      warning: warning && warning !== error ? warning : undefined,
      user: userGuidanceAction(run.userGuidance),
    },
  };
};

/** A completed run's whole retained report, which a notice repeats when it fits. */
export const inlineCompletionReport = (
  run: SubagentCompletionNotification,
): InlineReport | undefined => (run.outcome === "completed" ? wholeSavedReport(run) : undefined);

/**
 * One notice for the whole batch: every run's block fits, so nothing is chunked or cut, and the
 * whole reports that fit what remains follow.
 */
const completionContent = (runs: ReadonlyArray<SubagentCompletionNotification>): string => {
  const failed = Arr.filter(runs, (run) => run.outcome === "failed").length;
  const completed = runs.length - failed;
  const [single] = runs;
  const heading =
    runs.length === 1 && single !== undefined
      ? `Background subagent ${single.outcome}.`
      : `${runs.length} background subagents finished · ${Arr.join(
          Arr.filter(
            [
              completed > 0 ? `${completed} completed` : undefined,
              failed > 0 ? `${failed} failed` : undefined,
            ],
            Predicate.isNotUndefined,
          ),
          " · ",
        )}.`;
  return clip(
    withInlineReports(
      formatRunBlocks([heading], Arr.map(runs, completionBlock)),
      Arr.map(runs, inlineCompletionReport),
      MAX_NOTIFICATION_CHARS,
    ),
  );
};

const ASK_USER_TOOL_NAME = "ask_user";

/** Whether this session can put a subagent's question to the user as a questionnaire. */
export const canAskUser = (pi: Pick<ExtensionAPI, "getActiveTools">): boolean =>
  invokeHostCallback(() => pi.getActiveTools().includes(ASK_USER_TOOL_NAME), false);

/**
 * What the parent does with a question only the user can decide: the questionnaire names the
 * subagent by its ID, so it shows whose question it is, and opens in the subagent's own pane when
 * the user has that open. The parent passes the answer on.
 */
export const userDecisionStep = (askUser: boolean, askerId?: string): string =>
  askUser
    ? `If only the user can decide it, don't decide for them: ask them with ${ASK_USER_TOOL_NAME}, ${
        askerId === undefined
          ? "setting askedBy to the subagent's ID"
          : `setting askedBy to ${JSON.stringify(askerId)}`
      }, then send their answer on with agent_send.`
    : "If only the user can decide it, don't decide for them: ask the user, then send their answer on with agent_send.";

const questionContent = (
  notification: Extract<SubagentNotification, { readonly type: "question" }>,
  askUser: boolean,
): string => {
  const reply = `agent_send({ to: "${notification.id}", message: "..." })`;
  return `Subagent ${notification.name} (${notification.id}) is waiting for a parent reply.\n\nQuestion:\n${indentQuestionLines(notification.message, "  ")}\n\nIf it isn't answered yet, reply with ${reply}, then call agent_await again. ${userDecisionStep(askUser, notification.id)}`;
};

/** A completion notice's display receipt: counts for its heading, and each run's words. */
export const completionNoticeDetails = (
  runs: ReadonlyArray<SubagentCompletionNotification>,
): NoticeDetails => ({
  version: 1,
  kind: "completed",
  ids: Arr.map(runs, (run) => run.id),
  total: runs.length,
  failed: Arr.filter(runs, (run) => run.outcome === "failed").length,
  warnings: Arr.filter(
    runs,
    (run) => Boolean(Str.trim(run.warning ?? "")) || reportPartlySaved(run),
  ).length,
  ...(runs.length === 1 && runs[0] !== undefined && { name: displayName(runs[0].name) }),
  runs: completionNoticeRuns(runs),
});

/** A question notice's display receipt: who asks, and a bounded copy of the question. */
export const questionNoticeDetails = (
  notification: Extract<SubagentNotification, { readonly type: "question" }>,
): NoticeDetails => {
  const question = noticeText(sanitizeNotificationContent(notification.message));
  return {
    version: 1,
    kind: "question",
    id: notification.id,
    ...(notification.questionId && { questionId: notification.questionId }),
    name: noticeName(notification.name),
    ...(question && { question: question.text }),
    ...(question?.cut && { questionCut: true }),
  };
};

export const COMPLETION_MESSAGE_TYPE = "pi-subagents-completed";
export const QUESTION_MESSAGE_TYPE = "pi-subagents-question";

const sendNotice = (
  pi: ExtensionAPI,
  message: Omit<Parameters<ExtensionAPI["sendMessage"]>[0], "display">,
  triggerTurn: boolean,
): boolean =>
  invokeHostCallback(() => {
    pi.sendMessage({ ...message, display: true }, { deliverAs: "steer", triggerTurn });
    return true;
  }, false);

/** Decides whether a notice starts a parent turn, and learns when one was appended without one. */
export interface NoticeDelivery {
  /** Runs `send` once; it starts a turn only when told to. Reports how Pi took the notice. */
  readonly deliver: (send: (startTurn: boolean) => boolean) => SessionWakeDelivery;
}

const STARTS_TURN: NoticeDelivery = {
  deliver: (send) => (send(true) ? "woken" : "refused"),
};

interface HostNotifierOptions {
  /** The parent wake policy; without one every notice starts or steers a turn. */
  readonly delivery?: NoticeDelivery;
}

export function hostNotifier(
  pi: ExtensionAPI,
  options: HostNotifierOptions = {},
): SubagentNotifier {
  const delivery = options.delivery ?? STARTS_TURN;
  return (notification) => {
    if (notification.type === "completed") {
      const { runs } = notification;
      let accepted = false;
      delivery.deliver((startTurn) => {
        accepted = sendNotice(
          pi,
          {
            customType: COMPLETION_MESSAGE_TYPE,
            content: completionContent(runs),
            details: completionNoticeDetails(runs),
          },
          startTurn,
        );
        return accepted;
      });
      return {
        deliveredCompletionKeys: accepted
          ? Arr.map(runs, (run) => `${run.id}:${run.generation}`)
          : [],
      };
    }
    return {
      actionAccepted:
        delivery.deliver((startTurn) =>
          sendNotice(
            pi,
            {
              customType: QUESTION_MESSAGE_TYPE,
              details: questionNoticeDetails(notification),
              content: clip(questionContent(notification, canAskUser(pi))),
            },
            startTurn,
          ),
        ) !== "refused",
    };
  };
}
