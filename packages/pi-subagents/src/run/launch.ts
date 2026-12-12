import { retireRunUsageLocked } from "./session-usage.ts";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import { firstLineMessage } from "pi-cosmic-core/message-text";
import type { BackendDriver } from "../backend/model.ts";
import { skippedCandidateRoute, type SkippedProfileCandidate } from "../profiles/model.ts";
import { DEFAULT_SUBAGENT_NESTING_POLICY } from "../config/schema.ts";
import { canonicalizeWriterCwd, capacityError, writerConflictError } from "./admission.ts";
import { holdStartFailureLocked, releaseUnlessStartFailedLocked, type StartFailureHold } from "./completion.ts";
import { peerNoticeText } from "./coordination.ts";
import { taskPrompt } from "./tool-policy.ts";
import * as Errors from "./errors.ts";
import * as Routing from "./candidate-fallback.ts";
import * as State from "./internal.ts";
import { MAX_RETAINED_RUNS } from "./limits.ts";
import { samePiModel } from "./model-catalog.ts";
import * as Runs from "./model.ts";
import type { RunAssignment } from "./assignment.ts";
import type { identityAllocators } from "./identity.ts";
import type { RunNotificationDelivery } from "./notification-delivery.ts";
import type { RunProcessInitializer } from "./process-lifecycle.ts";
import type { WriterPoolLookup, WriterPools } from "./writer-pool.ts";
import type { RunRecordCleanup } from "./record-cleanup.ts";
import { cleanupFailureDiagnostic } from "./cleanup-diagnostic.ts";
import type { RunSettlement } from "./settlement.ts";
import { MAX_ERROR_CHARS, sanitizeDiagnosticText, sanitizeName } from "./state.ts";
import { foldRunWarnings, foldUserRunWarnings } from "./warnings.ts";
import type { RunWorkspaceControl } from "./workspace-control.ts";
import * as Records from "./launch-records.ts";

const failedStartRecoveries = new WeakMap<Errors.SubagentError, Runs.FailedStartRecovery>();

export const getFailedStartRecovery = (error: Errors.SubagentError): Runs.FailedStartRecovery | undefined => failedStartRecoveries.get(error);

/** The candidate a failed start's admitted run last tried, which a fallback may have changed. */
type FailedStartRoute = Pick<Runs.SubagentRunView, "model" | "effort" | "openaiFastMode" | "selection">;

const failedStartRoutes = new WeakMap<Errors.SubagentError, FailedStartRoute>();

export const getFailedStartRoute = (error: Errors.SubagentError): FailedStartRoute | undefined => failedStartRoutes.get(error);

// A run's error says what failed, never a rendered cause, whose stack frames and dependency paths
// would reach its card, previews, and failure file. A defect keeps its message's first line.
const startFailureMessage = (cause: Cause.Cause<Errors.SubagentError>): string =>
  Option.match(Cause.findErrorOption(cause), {
    onSome: (error) => error.message,
    onNone: () => {
      const defect = Result.getOrUndefined(Cause.findDefect(cause));
      const line = firstLineMessage(Predicate.hasProperty(defect, "message") && Predicate.isString(defect.message) ? defect.message : "", "");
      return line ? `Subagent startup failed unexpectedly: ${line}.` : "Subagent startup failed unexpectedly.";
    },
  });

interface RunLaunchDependencies extends Pick<
  State.RunContext,
  "writerLeases" | "withLock" | "publish" | "allocateAssignmentAttemptToken" | "sendPeerNotices" | "sessionUsage"
> {
  readonly writerPools: WriterPoolLookup & Pick<WriterPools, "joinLocked">;
  readonly driver: BackendDriver;
  readonly records: Map<string, State.RunRecord>;
  readonly delivery: RunNotificationDelivery;
  readonly isClosed: () => boolean;
  readonly allocateRunIdentity: ReturnType<typeof identityAllocators>["allocateRunIdentity"];
  readonly cleanup: RunRecordCleanup;
  readonly settle: RunSettlement["settle"];
  readonly submitPrompt: RunAssignment["submitPrompt"];
  readonly initializeProcess: RunProcessInitializer;
  readonly workspaces: Pick<RunWorkspaceControl, "bind" | "heldLaunchSlots">;
}

const runtimeClosedError = () => Errors.SubagentRuntimeClosedError.make({ message: "The subagent session runtime is closed." });

export function launchOperations(dependencies: RunLaunchDependencies) {
  const {
    driver,
    writerLeases,
    records,
    writerPools,
    withLock,
    publish,
    delivery,
    isClosed,
    allocateRunIdentity,
    allocateAssignmentAttemptToken,
    cleanup,
    settle,
    submitPrompt,
    initializeProcess,
    sendPeerNotices,
    workspaces,
    sessionUsage,
  } = dependencies;
  const locked = State.runLock(withLock);

  const parentLocked = Effect.fn("SubagentLaunch.parentLocked")(function* (request: Runs.StartSubagentRequest, scriptedRoot: boolean) {
    // Script-origin subtrees and read-only runs start only read-only subagents.
    if (request.writeIntent === "writer") {
      if (Records.scriptOriginForStart(records, request, scriptedRoot)) return yield* Records.scriptedWriterAdmissionError();
      const caller = request.parentRunId === undefined ? undefined : records.get(request.parentRunId);
      if (caller && caller.view.writeIntent !== "writer") return yield* Records.readOnlyParentWriterAdmissionError();
    }
    const parentRunId = request.parentRunId ?? Runs.SUBAGENT_ROOT_RUN_ID;
    const { maxDepth } = request.nestingPolicy ?? DEFAULT_SUBAGENT_NESTING_POLICY;
    const parent = parentRunId === Runs.SUBAGENT_ROOT_RUN_ID ? undefined : records.get(parentRunId);
    if (parentRunId !== Runs.SUBAGENT_ROOT_RUN_ID && !parent)
      return yield* Errors.invalidRequest("parent_run_not_found", `Subagent parent ${parentRunId} is no longer registered.`);
    if (parent && (parent.stoppedByParent || !Runs.isActiveRunState(parent.view.state)))
      return yield* Errors.invalidRequest("parent_run_disconnected", `Subagent parent ${parentRunId} is not connected and cannot spawn a child.`);
    const parentDepth = parent?.view.depth ?? 0;
    if (parentDepth >= maxDepth)
      return yield* Errors.invalidRequest(
        "nesting_depth_limit",
        `Subagent nesting depth reached (${maxDepth}); ${parentRunId} cannot spawn another Pi run node.`,
      );
    return parent;
  });

  // Writers check what admission will refuse before canonicalizing a cwd or acquiring a
  // workspace; admission repeats every check under the same lock.
  const validate = (request: Runs.StartSubagentRequest, scriptedRoot = false) =>
    Records.validateStartRequest(request).pipe(
      Effect.tap(() => (request.writeIntent === "writer" ? withLock(parentLocked(request, scriptedRoot).pipe(Effect.asVoid)) : Effect.void)),
    );

  const start = (
    request: Runs.StartSubagentRequest,
    scriptedRoot = false,
    hold?: StartFailureHold,
  ): Effect.Effect<Runs.SubagentRunView, Errors.SubagentError> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        yield* validate(request, scriptedRoot);
        const parentRunId = request.parentRunId ?? Runs.SUBAGENT_ROOT_RUN_ID;
        const nestingPolicy = request.nestingPolicy ?? DEFAULT_SUBAGENT_NESTING_POLICY;
        const canonicalWriterCwd = request.writeIntent === "writer" ? yield* restore(canonicalizeWriterCwd(writerLeases, request.cwd)) : undefined;
        if (
          request.workspace &&
          (request.workspace.writerCwd === undefined ||
            canonicalWriterCwd?.filesystemIdentity !== request.workspace.writerCwd.filesystemIdentity ||
            canonicalWriterCwd.digest !== request.workspace.writerCwd.digest)
        )
          return yield* Errors.invalidRequest(
            "writer_cwd_identity_changed",
            "The workspace writer directory no longer matches its original lease identity; startup was denied.",
          );
        const cwd = canonicalWriterCwd?.path ?? request.cwd;
        yield* restore(driver.preflight(request.model));
        const requestedName = sanitizeName(request.name ?? "");
        const now = yield* Clock.currentTimeMillis;
        const clearEvictionClaim = (candidate: State.RunRecord) =>
          locked.sync(() => {
            if (records.get(candidate.view.id) === candidate) candidate.evictionClaim = undefined;
          });

        const checkAdmissionLocked = Effect.fn("SubagentLaunch.checkAdmissionLocked")(function* (ownReservation?: State.RunRecord) {
          const parent = yield* parentLocked(request, scriptedRoot);
          const failure =
            capacityError(records, parentRunId, nestingPolicy, ownReservation, workspaces.heldLaunchSlots(parentRunId, request)) ??
            (canonicalWriterCwd && writerConflictError(records, writerPools, canonicalWriterCwd, ownReservation));
          if (failure) return yield* failure;
          return parent;
        });

        const admitLocked = Effect.fn("SubagentLaunch.admitLocked")(function* (evicted: State.RunRecord | undefined, parent: State.RunRecord | undefined) {
          if (evicted) {
            evicted.evictionClaim = undefined;
            retireRunUsageLocked(sessionUsage, evicted);
            records.delete(evicted.view.id);
            delivery.discardQuestionLocked(evicted.view.id);
          }
          const { id, name } = allocateRunIdentity(requestedName, (candidate) => records.has(candidate));
          const attemptToken = allocateAssignmentAttemptToken();
          const writerPool = canonicalWriterCwd ? yield* writerPools.joinLocked(canonicalWriterCwd, id) : undefined;
          const plan: Records.LaunchPlan = { request, parentRunId, cwd, depth: Records.childDepth(parent) };
          const record: State.RunRecord = {
            scriptOrigin: Records.scriptOriginForStart(records, request, scriptedRoot),
            view: Records.initialRunView(plan, id, now),
            ...State.freshScope(),
            driver,
            launch: Records.backendLaunchRequest(plan, { id, name }),
            activeTools: new Map(),
            pauseRequested: false,
            stoppedByParent: false,
            runStateReclaimState: "pending",
            ...(canonicalWriterCwd && { canonicalWriterCwd, writerPool }),
            initialization: { settled: Deferred.makeUnsafe<void>() },
            notificationGeneration: 0,
            completionGeneration: 0,
            warningSlots: {},
            completionGenerations: new Map(),
            completionClaims: new Map(),
            assignment: { epoch: 1, phase: "preparing", attemptToken, startedObserved: false, outcomeUncertain: false, pendingRunSettled: false },
            nextAssignmentEpoch: 2,
          };
          records.set(id, record);
          workspaces.bind(request, record);
          yield* publish;
          return record;
        });
        const attempt = yield* locked.gen(function* () {
          if (isClosed()) return yield* runtimeClosedError();
          const parent = yield* checkAdmissionLocked();
          const history = Arr.filter([...records.values()], (record) => Runs.isTerminalRunState(record.view.state));
          const candidate =
            history.length < MAX_RETAINED_RUNS
              ? undefined
              : Arr.sort(
                  Arr.filter(
                    history,
                    (record) => Records.isEvictionEligible(records, record) && record.evictionClaim === undefined && record.runStateReclaimState !== "running",
                  ),
                  Order.mapInput(Order.Number, (record: State.RunRecord) => record.view.endedAt ?? record.view.startedAt),
                )[0];
          if (candidate && candidate.runStateReclaimState !== "reclaimed") {
            candidate.evictionClaim = { parentRunId };
            workspaces.bind(request);
            return { candidate };
          }
          return { record: yield* admitLocked(candidate, parent) };
        });
        const admitReclaimed = (candidate: State.RunRecord): Effect.Effect<State.RunRecord, Errors.SubagentError> =>
          locked.gen(function* () {
            if (isClosed()) return yield* runtimeClosedError();
            const stillOwned =
              records.get(candidate.view.id) === candidate &&
              candidate.evictionClaim !== undefined &&
              candidate.runStateReclaimState === "reclaimed" &&
              Records.isEvictionEligible(records, candidate);
            if (!stillOwned)
              return yield* Errors.SubagentHistoryCapacityError.make({
                limit: MAX_RETAINED_RUNS,
                code: "history_outbox_capacity",
                ...Errors.failureFields(
                  Errors.withGuidanceClause(
                    "Subagent history eviction ownership changed before admission completed",
                    "retry the start after inspecting current run state.",
                  ),
                ),
              });
            return yield* admitLocked(candidate, yield* checkAdmissionLocked(candidate));
          });
        const reserved =
          attempt.record ??
          (yield* cleanup.reclaimRecordRunState(attempt.candidate).pipe(
            Effect.andThen(admitReclaimed(attempt.candidate)),
            Effect.onError((cause) =>
              cleanup
                .retainCleanupQuarantine(attempt.candidate, attempt.candidate.scope, cleanupFailureDiagnostic("backend-scope", cause))
                .pipe(Effect.andThen(clearEvictionClaim(attempt.candidate))),
            ),
          ));
        const peerNotice = peerNoticeText(records, reserved.view.id);
        const startCancelled = () => Errors.invalidRequest("start_cancelled", `Subagent ${reserved.view.id} was stopped during startup.`);
        const initialize = Effect.fn("SubagentLaunch.initialize")(function* (candidate: Runs.StartSubagentRequest) {
          const state = yield* initializeProcess(reserved);
          yield* Effect.yieldNow;
          if (state.model !== undefined && !samePiModel(state.model, candidate.model))
            return yield* Errors.invalidRequest("pi_model_mismatch", `Pi selected model ${state.model} instead of required model ${candidate.model}.`);
          if (candidate.effortWasExplicit && state.effort !== candidate.effort)
            return yield* Errors.invalidRequest(
              "pi_effort_unsupported",
              `Model ${candidate.model} does not support requested effort ${candidate.effort}; effective level was ${state.effort}.`,
            );
          const startedAt = yield* Clock.currentTimeMillis;
          const pending = yield* locked.gen(function* () {
            if (State.isStopClaimedRunRecord(reserved)) return yield* startCancelled();
            const pendingSettlement = State.commitRunInitialization(reserved, state);
            reserved.view = { ...reserved.view, lastActivityAt: startedAt };
            yield* publish;
            return pendingSettlement;
          });
          if (pending) {
            if (pending.state === "failed")
              return yield* Errors.processError("start", "start_failed_before_prompt", pending.error ?? "Subagent failed during startup.");
            return yield* settle(reserved, pending.state, pending.error);
          }
          const attemptToken = yield* locked.gen(function* () {
            if (reserved.assignment.phase !== "preparing" || reserved.view.state !== "starting")
              return yield* Errors.invalidRequest("start_cancelled", `Subagent ${reserved.view.id} changed state before its task could be issued.`);
            // The task is issued from here on, so no other candidate may take the run.
            reserved.assignment.phase = "issuing";
            return reserved.assignment.attemptToken;
          });
          const issued = yield* submitPrompt(reserved, taskPrompt(candidate, peerNotice), "start", attemptToken);
          yield* sendPeerNotices;
          return issued;
        });

        // Each candidate this launch started on that failed, in order.
        const tried: SkippedProfileCandidate[] = [];
        // Once the launch moved past a candidate or stopped trying, its final failure names every
        // one it tried and why it stopped; an attempt's own failure is the last of them.
        const failedStart = (error: Errors.SubagentError, fromAttempt: boolean, stop?: Routing.FallbackStop) =>
          Effect.fail(tried.length > (fromAttempt ? 1 : 0) || stop ? Routing.candidateFallbackFailure(error, tried, stop) : error);
        // A stop, runtime shutdown, or issued task ends the chain before each step.
        const preparingLocked = Effect.fn("SubagentLaunch.preparingLocked")(function* () {
          if (isClosed()) return yield* runtimeClosedError();
          if (reserved.stoppedByParent || reserved.view.state !== "starting" || reserved.assignment.phase !== "preparing") return yield* startCancelled();
          return undefined;
        });
        const stillPreparing = withLock(preparingLocked()).pipe(Effect.catch((error) => failedStart(error, false)));
        /** Ends the chain with the attempt's failure, naming why and recording it on the run. */
        const stopFallback = Effect.fn("SubagentLaunch.stopFallback")(function* (
          lastError: Errors.SubagentError,
          stop: Routing.FallbackStop,
          hint: {
            readonly skippedCandidates?: ReadonlyArray<SkippedProfileCandidate> | undefined;
            readonly nextCandidate: Runs.SubagentNextCandidate | "keep";
          },
        ) {
          const stoppedAt = yield* Clock.currentTimeMillis;
          yield* locked.gen(function* () {
            Routing.stopFallbackLocked(reserved, { stop, failed: tried, ...hint, now: stoppedAt });
            yield* publish;
          });
          return yield* failedStart(lastError, true, stop);
        });
        const stopWithCause = (lastError: Errors.SubagentError, failure: Errors.SubagentError) =>
          stopFallback(lastError, { code: Errors.subagentErrorCode(failure), reason: failure.message }, { nextCandidate: "keep" });
        const startOn = (candidate: Runs.StartSubagentRequest): Effect.Effect<Runs.SubagentRunView, Errors.SubagentError> =>
          restore(initialize(candidate)).pipe(Effect.catch((error) => fallBackFrom(candidate, error)));
        const fallBackFrom = Effect.fn("SubagentLaunch.fallBackFrom")(function* (candidate: Runs.StartSubagentRequest, error: Errors.SubagentError) {
          const { failure, fallBack } = yield* locked.sync(() => Routing.candidateStartupFailureLocked(reserved, candidate, error));
          tried.push(failure);
          const routeFallback = candidate.routeFallback;
          if (!fallBack || !routeFallback) return yield* failedStart(error, true);
          // The failed candidate's processes are gone before another candidate takes the run,
          // which keeps its writer-pool membership so a writer's lease never lapses.
          yield* cleanup.closeCandidateScope(reserved);
          const handedOver = yield* locked.sync(() => reserved.writerPoolHandover === reserved.scope);
          if (!handedOver) return yield* failedStart(error, true);
          // So is its private state, which the next candidate's backend may not know how to reclaim.
          const reclaimed = yield* cleanup.reclaimCandidateRunState(reserved).pipe(Effect.result);
          if (Result.isFailure(reclaimed)) return yield* stopWithCause(error, reclaimed.failure);
          return yield* moveOn(candidate, failure, routeFallback, error);
        });
        const moveOn = Effect.fn("SubagentLaunch.moveOn")(function* (
          from: Runs.StartSubagentRequest,
          failed: SkippedProfileCandidate,
          routeFallback: Runs.RouteFallback,
          lastError: Errors.SubagentError,
        ): Effect.fn.Return<Runs.SubagentRunView, Errors.SubagentError> {
          yield* stillPreparing;
          const step = yield* restore(routeFallback({ selection: from.selection ?? reserved.view.selection, failed })).pipe(Effect.result);
          if (Result.isFailure(step)) return yield* stopWithCause(lastError, step.failure);
          const { skippedCandidates, next: candidate } = step.success;
          if (!candidate) {
            yield* locked.gen(function* () {
              Routing.exhaustRouteLocked(reserved, skippedCandidates);
              yield* publish;
            });
            return yield* failedStart(lastError, true);
          }
          const next = Runs.onStartCandidate(from, candidate);
          // Admission and workspace ownership hold for the launch's write intent only.
          if (next.writeIntent !== request.writeIntent)
            return yield* stopFallback(
              lastError,
              {
                code: "fallback_write_intent_changed",
                reason: `The next candidate, ${next.model}, runs ${next.writeIntent}, but this run was admitted ${request.writeIntent}.`,
              },
              // That candidate is still the route's next one for a new run.
              { skippedCandidates, nextCandidate: Runs.selectedRouteCandidate(candidate.routeContinuation) },
            );
          yield* stillPreparing;
          const prepared = yield* restore(driver.preflight(next.model)).pipe(Effect.result);
          if (Result.isFailure(prepared)) {
            const skipped: SkippedProfileCandidate = {
              ...(candidate.selection.candidateIndex !== undefined && { candidateIndex: candidate.selection.candidateIndex }),
              candidate: skippedCandidateRoute(next),
              code: Errors.subagentErrorCode(prepared.failure),
              reason: prepared.failure.message,
            };
            // Like a planning skip, a candidate that fails preflight here passes to the one after it.
            return yield* moveOn(next, skipped, routeFallback, lastError);
          }
          const retargetedAt = yield* Clock.currentTimeMillis;
          yield* locked
            .gen(function* () {
              yield* preparingLocked();
              // Another close of the failed candidate's scope ended its handover.
              if (reserved.writerPoolHandover !== reserved.scope) return yield* startCancelled();
              const parent = yield* checkAdmissionLocked(reserved);
              Routing.retargetRunLocked(reserved, { request: next, parentRunId, cwd, depth: Records.childDepth(parent) }, tried, retargetedAt);
              yield* publish;
              return undefined;
            })
            .pipe(Effect.catch((failure) => failedStart(failure, false)));
          return yield* startOn(next);
        });

        return yield* startOn(request).pipe(
          Effect.onError((cause) =>
            Effect.gen(function* () {
              const interruptedOnly = Cause.hasInterruptsOnly(cause);
              // The caller gets this failure as its start result, so a hold keeps its outcome
              // from also reaching a notice or an await.
              const heldGeneration = yield* locked.sync(() => {
                State.completeRunInitialization(reserved);
                return hold && !interruptedOnly ? holdStartFailureLocked(hold, reserved) : undefined;
              });
              yield* cleanup.markCleanupPending(reserved);
              if (!reserved.stoppedByParent) {
                if (interruptedOnly) yield* settle(reserved, "stopped");
                else yield* settle(reserved, "failed", sanitizeDiagnosticText(startFailureMessage(cause), MAX_ERROR_CHARS));
              }
              if (hold && heldGeneration !== undefined)
                yield* locked.sync(() => {
                  if (releaseUnlessStartFailedLocked(hold, reserved, heldGeneration)) delivery.wakeCompletionLocked();
                });
              yield* cleanup.closeRecordScope(reserved);
            }),
          ),
          // The start result carries what the run's notice would, since its hold may replace it.
          Effect.tapError((error) =>
            locked.sync(() => {
              const nextCandidate = Runs.failedRunNextCandidate(reserved.view);
              const failureFile = reserved.view.errorArchive;
              const warning = foldRunWarnings(reserved.warningSlots);
              const userWarning = foldUserRunWarnings(reserved.warningSlots);
              const { model, effort, openaiFastMode, selection } = reserved.view;
              failedStartRoutes.set(error, { model, effort, openaiFastMode, selection });
              failedStartRecoveries.set(error, {
                runId: reserved.view.id,
                cleanupDisposition: reserved.cleanupDisposition === "none" ? "pending" : reserved.cleanupDisposition,
                ...(nextCandidate && { nextCandidate }),
                ...(failureFile && { failureFile }),
                ...(warning && warning !== reserved.view.error && { warning, ...(userWarning !== warning && userWarning && { userWarning }) }),
              });
            }),
          ),
        );
      }),
    );

  return { validate, start };
}
