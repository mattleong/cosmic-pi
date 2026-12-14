import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import { advanceInterrupt, reserveInterrupt } from "./assignment-state.ts";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import { isTerminalRunState, type SubagentRunView, type SubagentControlExpectation, type SubagentSendDelivery, type SubagentSendOutcome } from "./model.ts";
import { runLock, isCleanupOwed, snapshotRun, type RunOwner, type RunAccess, type RunRecord } from "./internal.ts";
import * as Errors from "./errors.ts";
import type { RunProcessControls } from "./process-lifecycle.ts";
import type { RunRecordCleanup } from "./record-cleanup.ts";
import type { RunNotificationDelivery } from "../completions/delivery.ts";
import type { RunSettlement } from "./settlement.ts";
import { claimInSession, forkInSession, runSessionOwned } from "./session-owned.ts";
import { sanitizeGuidedDiagnostic, sanitizeName } from "./state.ts";

import type { TurnInputGates } from "./turn-input.ts";
import { requireControlExpectation } from "./control-admission.ts";

interface RunControlDependencies extends RunOwner, Pick<RunAccess, "withLock" | "requireRecord" | "afterReport" | "publish" | "commitView">, TurnInputGates {
  readonly sendPeerNotices: Effect.Effect<void>;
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
  readonly recordNoticeLocked: (record: Pick<RunRecord, "messageLocked" | "userNoticeLocked">, delivery: SubagentSendDelivery, now: number) => void;
}

export function controlOperations(dependencies: RunControlDependencies) {
  const { ownerScope, requireRecord, processControls, publish, admitTurnInput, handOnTakenByLocked } = dependencies;
  const locked = runLock(dependencies.withLock);
  const { afterReport } = dependencies;

  const retainControlWarning = Effect.fn("SubagentControl.retainControlWarning")(function* (record: RunRecord, warning: Errors.GuidedText) {
    const now = yield* Clock.currentTimeMillis;
    const diagnostic = sanitizeGuidedDiagnostic(warning);
    yield* dependencies.commitView(record, () => {
      if (isTerminalRunState(record.view.state) || record.view.state === "stopping") return;
      record.warningLocked(diagnostic, now);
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
          Errors.uncertainDelivery("command"),
        );
      }
      message.recordNoticeLocked(record, "guided", now);
      yield* publish;
      return snapshotRun(record);
    });
  });

  const claimDeliveryLocked = (id: string, expected: SubagentControlExpectation | undefined, answer: string | undefined) =>
    Effect.gen(function* () {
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
        return { delivery: "guided" as const, record, release: admitTurnInput(record) };
      }
      const process = record.process;
      if (!process) return yield* Errors.SubagentProcessError.make({ operation: "reply to", message: `Subagent ${id} has no active process.` });
      record.claimReplyLocked(question);
      yield* publish;
      return { delivery: "answered" as const, record, process, question, reply: answer, release: admitTurnInput(record) };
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
    { record, process, question, reply, release }: Extract<Effect.Success<ReturnType<typeof claimDeliveryLocked>>, { delivery: "answered" }>,
    message: RunControlMessage,
  ): Effect.Effect<SubagentRunView, Errors.SubagentError> => {
    const id = record.view.id;
    const { requestId, questionId } = question;
    // Install the release on fork but leave the driver call out of the admission lock.
    return Effect.yieldNow.pipe(
      Effect.andThen(() => process.controls.reply(requestId, reply)),
      Effect.mapError((error) => {
        if (!Predicate.isTagged(error, "SubagentProcessError")) return error;
        if (error.delivery?.status === "not-sent")
          return Errors.processError(
            "reply",
            "reply_send_failed",
            `The reply to subagent ${id} was not sent; the question remains open for a retry. (${error.message})`,
            Errors.notSent,
          );
        if (!Errors.isOutcomeUncertain(error, "transport")) return error;
        const uncertain = Errors.withGuidance(`The reply to subagent ${id} may already have applied.`, "Inspect it with agent_read before retrying.");
        return Errors.processError("reply", "reply_outcome_uncertain", Errors.withCause(uncertain, error), Errors.uncertainDelivery("reply"));
      }),
      Effect.andThen(Clock.currentTimeMillis),
      Effect.flatMap((now) =>
        locked.gen(function* () {
          record.finishReplyLocked(question, false);
          message.recordNoticeLocked(record, "answered", now);
          if (questionId) invokeHostCallback(() => dependencies.recordQuestionAnswer?.(questionId), undefined);
          yield* publish;
          return snapshotRun(record);
        }),
      ),
      Effect.tapError((error) => {
        if (Errors.isOutcomeUncertain(error, "reply")) return retainControlWarning(record, Errors.errorText(error));
        const questionClosed = Errors.failureEvidence(error).delivery?.status === "question-closed";
        return locked.gen(function* () {
          if (record.finishReplyLocked(question, !questionClosed)) yield* publish;
        });
      }),
      Effect.ensuring(release()),
    );
  };

  // One locked claim decides whether the message answers a pending question or steers the turn.
  // An answer commits in the owner scope so a cancelled caller never abandons the claimed
  // question; guidance stays caller-scoped and releases its turn-input admission on exit.
  const deliver = (id: string, message: RunControlMessage, expected?: SubagentControlExpectation): Effect.Effect<SubagentSendOutcome, Errors.SubagentError> =>
    afterReport(id)
      .use(
        Effect.gen(function* () {
          const claimed = yield* claimDeliveryLocked(id, expected, message.answer);
          if (claimed.delivery === "answered") {
            const fiber = yield* forkInSession(ownerScope, answer(claimed, message));
            return { delivery: claimed.delivery, work: Fiber.join(fiber) };
          }
          yield* Effect.addFinalizer(claimed.release);
          return { delivery: claimed.delivery, work: guide(claimed.record, message) };
        }).pipe(claimInSession(ownerScope)),
      )
      .pipe(
        Effect.flatMap(({ delivery, work }) => Effect.map(work, (run) => ({ delivery, run }))),
        Effect.scoped,
      );

  const interrupt = (id: string, expected?: SubagentControlExpectation): Effect.Effect<SubagentRunView, Errors.SubagentError> =>
    runSessionOwned(
      ownerScope,
      afterReport(id).use,
      Effect.gen(function* () {
        const record = yield* requireRecord(id);
        yield* requireControlExpectation(record, expected);
        if (record.view.state !== "running" && record.view.state !== "waiting_for_parent")
          return yield* Errors.invalidRequest("interrupt_state_invalid", `Subagent ${id} cannot be interrupted while ${record.view.state}.`);
        if (!record.process) return yield* Errors.SubagentProcessError.make({ operation: "control", message: `Subagent ${id} has no active backend handle.` });
        const claim = { process: record.process, scope: record.scope, outcome: Deferred.makeUnsafe<SubagentRunView>() };
        const next = reserveInterrupt(record.assignment, claim);
        if (!next) return yield* Errors.invalidRequest("interrupt_in_flight", `Subagent ${id} already has an interrupt pending.`);
        record.assignment = next;
        return { record, claim, turnInputsDrained: dependencies.pendingTurnInput(record) ?? Effect.void };
      }),
      ({ record, claim, turnInputsDrained }) =>
        Effect.gen(function* () {
          const dispatch = turnInputsDrained.pipe(Effect.andThen(processControls.interrupt(record, claim)));
          const result = yield* Effect.raceFirst(dispatch, Deferred.await(claim.outcome).pipe(Effect.asVoid)).pipe(Effect.result);
          const now = yield* Clock.currentTimeMillis;
          return yield* afterReport(record).gen(function* () {
            // An event may already have won and a resume may have reused the process.
            // Only the original claim's immutable receipt can answer that interrupt.
            if (Deferred.isDoneUnsafe(claim.outcome)) {
              const receipt = yield* Deferred.await(claim.outcome);
              if (receipt.state === "paused") return receipt;
            }
            const changed = () =>
              Errors.invalidRequest(
                "interrupt_outcome_uncertain",
                `Subagent ${id} stopped before interruption completed.`,
                Errors.uncertainDelivery("interrupt"),
              );
            if (!record.ownsInterruptLocked(claim) || (yield* requireRecord(id)) !== record) return yield* changed();
            if (Result.isFailure(result)) {
              const error = result.failure;
              if (Errors.isOutcomeUncertain(error, "interrupt")) {
                record.assignment = advanceInterrupt(record.assignment, claim, "uncertain") ?? record.assignment;
                return yield* Errors.processError(
                  "interrupt",
                  "interrupt_outcome_uncertain",
                  Errors.withGuidance(
                    `Subagent ${id} did not confirm interruption in time, but the pause request remains pending and may still apply.`,
                    "Inspect it with agent_read before retrying.",
                  ),
                  Errors.uncertainDelivery("interrupt"),
                );
              }
              record.assignment = advanceInterrupt(record.assignment, claim, "refused") ?? record.assignment;
              return yield* error;
            }
            const view = record.pauseLocked(claim, "acknowledged", now);
            if (!view) return yield* changed();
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
    yield* dependencies.sendPeerNotices;
    return view;
  });

  const stop = (id: string, expected?: SubagentControlExpectation): Effect.Effect<SubagentRunView, Errors.SubagentError> =>
    runSessionOwned(
      ownerScope,
      afterReport(id).use,
      Effect.gen(function* () {
        const selected = yield* requireRecord(id);
        yield* requireControlExpectation(selected, expected);
        if (isTerminalRunState(selected.view.state))
          return {
            record: selected,
            cleanupRequired: isCleanupOwed(selected),
            preserveOutcome: true,
            recoverCleanup: selected.cleanupState.phase === "quarantined" || selected.cleanupState.phase === "verifying",
          };
        if (selected.view.state === "stopping") return { record: selected, cleanupRequired: true as const };
        selected.stopLocked();
        handOnTakenByLocked(selected.view.id);
        selected.process?.cancelPending(Errors.SubagentProcessError.make({ operation: "stop", message: `Subagent ${id} was stopped.` }));
        yield* publish;
        return { record: selected, cleanupRequired: true as const };
      }),
      ({ record, cleanupRequired, preserveOutcome, recoverCleanup }) =>
        cleanupRequired
          ? (recoverCleanup ? dependencies.verifyCleanup(record) : dependencies.closeRecordScope(record)).pipe(
              Effect.andThen(() => (preserveOutcome ? Effect.succeed(snapshotRun(record)) : dependencies.settle(record, "stopped"))),
            )
          : Effect.succeed(snapshotRun(record)),
    );

  return { deliver, interrupt, rename, stop };
}
