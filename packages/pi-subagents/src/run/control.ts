import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import {
  isTerminalRunState,
  type SubagentRunView,
  type SubagentControlExpectation,
  type SubagentSendDelivery,
  type SubagentSendOutcome,
} from "./model.ts";
import {
  runLock,
  beginCleanup,
  isCleanupOwed,
  clearRunActivity,
  commitRunPauseLocked,
  snapshotRun,
  type RunContext,
  type RunRecord,
} from "./internal.ts";
import {
  errorText,
  invalidRequest,
  type GuidedText,
  isOutcomeUncertain,
  processError,
  type SubagentError,
  SubagentProcessError,
  withCause,
  withGuidance,
  withGuidanceClause,
} from "./errors.ts";
import type { RunProcessControls } from "./process-lifecycle.ts";
import type { RunRecordCleanup } from "./record-cleanup.ts";
import type { RunNotificationDelivery } from "./notification-delivery.ts";
import type { RunSettlement } from "./settlement.ts";
import { commitSessionOwned, runSessionOwned } from "./session-owned.ts";
import { sanitizeGuidedDiagnostic, sanitizeName } from "./state.ts";
import { recordRunWarning } from "./warnings.ts";
import { requireControlExpectation } from "./control-admission.ts";

interface RunControlDependencies extends Pick<
  RunContext,
  "ownerScope" | "withLock" | "requireRecord" | "publish" | "sendPeerNotices"
> {
  readonly admitTurnInput: (record: RunRecord) => void;
  readonly releaseTurnInput: (record: RunRecord) => Effect.Effect<void>;
  readonly claimTurnInputDrain: (record: RunRecord, drained: Deferred.Deferred<void>) => void;
  readonly processControls: RunProcessControls;
  readonly closeRecordScope: RunRecordCleanup["closeRecordScope"];
  readonly verifyCleanup: RunRecordCleanup["verifyCleanup"];
  readonly settle: RunSettlement["settle"];
  readonly handOnTakenByLocked: RunNotificationDelivery["handOnTakenByLocked"];
  readonly recordQuestionAnswer?: ((questionId: string) => void) | undefined;
}

/** A message for a run, decided under the run lock as an answer or as guidance. */
export interface RunControlMessage {
  /** Answers a pending question; only the run's ancestors may, so others leave it unset. */
  readonly answer?: string | undefined;
  /** Steers the turn, including a turn waiting on a question when `answer` is unset. */
  readonly guidance: string;
  /** Records the applied delivery in the run's session events. */
  readonly recordNoticeLocked: (
    record: RunRecord,
    delivery: SubagentSendDelivery,
    now: number,
  ) => void;
}

export function controlOperations(dependencies: RunControlDependencies) {
  const {
    ownerScope,
    withLock,
    requireRecord,
    processControls,
    admitTurnInput,
    releaseTurnInput,
    claimTurnInputDrain,
    publish,
    sendPeerNotices,
    closeRecordScope,
    verifyCleanup,
    settle,
    handOnTakenByLocked,
  } = dependencies;
  const locked = runLock(withLock);

  const retainControlWarning = Effect.fn("SubagentControl.retainControlWarning")(function* (
    record: RunRecord,
    warning: GuidedText,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const diagnostic = sanitizeGuidedDiagnostic(warning);
    yield* locked.gen(function* () {
      if (isTerminalRunState(record.view.state) || record.view.state === "stopping") return;
      record.view = {
        ...record.view,
        ...recordRunWarning(record, record.view.sessionEvents, "system", diagnostic, now),
      };
      yield* publish;
    });
  });

  const finalizeGuidance = Effect.fn("SubagentControl.finalizeGuidance")(function* (
    record: RunRecord,
    message: RunControlMessage,
  ) {
    const now = yield* Clock.currentTimeMillis;
    return yield* locked.gen(function* () {
      const steerable =
        record.view.state === "running" ||
        (message.answer === undefined && record.view.state === "waiting_for_parent");
      if (!steerable || record.replyPendingRequestId) {
        const change = steerable ? "claimed a parent reply" : "changed state";
        return yield* invalidRequest(
          "guidance_outcome_uncertain",
          withGuidance(
            `Subagent ${record.view.id} ${change} after guidance was sent, so delivery may already have applied.`,
            "Inspect it with agent_read before retrying.",
          ),
        );
      }
      message.recordNoticeLocked(record, "guided", now);
      yield* publish;
      return snapshotRun(record);
    });
  });

  // Both claims run under the run lock that claimDelivery holds.
  const claimAnswerLocked = Effect.fn("SubagentControl.claimAnswerLocked")(function* (
    record: RunRecord,
  ) {
    const id = record.view.id;
    const question = record.view.question;
    if (!question)
      return yield* invalidRequest(
        "parent_question_missing",
        `Subagent ${id} has no pending parent question.`,
      );
    if (record.pauseRequested)
      return yield* invalidRequest(
        "interrupt_in_flight",
        `Subagent ${id} already has an interrupt pending and cannot receive a parent reply.`,
      );
    const process = record.process;
    if (!process)
      return yield* SubagentProcessError.make({
        operation: "reply to",
        message: `Subagent ${id} has no active process.`,
      });
    admitTurnInput(record);
    record.replyPendingRequestId = question.requestId;
    record.view = { ...record.view, state: "running", question: undefined };
    yield* publish;
    return { delivery: "answered" as const, record, process, question };
  });

  const claimGuidanceLocked = Effect.fn("SubagentControl.claimGuidanceLocked")(function* (
    record: RunRecord,
    steerWaiting: boolean,
  ) {
    const id = record.view.id;
    // A steered question wait takes guidance without the running-state checks.
    if (!(steerWaiting && record.view.state === "waiting_for_parent")) {
      if (record.view.state === "paused" || record.view.state === "completed")
        return yield* invalidRequest(
          "run_not_running",
          withGuidanceClause(
            `Subagent ${id} is ${record.view.state}`,
            `send the message with agent_send({ to: "${id}", message: "..." }) to resume it.`,
          ),
        );
      if (record.view.state === "starting")
        return yield* invalidRequest(
          "run_starting",
          withGuidanceClause(
            `Subagent ${id} is still starting`,
            "wait for it to start before sending again.",
          ),
        );
      if (record.view.state !== "running")
        return yield* invalidRequest(
          "run_not_running",
          withGuidanceClause(
            `Subagent ${id} is ${record.view.state} and cannot receive guidance`,
            "inspect it with agent_read or start a replacement run.",
          ),
        );
    }
    if (record.pauseRequested)
      return yield* invalidRequest(
        "interrupt_in_flight",
        `Subagent ${id} already has an interrupt pending and cannot receive new guidance.`,
      );
    admitTurnInput(record);
    return { delivery: "guided" as const, record };
  });

  const claimDelivery = (
    id: string,
    expected: SubagentControlExpectation | undefined,
    mayAnswer: boolean,
  ) =>
    locked.gen(function* () {
      const record = yield* requireRecord(id);
      yield* requireControlExpectation(record, expected);
      if (record.replyPendingRequestId)
        return yield* invalidRequest(
          "reply_in_flight",
          withGuidanceClause(
            `Subagent ${id} already has a parent reply in flight`,
            "inspect it with agent_read before sending again.",
          ),
        );
      return mayAnswer && record.view.state === "waiting_for_parent"
        ? yield* claimAnswerLocked(record)
        : yield* claimGuidanceLocked(record, !mayAnswer);
    });

  const guide = (
    record: RunRecord,
    message: RunControlMessage,
  ): Effect.Effect<SubagentRunView, SubagentError> =>
    processControls.steer(record, message.guidance).pipe(
      Effect.tapError((error) =>
        Predicate.isTagged(error, "SubagentProcessError") && isOutcomeUncertain(error)
          ? retainControlWarning(record, errorText(error))
          : Effect.void,
      ),
      Effect.andThen(finalizeGuidance(record, message)),
    );

  const answer = (
    { record, process, question }: Effect.Success<ReturnType<typeof claimAnswerLocked>>,
    message: RunControlMessage,
    reply: string,
  ): Effect.Effect<SubagentRunView, SubagentError> => {
    const id = record.view.id;
    const { requestId, questionId } = question;
    return process.controls.reply(requestId, reply).pipe(
      Effect.catchTag("SubagentProcessError", (error) => {
        if (error.code === "transport_not_sent")
          return Effect.fail(
            processError(
              "reply",
              "reply_send_failed",
              `The reply to subagent ${id} was not sent; the question remains open for a retry. (${error.message})`,
            ),
          );
        return Effect.fail(
          error.code === "transport_outcome_uncertain"
            ? processError(
                "reply",
                "reply_outcome_uncertain",
                withCause(
                  withGuidance(
                    `The reply to subagent ${id} may already have applied.`,
                    "Inspect it with agent_read before retrying.",
                  ),
                  error,
                ),
              )
            : error,
        );
      }),
      Effect.andThen(Clock.currentTimeMillis),
      Effect.flatMap((now) =>
        locked.gen(function* () {
          if (record.replyPendingRequestId === requestId) record.replyPendingRequestId = undefined;
          message.recordNoticeLocked(record, "answered", now);
          if (questionId)
            invokeHostCallback(() => dependencies.recordQuestionAnswer?.(questionId), undefined);
          yield* publish;
          return snapshotRun(record);
        }),
      ),
      Effect.tapError((error) => {
        const code = Predicate.isTagged(error, "SubagentProcessError") ? error.code : undefined;
        if (code === "reply_outcome_uncertain")
          return retainControlWarning(record, errorText(error));
        const questionClosed =
          code === "question_transport_closed" || code === "question_ownership_mismatch";
        return locked.gen(function* () {
          if (record.replyPendingRequestId !== requestId) return;
          record.replyPendingRequestId = undefined;
          if (
            !questionClosed &&
            record.view.state === "running" &&
            record.view.question === undefined
          ) {
            record.view = { ...record.view, state: "waiting_for_parent", question };
            yield* publish;
          }
        });
      }),
      Effect.ensuring(releaseTurnInput(record)),
    );
  };

  // One locked claim decides whether the message answers a pending question or steers the turn.
  // An answer commits in the owner scope so a cancelled caller never abandons the claimed
  // question; guidance stays caller-scoped and releases its turn-input admission on exit.
  const deliver = (
    id: string,
    message: RunControlMessage,
    expected?: SubagentControlExpectation,
  ): Effect.Effect<SubagentSendOutcome, SubagentError> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.flatMap(
        claimDelivery(id, expected, message.answer !== undefined),
        (claimed): Effect.Effect<SubagentSendOutcome, SubagentError> =>
          claimed.delivery === "answered" && message.answer !== undefined
            ? commitSessionOwned(
                ownerScope,
                answer(claimed, message, message.answer),
                restore,
              ).pipe(Effect.map((run) => ({ delivery: claimed.delivery, run })))
            : restore(guide(claimed.record, message)).pipe(
                Effect.ensuring(releaseTurnInput(claimed.record)),
                Effect.map((run) => ({ delivery: "guided" as const, run })),
              ),
      ),
    );

  const interrupt = (
    id: string,
    expected?: SubagentControlExpectation,
  ): Effect.Effect<SubagentRunView, SubagentError> =>
    runSessionOwned(
      ownerScope,
      Effect.gen(function* () {
        const pauseOutcome = yield* Deferred.make<SubagentRunView, SubagentError>();
        const turnInputsDrained = yield* Deferred.make<void>();
        const record = yield* locked.gen(function* () {
          const selected = yield* requireRecord(id);
          yield* requireControlExpectation(selected, expected);
          if (selected.view.state !== "running" && selected.view.state !== "waiting_for_parent")
            return yield* invalidRequest(
              "interrupt_state_invalid",
              `Subagent ${id} cannot be interrupted while ${selected.view.state}.`,
            );
          if (selected.pauseRequested)
            return yield* invalidRequest(
              "interrupt_in_flight",
              `Subagent ${id} already has an interrupt pending.`,
            );
          selected.pauseRequested = true;
          selected.pauseOutcome = pauseOutcome;
          claimTurnInputDrain(selected, turnInputsDrained);
          return selected;
        });
        return { record, pauseOutcome, turnInputsDrained };
      }),
      ({ record, pauseOutcome, turnInputsDrained }) =>
        Effect.gen(function* () {
          yield* Deferred.await(turnInputsDrained);
          yield* Effect.raceFirst(
            processControls.interrupt(record),
            Deferred.await(pauseOutcome).pipe(Effect.asVoid),
          ).pipe(
            Effect.catch((error) =>
              locked.gen(function* () {
                if (record.view.state === "paused") return undefined;
                if (
                  Predicate.isTagged(error, "SubagentProcessError") &&
                  error.code === "interrupt_outcome_uncertain"
                )
                  return yield* processError(
                    "interrupt",
                    error.code,
                    withGuidance(
                      `Subagent ${id} did not confirm interruption in time, but the pause request remains pending and may still apply.`,
                      "Inspect it with agent_read before retrying.",
                    ),
                  );
                if (record.pauseOutcome === pauseOutcome) {
                  record.pauseRequested = false;
                  record.pauseOutcome = undefined;
                }
                return yield* error;
              }),
            ),
          );
          const now = yield* Clock.currentTimeMillis;
          return yield* locked.gen(function* () {
            if (record.view.state === "paused") return snapshotRun(record);
            if (record.view.state !== "running" && record.view.state !== "waiting_for_parent")
              return yield* invalidRequest(
                "interrupt_outcome_uncertain",
                `Subagent ${id} stopped before interruption completed.`,
              );
            if (record.pauseOutcome === pauseOutcome) record.pauseOutcome = undefined;
            const view = commitRunPauseLocked(record, now);
            handOnTakenByLocked(record.view.id);
            yield* publish;
            return view;
          });
        }),
    );

  // Renaming is root-owned and changes only the display name; the child session never sees it.
  const rename = Effect.fn("SubagentControl.rename")(function* (
    id: string,
    rawName: string,
    expected?: SubagentControlExpectation,
  ): Effect.fn.Return<SubagentRunView, SubagentError> {
    const name = sanitizeName(rawName);
    if (!name) return yield* invalidRequest("name_required", "Subagent name is required.");
    const view = yield* locked.gen(function* () {
      const record = yield* requireRecord(id);
      yield* requireControlExpectation(record, expected);
      record.launch = { ...record.launch, name };
      yield* publish;
      return snapshotRun(record);
    });
    yield* sendPeerNotices;
    return view;
  });

  const stop = (
    id: string,
    expected?: SubagentControlExpectation,
  ): Effect.Effect<SubagentRunView, SubagentError> =>
    runSessionOwned(
      ownerScope,
      locked.gen(function* () {
        const selected = yield* requireRecord(id);
        yield* requireControlExpectation(selected, expected);
        if (isTerminalRunState(selected.view.state))
          return {
            record: selected,
            cleanupRequired: isCleanupOwed(selected),
            preserveOutcome: true,
            recoverCleanup:
              selected.cleanupDisposition === "quarantined" ||
              selected.cleanupVerification !== undefined,
          };
        if (selected.view.state === "stopping")
          return { record: selected, cleanupRequired: true as const };
        selected.stoppedByParent = true;
        handOnTakenByLocked(selected.view.id);
        beginCleanup(selected);
        clearRunActivity(selected);
        selected.view = {
          ...selected.view,
          state: "stopping",
          question: undefined,
          currentTool: undefined,
        };
        selected.process?.cancelPending(
          SubagentProcessError.make({
            operation: "stop",
            message: `Subagent ${id} was stopped.`,
          }),
        );
        yield* publish;
        return { record: selected, cleanupRequired: true as const };
      }),
      ({ record, cleanupRequired, preserveOutcome, recoverCleanup }) =>
        cleanupRequired
          ? closeRecordScope(record).pipe(
              Effect.andThen(recoverCleanup ? verifyCleanup(record) : Effect.void),
              Effect.andThen(() =>
                preserveOutcome ? Effect.succeed(snapshotRun(record)) : settle(record, "stopped"),
              ),
            )
          : Effect.succeed(snapshotRun(record)),
    );

  return { deliver, interrupt, rename, stop };
}
