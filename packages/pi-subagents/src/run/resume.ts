import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Str from "effect/String";
import { canonicalizeWriterCwd, capacityError, matchesWriterCwd, type RunStartup, writerConflictError } from "./admission.ts";
import type { SubagentNestingPolicy } from "../config/schema.ts";
import type { RunAssignment } from "./assignment.ts";
import { hasCompletionGenerationCapacity } from "../completions/claims.ts";
import { validateMessageText } from "../messaging/policy.ts";
import {
  agentMessageRefusal,
  errorText,
  withGuidanceClause,
  invalidRequest,
  type InvalidSubagentRequestError,
  processError,
  isOutcomeUncertain,
  unconfirmedCleanup,
  type SubagentError,
  SubagentProcessError,
} from "./errors.ts";
import * as State from "./internal.ts";
import { isResumableRunState, isTerminalRunState, SUBAGENT_ROOT_RUN_ID, type SubagentRunView, type SubagentControlExpectation } from "./model.ts";
import type { RunRecordCleanup } from "./record-cleanup.ts";
import type { RunSettlement } from "./settlement.ts";
import { runSessionOwned } from "./session-owned.ts";
import type { RunWorkspaceControl } from "./workspace-control.ts";
import { requireControlExpectation } from "./control-admission.ts";

const resumeStateError = (record: State.RunRecord): InvalidSubagentRequestError | undefined => {
  const { id, state } = record.view;
  if (State.isCleanupOwed(record)) return invalidRequest("resume_cleanup_unsettled", `Subagent ${id} cleanup is still pending.`);
  if (record.evictionClaim) return invalidRequest("resume_state_invalid", `Subagent ${id} is being evicted by start admission and can no longer resume.`);
  if (record.reclaimPhase !== "pending")
    return invalidRequest("resume_state_reclaimed", `Subagent ${id} cannot resume because its private continuation state was already reclaimed.`);
  if (!isResumableRunState(state)) return invalidRequest("resume_state_invalid", `Subagent ${id} cannot resume while ${state}.`);
  // A finished run respawns from its session file only after its last process is gone.
  if (isTerminalRunState(state) && (record.process !== undefined || record.cleanupState.disposition !== "confirmed"))
    return invalidRequest(
      "resume_cleanup_unsettled",
      withGuidanceClause(`Subagent ${id} cleanup is not confirmed`, "inspect it with agent_read before resuming."),
    );
  if (!hasCompletionGenerationCapacity(record))
    return invalidRequest(
      "report_delivery_backlog",
      `Subagent ${id} has ${record.completionGenerations.size} unresolved outcome generations; wait for parent delivery or claim the latest outcome before resuming.`,
    );
  return undefined;
};

/** An agent message that resumes a run; only its ancestors and main may send one. */
export interface AgentMessageResume {
  /** The framed message, validated before framing, that becomes the next assignment. */
  readonly prompt: string;
  /** Records the message in the run's session events, in place of the parent's resume notice. */
  readonly recordNoticeLocked: (record: Pick<State.RunRecord, "messageLocked">, now: number) => void;
}

export type ResumeOutcome = Readonly<{ view: SubagentRunView; superseded: boolean }>;

type ClaimedResume = Readonly<{ record: State.RunRecord; needsRespawn: boolean; attemptToken: string }>;

interface RunResumeDependencies extends RunStartup, State.RunOwner, Pick<State.RunAccess, "requireRecord"> {
  readonly currentNesting: Effect.Effect<SubagentNestingPolicy>;
  readonly assignment: RunAssignment;
  readonly settlement: Pick<RunSettlement, "settle" | "failRun">;
  readonly closeRecordScope: RunRecordCleanup["closeRecordScope"];
  readonly workspaces: Pick<RunWorkspaceControl, "invalidateForResume" | "heldLaunchSlots">;
}

export function resumeOperations(dependencies: RunResumeDependencies) {
  const { records, writerPools, withLock, publish, requireRecord, assignment, settlement, closeRecordScope, workspaces } = dependencies;
  const locked = State.runLock(withLock);

  const waitForRunCleanup = Effect.fn("SubagentResume.waitForRunCleanup")(
    function* (id: string) {
      const cleanupSettlement = yield* dependencies
        .afterReport(id)
        .use(Effect.map(requireRecord(id), (record) => (State.isCleanupOwed(record) ? record.cleanupSettlement : undefined)));
      if (cleanupSettlement && (yield* Deferred.await(cleanupSettlement)) !== "confirmed")
        return yield* processError(
          "resume",
          "cleanup_unconfirmed",
          `Subagent ${id} cleanup could not be confirmed; resume remains blocked for this session.`,
          unconfirmedCleanup,
        );
      return undefined;
    },
    (effect, id) =>
      Effect.timeoutOrElse(effect, {
        duration: "10 seconds",
        orElse: () =>
          Effect.fail(
            processError(
              "resume",
              "cleanup_timeout",
              withGuidanceClause(`Subagent ${id} cleanup did not finish within 10 seconds`, "inspect it with agent_read before retrying resume."),
            ),
          ),
      }),
  );

  const settlePendingInitialization = (record: State.RunRecord, pending: State.PendingInitializationSettlement) =>
    pending.state === "failed"
      ? settlement.failRun(record, pending.error ?? "Subagent failed while resuming.")
      : settlement.settle(record, pending.state, pending.error);

  const commitResume = Effect.fn("SubagentResume.commitResume")(
    function* (
      id: string,
      claimed: ClaimedResume,
      prompt: string,
      agentMessage: AgentMessageResume | undefined,
    ): Effect.fn.Return<ResumeOutcome, SubagentError> {
      const record = claimed.record;
      if (claimed.needsRespawn) {
        yield* locked.gen(function* () {
          if (
            record.assignment.attemptToken !== claimed.attemptToken ||
            record.stoppedByParent ||
            record.view.state !== "starting" ||
            record.process !== undefined
          )
            return yield* invalidRequest("resume_cancelled", `Subagent ${id} stopped before its session could be restored.`);
          record.writerPool = record.canonicalWriterCwd ? yield* writerPools.joinLocked(record.canonicalWriterCwd, record.view.id) : undefined;
          record.installScopeLocked();
          yield* publish;
          return undefined;
        });
        const state = yield* dependencies.initializeProcess(record);
        const committed = yield* dependencies.commitView(record, () => {
          if (record.view.state !== "starting" || record.assignment.attemptToken !== claimed.attemptToken || record.stoppedByParent) return undefined;
          return record.initializeLocked(state);
        });
        if (committed)
          return yield* settlePendingInitialization(record, committed).pipe(
            Effect.tap(() => (committed.state === "failed" ? closeRecordScope(record) : Effect.void)),
            Effect.map((view) => ({ view, superseded: false })),
          );
      }
      const issued = yield* assignment.submitPrompt(record, prompt, "resume", claimed.attemptToken);
      const now = yield* Clock.currentTimeMillis;
      const outcome = yield* dependencies.commitView(record, () => {
        const superseded = record.assignment.attemptToken !== claimed.attemptToken;
        // Confirmed delivery belongs to the two runs and their watches, not to the current assignment.
        if (agentMessage) agentMessage.recordNoticeLocked(record, now);
        else if (!superseded && !isTerminalRunState(issued.state)) record.userNoticeLocked("Resume", prompt, now);
        return { view: State.snapshotRun(record), superseded };
      });
      if (!outcome) return yield* invalidRequest("resume_cancelled", `Subagent ${id} was evicted during resume.`);
      if (outcome.superseded) return outcome;
      const { view } = outcome;
      if (view.state === "starting" || view.state === "stopping")
        return yield* SubagentProcessError.make({ operation: "resume", message: view.error ?? `Subagent ${id} stopped before resume completed.` });
      yield* dependencies.sendPeerNotices;
      return outcome;
    },
    (effect, _id, claimed) =>
      Effect.tapError(effect, (error) =>
        locked
          .sync(() => {
            const { record } = claimed;
            if (record.assignment.attemptToken !== claimed.attemptToken) return undefined;
            const uncertain = isOutcomeUncertain(error, "resume");
            // A pause can expose this same handle for reuse. Reserve cleanup before letting another resume in.
            if (!uncertain) State.beginCleanup(record);
            return { uncertain, pending: State.completeRunInitialization(record), epoch: record.assignment.epoch, scope: record.scope };
          })
          .pipe(
            Effect.flatMap((current) => {
              if (!current) return Effect.void;
              const { pending, epoch, scope } = current;
              if (!current.uncertain)
                return settlement.failRun(claimed.record, errorText(error), undefined, epoch).pipe(Effect.andThen(closeRecordScope(claimed.record, scope)));
              return pending
                ? settlePendingInitialization(claimed.record, pending)
                : assignment.retainUncertainAssignment(claimed.record, claimed.attemptToken, errorText(error));
            }),
            Effect.asVoid,
          ),
      ),
  );

  const resume = Effect.fn("SubagentResume.resume")(function* (
    id: string,
    message?: string,
    expected?: SubagentControlExpectation,
    agentMessage?: AgentMessageResume,
  ): Effect.fn.Return<ResumeOutcome, SubagentError> {
    yield* waitForRunCleanup(id);
    const candidate = yield* withLock(
      Effect.map(requireRecord(id), (record) => ({
        record,
        assignment: record.assignment,
        process: record.process,
        cwd: record.launch.cwd,
        validateCwd: record.view.writeIntent === "writer" && record.process === undefined && isResumableRunState(record.view.state),
      })),
    );
    const currentCwd = candidate.validateCwd ? yield* canonicalizeWriterCwd(dependencies.writerLeases, candidate.cwd) : undefined;
    const prompt =
      agentMessage?.prompt ??
      (message !== undefined && Str.trim(message) ? yield* validateMessageText(message) : "Continue the assigned task from the current session state.");
    return yield* runSessionOwned(
      dependencies.ownerScope,
      withLock,
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const selected = yield* requireRecord(id);
        yield* requireControlExpectation(selected, expected);
        if (
          selected !== candidate.record ||
          selected.assignment !== candidate.assignment ||
          selected.process !== candidate.process ||
          selected.launch.cwd !== candidate.cwd
        )
          return yield* invalidRequest("resume_state_invalid", `Subagent ${id} changed while resume was being prepared.`);
        const stateFailure = resumeStateError(selected);
        if (stateFailure) return yield* stateFailure;
        if (selected.subtreeStopClaims > 0) {
          const reason = withGuidanceClause(`Agent ${id} is being stopped with its subtree`, "send again once the stop finishes.");
          return yield* agentMessage ? agentMessageRefusal("agent_unavailable", reason) : invalidRequest("resume_state_invalid", reason);
        }
        const needsRespawn = selected.process === undefined;
        if (needsRespawn && !selected.launch.resumeToken)
          return yield* invalidRequest(
            "backend_resume_unavailable",
            `Subagent ${selected.view.id} cannot resume because its backend did not provide continuation state. Start a new run instead.`,
          );
        // Ownership first: a revision successor in this workspace would otherwise surface as a
        // transient writer conflict.
        const invalidateWorkspace = yield* workspaces.invalidateForResume(selected);
        if (selected.view.writeIntent === "writer") {
          const canonicalCwd = selected.canonicalWriterCwd;
          if (!canonicalCwd)
            return yield* invalidRequest("writer_cwd_canonicalization_missing", `Subagent ${id} has no canonical writer cwd ownership evidence.`);
          if (needsRespawn && !matchesWriterCwd(currentCwd, canonicalCwd))
            return yield* invalidRequest("writer_cwd_identity_changed", `Subagent ${id} cannot resume because its writer directory identity changed.`);
          const writerFailure = writerConflictError(records, writerPools, canonicalCwd, selected);
          if (writerFailure) return yield* writerFailure;
        }
        if (needsRespawn) {
          const parentRunId = selected.view.parentRunId ?? SUBAGENT_ROOT_RUN_ID;
          const capacityFailure = capacityError(records, parentRunId, yield* dependencies.currentNesting, selected, workspaces.heldLaunchSlots(parentRunId));
          if (capacityFailure) return yield* capacityFailure;
        }
        const attemptToken = dependencies.allocateAssignmentAttemptToken();
        // An explicit resume supersedes an earlier stop or failure of this run.
        selected.beginAssignmentLocked(attemptToken, now, needsRespawn);
        dependencies.delivery.discardQuestionLocked(selected.view.id);
        invalidateWorkspace();
        yield* publish;
        return { record: selected, needsRespawn, attemptToken };
      }),
      (claimed) => commitResume(id, claimed, prompt, agentMessage),
    );
  });

  return { resume };
}
