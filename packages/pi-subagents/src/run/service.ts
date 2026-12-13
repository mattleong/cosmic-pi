import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { RunRegistry, type RegistryOptions } from "./registry.ts";
import type { BackendProxyRequest, BackendProxyResult } from "../backend/model.ts";
import { SubagentBackendRegistry } from "../backend/service.ts";
import { SubagentProfileService } from "../profiles/service.ts";
import type { SubagentNotification, SubagentNotificationDelivery } from "../completions/protocol.ts";
import type { ChildWarningLogContract } from "../boundary/child-warning-log.ts";
import type { ReportArchive } from "../completions/archive.ts";
import type { SubagentError, SubagentRuntimeClosedError } from "./errors.ts";
import { capacityUse, type CapacityUse } from "./admission.ts";
import { agentMessageOperations } from "../messaging/operations.ts";
import type { AgentMainCapabilities } from "../messaging/policy.ts";
import { assignmentOperations } from "./assignment.ts";
import { completionObservationOperations } from "../completions/observations.ts";
import { controlOperations } from "./control.ts";
import { backendEventHandler } from "./events.ts";
import { launchOperations } from "./launch.ts";
import { agentMessageWatches } from "../messaging/watches.ts";
import { notificationDelivery } from "../completions/delivery.ts";
import { notificationHandoff } from "../completions/handoff.ts";
import { processControlOperations, processInitializer } from "./process-lifecycle.ts";
import { recordCleanup } from "./record-cleanup.ts";
import { resumeOperations } from "./resume.ts";
import { settlementOperations } from "./settlement.ts";
import type * as Runs from "./model.ts";
import { closeRunsLeafFirst } from "./shutdown.ts";
import { notificationRouter } from "../completions/routing.ts";
import { parentDrainAwaiter } from "./parent-drain.ts";
import { sessionStartOperations } from "./session-starts.ts";
import { subtreeStopper } from "./subtree-stop.ts";
import { transcriptOperations } from "./transcript.ts";
import { turnInputGates } from "./turn-input.ts";
import { visibilityOperations } from "./visibility.ts";
import { proxyExecutionHandler } from "./proxy-execution.ts";
import { writerSpawnPreparation } from "./writer-preparation.ts";
import { workspaceControl, type WorkspaceCoordinatorContract } from "./workspace-control.ts";
import { WorkspaceService } from "../workspace/service.ts";
import type { SubagentNestingPolicy, WorktreeCreateSetup, WriterWorkspaceMode } from "../config/schema.ts";

export interface SubagentServiceOptions extends RegistryOptions {
  readonly writerWorkspaceMode?: WriterWorkspaceMode;
  /** Run in order in every new worker and prepared tree before it is used. */
  readonly worktreeCreate?: WorktreeCreateSetup | undefined;
  readonly workspaceOwnerId?: string;
  readonly workspaceSourceCwd?: string;
  readonly notify?: (notification: SubagentNotification) => SubagentNotificationDelivery | undefined | void;
  /** Records a confirmed reply in the owning Pi conversation, never its text. */
  readonly recordQuestionAnswer?: ((questionId: string) => void) | undefined;
  /** Saves each completed report in full at settlement; the session's private report archive. */
  readonly archiveReport?: ReportArchive | undefined;
  /** Keeps each delivered child warning in the durable warning record. */
  readonly recordChildWarning?: ChildWarningLogContract["record"] | undefined;
  /** Reaches the root session's main agent for `agent_*` messages; without it `main` is unavailable. */
  readonly agentMain?: AgentMainCapabilities | undefined;
  readonly proxyHandler?:
    | ((
        service: SubagentServiceContract,
        callerRunId: string,
        request: BackendProxyRequest,
      ) => Effect.Effect<BackendProxyResult, SubagentError, SubagentProfileService | SubagentBackendRegistry>)
    | undefined;
}

export type SubagentAwaitUntil = "all_finished" | "any_finished";

type SubagentCompletionReceipt = Readonly<{ id: string; generation: number; claimToken: string }>;

export type SubagentRunObservation = Readonly<{ run: Runs.SubagentRunView; completionReceipt?: SubagentCompletionReceipt | undefined }>;

/** The operations that start runs, bound to one `withStartFailureHold` call. */
export type SubagentHeldStarts = Pick<SubagentServiceContract, "startSessionOwned" | "startScriptSessionOwned" | "startSessionOwnedFrom" | "workspaceRevise">;

type AgentMessages = ReturnType<typeof agentMessageOperations>;
type Observations = ReturnType<typeof completionObservationOperations>;
type Controls = ReturnType<typeof controlOperations>;

export interface SubagentServiceContract
  extends WorkspaceCoordinatorContract, Readonly<ReturnType<typeof visibilityOperations>>, Readonly<ReturnType<typeof transcriptOperations>> {
  readonly start: (request: Runs.StartSubagentRequest) => Effect.Effect<Runs.SubagentRunView, SubagentError>;
  readonly startSessionOwned: SubagentServiceContract["start"];
  readonly startScriptSessionOwned: SubagentServiceContract["start"];
  readonly startSessionOwnedFrom: (callerRunId: string, request: Runs.StartSubagentRequest) => Effect.Effect<Runs.SubagentRunView, SubagentError>;
  /**
   * Runs `use` with starts whose failures after admission it reports itself: such a failure returns to `use` while its outcome stays claimed, so no notice or
   * await repeats it. A successful `use` reported every one, so their outcomes are consumed; any other exit releases them to their notices, and a run that
   * fails after `use` ended is never held.
   */
  readonly withStartFailureHold: <A, E, R>(use: (starts: SubagentHeldStarts) => Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly captureLaunchParent: (runId: string, nativeContext?: Runs.SubagentParentContext) => Effect.Effect<Runs.SubagentLaunchParent, SubagentError>;
  /** The slots `parentRunId`'s direct children and the whole tree hold now, with `nesting`'s limits. */
  readonly capacityUse: (parentRunId: string, nesting: SubagentNestingPolicy) => Effect.Effect<CapacityUse>;
  readonly withAwaitTerminalObservations: Observations["withAwaitTerminalObservations"];
  readonly consumeCompletions: Observations["consumeCompletions"];
  /**
   * The user's message from Activity, through the agent-message delivery: it answers the target's pending question or steers its running turn as bare text, and
   * never resumes it.
   */
  readonly send: AgentMessages["sendFromUser"];
  readonly interrupt: Controls["interrupt"];
  readonly resume: (id: string, message?: string, expected?: Runs.SubagentControlExpectation) => Effect.Effect<Runs.SubagentRunView, SubagentError>;
  readonly rename: Controls["rename"];
  readonly stop: ReturnType<typeof subtreeStopper>;
  /** Lists `main` and every run in the root tree, parents before children. */
  readonly agentList: AgentMessages["list"];
  /**
   * Delivers one message to another agent in the root tree now: it wakes an idle main agent, and resumes a paused or finished run when the sender is its
   * ancestor or main.
   */
  readonly agentSend: AgentMessages["send"];
  /** Reads agents' last messages without claiming or consuming any report. */
  readonly agentRead: AgentMessages["read"];
  readonly projection: Effect.Effect<Runs.SubagentProjection>;
  /** As the root session ends, sends every notice to it from now on, hands it the reports runs took, and delivers every eligible completion now. */
  readonly retireDelivery: Effect.Effect<void>;
  /** Resolves when headless parent work has drained; see `parentDrainAwaiter`. */
  readonly awaitParentDrain: Effect.Effect<void, SubagentRuntimeClosedError>;
}

const makeService = Effect.fn("SubagentService.make")(function* (options: SubagentServiceOptions) {
  const driver = yield* SubagentBackendRegistry;
  const profileService = yield* SubagentProfileService;
  const registry = yield* RunRegistry;
  const workspaceEngine = yield* Effect.serviceOption(WorkspaceService);
  const initialProfiles = yield* profileService.capture;
  // Register operation ownership before shutdown, so retirement revokes publication before joins.
  // A writer's interrupted cleanup can await another writer's preparation. Interrupt both
  // before joining either; the separate backend cleanup pass remains leaf-first.
  const ownerScope = yield* Scope.fork(yield* Effect.scope, "parallel");
  const proxyRuns = yield* FiberMap.make<string, void, never>();
  const cleanupScope = yield* Scope.fork(yield* Effect.scope, "sequential");
  const {
    access,
    identities,
    writerPools,
    writerLeases,
    sendPeerNotices,
    sessionUsage,
    runtimeNamespace,
    projection,
    currentProjection,
    waitForRevision,
    withCompletionGate,
    isClosed,
  } = registry;
  const { records, withLock, requireRecord, commitView, afterReport, publish } = access;
  const { allocateQuestionId, allocateClaimToken, allocateRunIdentity, allocateAssignmentAttemptToken, allocateMessageId } = identities;
  const tree = { records, withLock };
  const turnInput = turnInputGates(withLock);
  const workspaces = yield* workspaceControl({
    ...tree,
    ownerScope,
    writerLeases,
    publish,
    engine: Option.getOrUndefined(workspaceEngine),
    initialMode: options.writerWorkspaceMode ?? initialProfiles.effectiveConfig.writerWorkspaceMode,
    worktreeCreate: options.worktreeCreate ?? [],
    ownerId: options.workspaceOwnerId ?? runtimeNamespace,
    ...(options.workspaceSourceCwd && { sourceCwd: options.workspaceSourceCwd }),
    isClosed,
  });

  const handoff = notificationHandoff(records);
  const notify = notificationRouter({ ...tree, afterReport, handoff, ...turnInput, notifyHost: (notification) => options.notify?.(notification) });
  const delivery = yield* notificationDelivery({ ...tree, ownerScope, withCompletionGate, handoff, notify });
  const messaging = { ...tree, waitForRevision, messageWatches: agentMessageWatches() };
  const observations = completionObservationOperations({ ...messaging, allocateClaimToken, withCompletionGate, currentProjection, delivery });

  const cleanup = recordCleanup({ withLock, commitView, writerPools, ownerScope: cleanupScope });
  const lifecycle = { ownerScope, withLock, afterReport, commitView, publish, sendPeerNotices, closeRecordScope: cleanup.closeRecordScope };
  const { settleCompletedWorkspace } = workspaces;
  const settlement = settlementOperations({
    ...lifecycle,
    sessionUsage,
    claimTurnInputDrain: turnInput.claimTurnInputDrain,
    isClosed,
    delivery,
    settleCompletedWorkspace,
    archiveReport: options.archiveReport,
  });
  const processControls = processControlOperations(withLock);
  const assignment = assignmentOperations({
    commitView,
    afterReport,
    startPrompt: processControls.startPrompt,
    replayAssignmentActivation: settlement.replayAssignmentActivation,
  });
  const { handOnTakenByLocked } = delivery;
  const controls = controlOperations({
    ...lifecycle,
    ...turnInput,
    requireRecord,
    verifyCleanup: cleanup.verifyCleanup,
    processControls,
    settle: settlement.settle,
    handOnTakenByLocked,
    recordQuestionAnswer: options.recordQuestionAnswer,
  });
  const stop = subtreeStopper({ ...tree, ownerScope, requireRecord, stopRun: controls.stop });

  const { proxyHandler } = options;
  const handleProxyEvent = proxyExecutionHandler({
    ownerScope,
    executions: proxyRuns,
    ...(proxyHandler && {
      executeProxy: (callerRunId, request) =>
        proxyHandler(service, callerRunId, request).pipe(
          Effect.provideService(SubagentProfileService, profileService),
          Effect.provideService(SubagentBackendRegistry, driver),
        ),
    }),
  });

  const handleWireEvent = backendEventHandler({
    settlement,
    allocateQuestionId,
    queueQuestionLocked: delivery.queueActionNotificationLocked,
    onProxyEvent: handleProxyEvent,
    recordChildWarning: options.recordChildWarning,
  });

  const initializeProcess = processInitializer({
    ownerScope,
    withLock,
    commitView,
    initialize: processControls.initialize,
    markCleanupPending: cleanup.markCleanupPending,
    closeExitedScope: cleanup.closeExitedScope,
    handleBackendEvent: handleWireEvent,
    prepareBackendSpawn: writerSpawnPreparation({ withLock, writerLeases }),
    failRun: settlement.failRun,
  });

  const startup = { ...access, writerPools, writerLeases, sendPeerNotices, allocateAssignmentAttemptToken, delivery, initializeProcess, workspaces };
  const launch = launchOperations({
    ...startup,
    allocateRunIdentity,
    admitLocked: registry.admitLocked,
    driver,
    isClosed,
    cleanup,
    settle: settlement.settle,
    submitPrompt: assignment.submitPrompt,
  });
  const { resume } = resumeOperations({
    ...startup,
    ownerScope,
    assignment,
    settlement,
    closeRecordScope: cleanup.closeRecordScope,
    currentNesting: profileService.capture.pipe(Effect.map(({ effectiveConfig }) => effectiveConfig.nesting)),
  });

  const revision = projection.pipe(Effect.map((current) => current.revision));

  const agentMessages = agentMessageOperations({
    ...messaging,
    ownerScope,
    afterReport,
    publish,
    allocateMessageId,
    main: options.agentMain,
    deliverToRun: controls.deliver,
    resume: (id, agentMessage) => resume(id, undefined, undefined, agentMessage),
    revision,
  });

  const { heldStarts, start, captureLaunchParent } = sessionStartOperations({
    ownerScope,
    withLock,
    requireRecord,
    launch,
    workspaces,
    redactCompletionReport: observations.redactCompletionReport,
  });

  const { holdStartFailures, ...observationOperations } = observations;
  const service: SubagentServiceContract = {
    ...observationOperations,
    start,
    ...heldStarts(),
    // The hold never leaves the service: `use` gets only starts bound to it.
    withStartFailureHold: (use) => holdStartFailures((hold) => use(heldStarts(hold))),
    workspaceList: Effect.fn("SubagentService.workspaceList")(workspaces.workspaceList),
    workspaceReview: Effect.fn("SubagentService.workspaceReview")(workspaces.workspaceReview),
    workspacePrepare: Effect.fn("SubagentService.workspacePrepare")(workspaces.workspacePrepare),
    workspaceDiscard: Effect.fn("SubagentService.workspaceDiscard")(workspaces.workspaceDiscard),
    workspaceApply: Effect.fn("SubagentService.workspaceApply")(workspaces.workspaceApply),
    inspectWriterWorkspace: workspaces.inspectWriterWorkspace,
    sweepOrphanedWorkspaces: workspaces.sweepOrphanedWorkspaces,
    setWriterWorkspaceMode: workspaces.setWriterWorkspaceMode,
    captureLaunchParent,
    capacityUse: (parentRunId, nesting) => withLock(Effect.sync(() => capacityUse(records, parentRunId, nesting))),
    ...visibilityOperations(tree),
    send: Effect.fn("SubagentService.send")(agentMessages.sendFromUser),
    interrupt: Effect.fn("SubagentService.interrupt")(controls.interrupt),
    resume: Effect.fn("SubagentService.resume")(
      resume,
      Effect.map(({ view }) => view),
    ),
    rename: Effect.fn("SubagentService.rename")(controls.rename),
    stop: Effect.fn("SubagentService.stop")(stop),
    agentList: Effect.fn("SubagentService.agentList")(agentMessages.list),
    agentSend: Effect.fn("SubagentService.agentSend")(agentMessages.send),
    agentRead: Effect.fn("SubagentService.agentRead")(agentMessages.read),
    projection,
    ...transcriptOperations({ withLock, requireRecord }),
    retireDelivery: delivery.retireDelivery,
    awaitParentDrain: parentDrainAwaiter({ records, withLock, revision, waitForRevision, outboxChangedLocked: delivery.outboxChangedLocked }),
  };

  yield* Effect.addFinalizer(() =>
    registry.retire.pipe(
      Effect.andThen(Scope.close(ownerScope, Exit.void)),
      Effect.andThen(closeRunsLeafFirst({ records, withLock, cleanup })),
      Effect.andThen(registry.flushUsage),
    ),
  );

  return service;
});

export class SubagentService extends Context.Service<SubagentService, SubagentServiceContract>()("pi-subagents/run/service/SubagentService") {
  static readonly layer = (options: SubagentServiceOptions = {}) => Layer.effect(this, makeService(options)).pipe(Layer.provide(RunRegistry.layer(options)));
}
