import * as Fn from "effect/Function";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Str from "effect/String";
import { sanitizeDiagnosticContent, sanitizeDiagnosticError } from "pi-cosmic-core/security";
import type { BackendEvent, BackendHandle } from "../backend/model.ts";
import { type SubagentError, SubagentProcessError, SubagentProtocolError } from "./errors.ts";
import {
  isInactiveRunRecord,
  recordLatestAssistantText,
  type RunRecord,
  type StoredRunView,
} from "./internal.ts";
import { type SubagentRunView, withUserGuidance } from "./model.ts";
import type { RunNotificationDelivery } from "./notification-delivery.ts";
import type { RunProxyExecution } from "./proxy-execution.ts";
import type { RunSettlement } from "./settlement.ts";
import {
  appendAssistantSessionEvent,
  appendNoticeSessionEvent,
  finishToolSessionEvent,
  startToolSessionEvent,
} from "./session-events.ts";
import {
  captureOutputText,
  clipWithMarker,
  MAX_ERROR_CHARS,
  sanitizeDiagnosticText,
} from "./state.ts";
import { childWarningReport, recordRunWarning } from "./warnings.ts";
import type { ChildWarningLogContract } from "../boundary/child-warning-log.ts";
import { MAX_CONTACT_TEXT_CHARS, MAX_PARENT_MESSAGE_CHARS } from "./limits.ts";
import { samePiModel } from "./model-catalog.ts";
import { formatCount } from "pi-cosmic-core/display";

const ACTIVITY_PUBLISH_INTERVAL_MILLIS = 1_000;

/** A child's contact message is kept to the retained bound, saying how much was cut. */
const retainedContactText = (message: string): string =>
  clipWithMarker(
    message,
    MAX_CONTACT_TEXT_CHARS,
    ` … [message cut to ${formatCount(MAX_CONTACT_TEXT_CHARS)} of ${formatCount(message.length)} characters]`,
  );

interface RunEventDependencies {
  readonly settlement: RunSettlement;
  readonly allocateQuestionId: () => string;
  readonly queueQuestionLocked: RunNotificationDelivery["queueActionNotificationLocked"];
  readonly onProxyEvent: RunProxyExecution;
  /** Keeps each delivered child warning as evidence; it never blocks or fails delivery. */
  readonly recordChildWarning?: ChildWarningLogContract["record"] | undefined;
}

type HandledBackendEvent = Exclude<
  BackendEvent,
  { readonly type: "usage" | "proxy_request" | "proxy_cancel" }
>;

export function backendEventHandler(dependencies: RunEventDependencies) {
  const { settlement, allocateQuestionId, queueQuestionLocked, onProxyEvent, recordChildWarning } =
    dependencies;

  // Runs after the warning reached the run's status, outside the run lock.
  const keepChildWarning = (run: SubagentRunView | undefined, warning: string) =>
    run === undefined || recordChildWarning === undefined
      ? Effect.void
      : Effect.suspend(() => recordChildWarning(childWarningReport(run, warning))).pipe(
          Effect.catchDefect(() => Effect.logWarning("A subagent warning wasn't recorded.")),
        );

  const mutateAt = (
    record: RunRecord,
    assignmentEpoch: number | undefined,
    update: (view: StoredRunView, now: number) => StoredRunView | undefined,
  ) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) =>
        settlement.mutateEventView(record, assignmentEpoch, (view) => update(view, now)),
      ),
    );

  const handleContact = (
    record: RunRecord,
    envelope: Extract<BackendEvent, { readonly type: "supervisor_contact" }>,
  ) => {
    // A question keeps its line breaks: its notice and agent_read deliver it whole.
    const message = retainedContactText(
      envelope.kind === "question"
        ? Str.trim(
            sanitizeDiagnosticContent(envelope.message, {
              maximumLength: MAX_PARENT_MESSAGE_CHARS,
            }),
          )
        : sanitizeDiagnosticError(envelope.message, { maximumLength: MAX_PARENT_MESSAGE_CHARS }),
    );
    const delivered = mutateAt(record, envelope.assignmentEpoch, (current, now) => {
      if (envelope.kind !== "question" && current.state === "paused") return undefined;
      if (envelope.kind === "progress")
        return {
          ...current,
          progress: message,
          lastActivityAt: now,
          sessionEvents: appendNoticeSessionEvent(current.sessionEvents, "progress", message, now),
        };
      if (envelope.kind === "warning")
        return {
          ...current,
          ...recordRunWarning(record, current.sessionEvents, "child", message, now),
          lastActivityAt: now,
        };
      if (current.state !== "running") return undefined;
      if (record.replyPendingRequestId === envelope.requestId) return undefined;
      record.replyPendingRequestId = undefined;
      const questionId = allocateQuestionId();
      queueQuestionLocked(record, {
        type: "question",
        questionId,
        id: current.id,
        name: record.launch.name,
        requestId: envelope.requestId,
        message,
      });
      return {
        ...current,
        state: "waiting_for_parent",
        lastActivityAt: now,
        question: { questionId, requestId: envelope.requestId, message },
        sessionEvents: appendNoticeSessionEvent(current.sessionEvents, "question", message, now),
      };
    });
    // Only warnings are kept: they are the child's reports of problems with its task or
    // environment, while progress and questions are ordinary coordination.
    return envelope.kind === "warning"
      ? delivered.pipe(Effect.tap((run) => keepChildWarning(run, message)))
      : delivered;
  };

  const handleAssistantMessage = (
    record: RunRecord,
    event: Extract<BackendEvent, { readonly type: "assistant_message" }>,
  ) => {
    // Only the bounded text and its cut are kept: a report is recaptured from its settlement, so
    // no intermediate message needs a full copy.
    const captured = captureOutputText({
      text: event.text ?? "",
      originalSize: event.originalSize,
    });
    const retained = captured && { text: captured.text, truncation: captured.truncation };
    const latestAssistantText = retained?.text;
    const replyModel = event.model;
    return mutateAt(record, event.assignmentEpoch, (current, now) => {
      recordLatestAssistantText(record, retained);
      return {
        ...current,
        ...(replyModel && !samePiModel(replyModel, current.model) && { model: replyModel }),
        lastActivityAt: now,
        ...(latestAssistantText && {
          sessionEvents: appendAssistantSessionEvent(
            current.sessionEvents,
            latestAssistantText,
            now,
          ),
        }),
      };
    });
  };

  const handleToolStarted = (
    record: RunRecord,
    event: Extract<BackendEvent, { readonly type: "tool_started" }>,
  ) =>
    mutateAt(record, event.assignmentEpoch, (current, now) => {
      if (current.state === "paused") return undefined;
      record.activeTools.set(event.toolCallId, event.toolName);
      return {
        ...current,
        sessionEvents: startToolSessionEvent(current.sessionEvents, {
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: event.args,
          startedAt: now,
        }),
        currentTool: [...record.activeTools.values()].at(-1),
        toolUses: Math.min(Number.MAX_SAFE_INTEGER, (current.toolUses ?? 0) + 1),
        lastActivityAt: now,
      };
    }).pipe(Effect.asVoid);

  const handleExit = (
    record: RunRecord,
    event: Extract<BackendEvent, { readonly type: "exit" }>,
  ) => {
    const processFailure =
      record.backendFailure ??
      event.failure ??
      SubagentProcessError.make({
        operation: "run",
        message: sanitizeDiagnosticText(
          Str.trim(event.diagnostic) ||
            `Subagent process exited${event.exitCode === null ? "" : ` with code ${event.exitCode}`}.`,
          MAX_ERROR_CHARS,
        ),
      });
    record.process?.cancelPending(processFailure);
    return isInactiveRunRecord(record)
      ? Effect.void
      : event.failure
        ? settlement.failRun(record, processFailure.message, processFailure)
        : settlement.settle(
            record,
            "failed",
            sanitizeDiagnosticText(processFailure.message, MAX_ERROR_CHARS),
          );
  };

  const handleEvent = (
    record: RunRecord,
    event: HandledBackendEvent,
  ): Effect.Effect<unknown, SubagentError> => {
    if (event.type !== "exit" && isInactiveRunRecord(record)) return Effect.void;
    switch (event.type) {
      case "run_started":
        return settlement.runStartedFromBackend(record, event.assignmentEpoch);
      case "run_settled":
        return settlement.runSettledFromBackend(
          record,
          event.assignmentEpoch,
          event.terminal,
          () => record.process?.controls.isSettlementCurrent?.(event) ?? true,
        );
      case "assistant_message":
        return handleAssistantMessage(record, event);
      case "tool_started":
        return handleToolStarted(record, event);
      case "supervisor_contact":
        return handleContact(record, event);
      case "protocol_error": {
        const error = SubagentProtocolError.make({ message: event.message });
        return settlement.failRun(record, error.message, error);
      }
      case "exit":
        return handleExit(record, event);
      case "activity":
        return mutateAt(record, event.assignmentEpoch, (current, now) =>
          now - current.lastActivityAt < ACTIVITY_PUBLISH_INTERVAL_MILLIS
            ? undefined
            : { ...current, lastActivityAt: now },
        );
      case "tool_finished":
        return mutateAt(record, event.assignmentEpoch, (current, now) => {
          if (current.state === "paused") return undefined;
          record.activeTools.delete(event.toolCallId);
          return {
            ...current,
            currentTool: [...record.activeTools.values()].at(-1),
            lastActivityAt: now,
            sessionEvents: finishToolSessionEvent(current.sessionEvents, {
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              isError: event.isError,
              endedAt: now,
              outputPreview: event.outputPreview,
              activity: event.activity,
            }),
          };
        });
      case "parent_question_cancelled":
        return settlement.mutateEventView(record, event.assignmentEpoch, (current) => {
          const waitingForQuestion =
            current.state === "waiting_for_parent" &&
            current.question?.requestId === event.requestId;
          const replyingToQuestion = record.replyPendingRequestId === event.requestId;
          if (!waitingForQuestion && !replyingToQuestion) return undefined;
          record.replyPendingRequestId = undefined;
          return waitingForQuestion
            ? { ...current, state: "running", question: undefined }
            : { ...current };
        });
      // The user typed into the run's own session: its parent is told with the outcome, as for
      // a message sent from the root.
      case "user_input": {
        const text = sanitizeDiagnosticContent(event.text, {
          maximumLength: MAX_PARENT_MESSAGE_CHARS,
        });
        return mutateAt(record, event.assignmentEpoch, (current, now) =>
          withUserGuidance(
            {
              ...current,
              lastActivityAt: now,
              sessionEvents: appendNoticeSessionEvent(
                current.sessionEvents,
                "parent",
                `Guidance: ${text}`,
                now,
              ),
            },
            text,
          ),
        );
      }
      case "warning": {
        const message = sanitizeDiagnosticText(event.message, MAX_ERROR_CHARS);
        return mutateAt(record, undefined, (current, now) => ({
          ...current,
          ...recordRunWarning(
            record,
            current.sessionEvents,
            "system",
            message,
            now,
            `Extension error: ${message}`,
          ),
          lastActivityAt: now,
        }));
      }
    }
    return Fn.absurd(event);
  };

  return (record: RunRecord, event: BackendEvent, source?: BackendHandle) => {
    if (event.type === "usage")
      return settlement.mergeProcessUsage(record, source, event.usage).pipe(Effect.asVoid);
    if (event.type === "proxy_request" || event.type === "proxy_cancel")
      return onProxyEvent(record, event).pipe(Effect.asVoid);
    return handleEvent(record, event).pipe(Effect.asVoid);
  };
}

export type RunEventHandler = ReturnType<typeof backendEventHandler>;
