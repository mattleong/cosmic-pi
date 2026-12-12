import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import { isTerminalRunState, type SubagentRunView, type SubagentControlExpectation, type SubagentSendDelivery, type SubagentSendOutcome } from "./model.ts";
import { runLock, beginCleanup, isCleanupOwed, clearRunActivity, commitRunPauseLocked, snapshotRun, type RunContext, type RunRecord } from "./internal.ts";
import * as Errors from "./errors.ts";
import type { RunProcessControls } from "./process-lifecycle.ts";
import type { RunRecordCleanup } from "./record-cleanup.ts";
import type { RunNotificationDelivery } from "./notification-delivery.ts";
import type { RunSettlement } from "./settlement.ts";
import { commitSessionOwned, runSessionOwned } from "./session-owned.ts";
import { sanitizeGuidedDiagnostic, sanitizeName } from "./state.ts";
import { recordRunWarning } from "./warnings.ts";
import { requireControlExpectation } from "./control-admission.ts";

interface RunControlDependencies extends Pick<RunContext, "ownerScope" | "withLock" | "requireRecord" | "publish" | "sendPeerNotices"> {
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
  readonly recordNoticeLocked: (record: RunRecord, delivery: SubagentSendDelivery, now: number) => void;
}

export function controlOperations(dependencies: RunControlDependencies) {
  const {
    ownerScope,
    withLock,
    requireRecord,
    processControls,
    publish,
    sendPeerNotices,
    admitTurnInput,
    releaseTurnInput,
    claimTurnInputDrain,
    handOnTakenByLocked,
    closeRecordScope,
    verifyCleanup,
    settle,
  } = dependencies;
  const locked = runLock(withLock);

  const retainControlWarning = Effect.fn("SubagentControl.retainControlWarning")(function* (record: RunRecord, warning: Errors.GuidedText) {
    const now = yield* Clock.currentTimeMillis;
    const diagnostic = sanitizeGuidedDiagnostic(warning);
    yield* locked.gen(function* () {
      if (isTerminalRunState(record.view.state) || record.view.state === "stopping") return;
      record.view = { ...record.view, ...recordRunWarning(record, record.view.sessionEvents, "system", diagnostic, now) };
      yield* publish;
    });
  });

  const finalizeGuidance = Effect.fn("SubagentControl.finalizeGuidance")(function* (record: RunRecord, message: RunControlMessage) {
    const now = yield* Clock.currentTimeMillis;
    return yield* locked.gen(function* () {
      const steerable = record.view.state === "running" || (message.answer === undefined && record.view.state === "waiting_for_parent");
      if (!steerable || record.replyPendingRequestId) {
        const change = steerable ? "claimed a parent reply" : "changed state";
        return yield* Errors.invalidRequest(
          "guidance_outcome_uncertain",
          Errors.withGuidance(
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

  const claimDelivery = (id: string, expected: SubagentControlExpectation | undefined, answer: string | undefined) =>
    locked.gen(function* () {
      const record = yield* requireRecord(id);
      yield* requireControlExpectation(record, expected);
      if (record.replyPendingRequestId)
        return yield* Errors.invalidRequest(
          "reply_in_flight",
          Errors.withGuidanceClause(`Subagent ${id} already has a parent reply in flight`, "inspect it with agent_read before sending again."),
        );

      const { state, question } = record.view;
      const answering = answer !== undefined && state === "waiting_for_parent";
      if (answering && !question) return yield* Errors.invalidRequest("parent_question_missing", `Subagent ${id} has no pending parent question.`);
      // A steered question wait takes guidance without the running-state checks.
      if (state !== "waiting_for_parent") {
        if (state === "paused" || state === "completed")
          return yield* Errors.invalidRequest(
            "run_not_running",
            Errors.withGuidanceClause(`Subagent ${id} is ${state}`, `send the message with agent_send({ to: "${id}", message: "..." }) to resume it.`),
          );
        if (state === "starting")
          return yield* Errors.invalidRequest(
            "run_starting",
            Errors.withGuidanceClause(`Subagent ${id} is still starting`, "wait for it to start before sending again."),
          );
        if (state !== "running")
          return yield* Errors.invalidRequest(
            "run_not_running",
            Errors.withGuidanceClause(`Subagent ${id} is ${state} and cannot receive guidance`, "inspect it with agent_read or start a replacement run."),
          );
      }

      if (record.pauseRequested)
        return yield* Errors.invalidRequest(
          "interrupt_in_flight",
          `Subagent ${id} already has an interrupt pending and cannot receive ${answering ? "a parent reply" : "new guidance"}.`,
        );
      if (!answering || !question) {
        admitTurnInput(record);
        return { delivery: "guided" as const, record };
      }
      const process = record.process;
      if (!process) return yield* Errors.SubagentProcessError.make({ operation: "reply to", message: `Subagent ${id} has no active process.` });
      admitTurnInput(record);
      record.replyPendingRequestId = question.requestId;
      record.view = { ...record.view, state: "running", question: undefined };
      yield* publish;
      return { delivery: "answered" as const, record, process, question, reply: answer };
    });

  const guide = (record: RunRecord, message: RunControlMessage): Effect.Effect<SubagentRunView, Errors.SubagentError> =>
    processControls.steer(record, message.guidance).pipe(
      Effect.tapError((error) =>
        Predicate.isTagged(error, "SubagentProcessError") && Errors.isOutcomeUncertain(error)
          ? retainControlWarning(record, Errors.errorText(error))
          : Effect.void,
      ),
      Effect.andThen(finalizeGuidance(record, message)),
    );

  const answer = (
    { record, process, question, reply }: Extract<Effect.Success<ReturnType<typeof claimDelivery>>, { delivery: "answered" }>,
    message: RunControlMessage,
  ): Effect.Effect<SubagentRunView, Errors.SubagentError> => {
    const id = record.view.id;
    const { requestId, questionId } = question;
    return process.controls.reply(requestId, reply).pipe(
      Effect.mapError((error) => {
        if (!Predicate.isTagged(error, "SubagentProcessError")) return error;
        if (error.code === "transport_not_sent")
          return Errors.processError(
            "reply",
            "reply_send_failed",
            `The reply to subagent ${id} was not sent; the question remains open for a retry. (${error.message})`,
          );
        if (error.code !== "transport_outcome_uncertain") return error;
        const uncertain = Errors.withGuidance(`The reply to subagent ${id} may already have applied.`, "Inspect it with agent_read before retrying.");
        return Errors.processError("reply", "reply_outcome_uncertain", Errors.withCause(uncertain, error));
      }),
      Effect.andThen(Clock.currentTimeMillis),
      Effect.flatMap((now) =>
        locked.gen(function* () {
          if (record.replyPendingRequestId === requestId) record.replyPendingRequestId = undefined;
          message.recordNoticeLocked(record, "answered", now);
          if (questionId) invokeHostCallback(() => dependencies.recordQuestionAnswer?.(questionId), undefined);
          yield* publish;
          return snapshotRun(record);
        }),
      ),
      Effect.tapError((error) => {
        const code = Predicate.isTagged(error, "SubagentProcessError") ? error.code : undefined;
        if (code === "reply_outcome_uncertain") return retainControlWarning(record, Errors.errorText(error));
        const questionClosed = code === "question_transport_closed" || code === "question_ownership_mismatch";
        return locked.gen(function* () {
          if (record.replyPendingRequestId !== requestId) return;
          record.replyPendingRequestId = undefined;
          if (!questionClosed && record.view.state === "running" && record.view.question === undefined) {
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
  const deliver = (id: string, message: RunControlMessage, expected?: SubagentControlExpectation): Effect.Effect<SubagentSendOutcome, Errors.SubagentError> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.flatMap(
        claimDelivery(id, expected, message.answer),
        (claimed): Effect.Effect<SubagentSendOutcome, Errors.SubagentError> =>
          claimed.delivery === "answered"
            ? commitSessionOwned(ownerScope, answer(claimed, message), restore).pipe(Effect.map((run) => ({ delivery: claimed.delivery, run })))
            : restore(guide(claimed.record, message)).pipe(
                Effect.ensuring(releaseTurnInput(claimed.record)),
                Effect.map((run) => ({ delivery: "guided" as const, run })),
              ),
      ),
    );

  const interrupt = (id: string, expected?: SubagentControlExpectation): Effect.Effect<SubagentRunView, Errors.SubagentError> =>
    runSessionOwned(
      ownerScope,
      locked.gen(function* () {
        const pauseOutcome = Deferred.makeUnsafe<SubagentRunView, Errors.SubagentError>();
        const turnInputsDrained = Deferred.makeUnsafe<void>();
        const record = yield* requireRecord(id);
        yield* requireControlExpectation(record, expected);
        if (record.view.state !== "running" && record.view.state !== "waiting_for_parent")
          return yield* Errors.invalidRequest("interrupt_state_invalid", `Subagent ${id} cannot be interrupted while ${record.view.state}.`);
        if (record.pauseRequested) return yield* Errors.invalidRequest("interrupt_in_flight", `Subagent ${id} already has an interrupt pending.`);
        record.pauseRequested = true;
        record.pauseOutcome = pauseOutcome;
        claimTurnInputDrain(record, turnInputsDrained);
        return { record, pauseOutcome, turnInputsDrained };
      }),
      ({ record, pauseOutcome, turnInputsDrained }) =>
        Effect.gen(function* () {
          yield* Deferred.await(turnInputsDrained);
          yield* Effect.raceFirst(processControls.interrupt(record), Deferred.await(pauseOutcome).pipe(Effect.asVoid)).pipe(
            Effect.catch((error) =>
              locked.gen(function* () {
                if (record.view.state === "paused") return undefined;
                if (Predicate.isTagged(error, "SubagentProcessError") && error.code === "interrupt_outcome_uncertain")
                  return yield* Errors.processError(
                    "interrupt",
                    error.code,
                    Errors.withGuidance(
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
              return yield* Errors.invalidRequest("interrupt_outcome_uncertain", `Subagent ${id} stopped before interruption completed.`);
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
  ): Effect.fn.Return<SubagentRunView, Errors.SubagentError> {
    const name = sanitizeName(rawName);
    if (!name) return yield* Errors.invalidRequest("name_required", "Subagent name is required.");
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

  const stop = (id: string, expected?: SubagentControlExpectation): Effect.Effect<SubagentRunView, Errors.SubagentError> =>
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
            recoverCleanup: selected.cleanupDisposition === "quarantined" || selected.cleanupVerification !== undefined,
          };
        if (selected.view.state === "stopping") return { record: selected, cleanupRequired: true as const };
        selected.stoppedByParent = true;
        handOnTakenByLocked(selected.view.id);
        beginCleanup(selected);
        clearRunActivity(selected);
        selected.view = { ...selected.view, state: "stopping", question: undefined, currentTool: undefined };
        selected.process?.cancelPending(Errors.SubagentProcessError.make({ operation: "stop", message: `Subagent ${id} was stopped.` }));
        yield* publish;
        return { record: selected, cleanupRequired: true as const };
      }),
      ({ record, cleanupRequired, preserveOutcome, recoverCleanup }) =>
        cleanupRequired
          ? closeRecordScope(record).pipe(
              Effect.andThen(recoverCleanup ? verifyCleanup(record) : Effect.void),
              Effect.andThen(() => (preserveOutcome ? Effect.succeed(snapshotRun(record)) : settle(record, "stopped"))),
            )
          : Effect.succeed(snapshotRun(record)),
    );

  return { deliver, interrupt, rename, stop };
}
