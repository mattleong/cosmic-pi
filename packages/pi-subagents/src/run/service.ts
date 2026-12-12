import { invokeHostCallback } from "pi-cosmic-core/host-session";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { BackendProxyRequest, BackendProxyResult } from "../backend/model.ts";
import { SubagentBackendRegistry } from "../backend/service.ts";
import { SubagentProfileService } from "../profiles/service.ts";
import type { SubagentNotification, SubagentNotificationDelivery } from "../boundary/host-notifier.ts";
import type { ChildWarningLogContract } from "../boundary/child-warning-log.ts";
import type { ReportArchive } from "../boundary/report-archive.ts";
import { WriterLeaseService } from "../boundary/writer-lease.ts";
import { runNotFound, type SubagentError, type SubagentNotFoundError, type SubagentRuntimeClosedError } from "./errors.ts";
import { capacityUse, type CapacityUse } from "./admission.ts";
import { agentMessageOperations } from "./agent-messages.ts";
import type { AgentMainCapabilities } from "./agent-messaging.ts";
import { assignmentOperations } from "./assignment.ts";
import { completionObservationOperations } from "./completion-observations.ts";
import { peerNotifier } from "./coordination.ts";
import { controlOperations } from "./control.ts";
import { backendEventHandler } from "./events.ts";
import { launchOperations } from "./launch.ts";
import { agentMessageWatches } from "./message-watches.ts";
import type { RunContext, RunRecord, WithRunLock } from "./internal.ts";
import { notificationDelivery } from "./notification-delivery.ts";
import { notificationHandoff } from "./notification-handoff.ts";
import { processControlOperations, processInitializer } from "./process-lifecycle.ts";
import { recordCleanup } from "./record-cleanup.ts";
import { resumeOperations } from "./resume.ts";
import { settlementOperations } from "./settlement.ts";
import type * as Runs from "./model.ts";
import { sortRuns } from "./projection.ts";
import { closeRunsLeafFirst } from "./shutdown.ts";
import { projectRunTree } from "./tree.ts";
import { allocateRuntimeNamespace, identityAllocators } from "./identity.ts";
import { notificationRouter } from "./notification-routing.ts";
import { parentDrainAwaiter } from "./parent-drain.ts";
import { emptySessionUsageLedger, sessionUsageLocked, takeUnrecordedUsageLocked, type SessionUsageCharge } from "./session-usage.ts";
import { sessionStartOperations } from "./session-starts.ts";
import { sessionClosed } from "./session-owned.ts";
import { subtreeStopper } from "./subtree-stop.ts";
import { transcriptOperations } from "./transcript.ts";
import { turnInputGates } from "./turn-input.ts";
import { visibilityOperations } from "./visibility.ts";
import { proxyExecutionHandler } from "./proxy-execution.ts";
import { writerSpawnPreparation } from "./writer-preparation.ts";
import { WriterPools } from "./writer-pool.ts";
import { workspaceControl, type WorkspaceCoordinatorContract } from "./workspace-control.ts";
import { WorkspaceService } from "../workspace/service.ts";
import type { SubagentNestingPolicy, WorktreeCreateSetup, WriterWorkspaceMode } from "../config/schema.ts";

export interface SubagentServiceOptions {
  readonly writerWorkspaceMode?: WriterWorkspaceMode;
  /** Run in order in every new worker and prepared tree before it is used. */
  readonly worktreeCreate?: WorktreeCreateSetup | undefined;
  readonly workspaceOwnerId?: string;
  readonly workspaceSourceCwd?: string;
  readonly publish?: (projection: Runs.SubagentProjection) => void;
  /** Subagent usage that earlier runtimes recorded in this session. */
  readonly restoredSessionUsage?: Runs.SubagentUsage | undefined;
  /** Records usage in the session once a run's assignment settles, and at shutdown. */
  readonly recordSessionUsage?: ((charge: SessionUsageCharge) => void) | undefined;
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

interface SubagentCompletionReceipt {
  readonly id: string;
  readonly generation: number;
  readonly claimToken: string;
}

export interface SubagentRunObservation {
  readonly run: Runs.SubagentRunView;
  readonly completionReceipt?: SubagentCompletionReceipt | undefined;
}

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
  const writerLeases = yield* WriterLeaseService;
  const workspaceEngine = yield* Effect.serviceOption(WorkspaceService);
  const initialProfiles = yield* profileService.capture;
  // Register operation ownership before shutdown, so retirement revokes publication before joins.
  const ownerScope = yield* Scope.fork(yield* Effect.scope, "sequential");
  const proxyRuns = yield* FiberMap.make<string, void, never>();
  const withLock: WithRunLock = (yield* Semaphore.make(1)).withPermits(1);
  const withCompletionGate = (yield* Semaphore.make(1)).withPermits(1);
  const records = new Map<string, RunRecord>();
  const sessionUsage = emptySessionUsageLedger(options.restoredSessionUsage);
  const recordSessionUsage = (includeActive: boolean) =>
    Effect.sync(() => {
      for (const settled of takeUnrecordedUsageLocked(sessionUsage, records.values(), includeActive))
        invokeHostCallback(() => options.recordSessionUsage?.(settled), undefined);
    });
  const frozenProjection = (revision: number): Runs.SubagentProjection =>
    Object.freeze({ revision, runs: Object.freeze(sortRuns(projectRunTree(records))), sessionUsage: sessionUsageLocked(sessionUsage, records) });
  const projectionRef = yield* SubscriptionRef.make(frozenProjection(0));
  const runtimeNamespace = allocateRuntimeNamespace();
  let closed = false;
  const turnInput = turnInputGates(withLock);
  const identities = identityAllocators(runtimeNamespace);
  const publish = Effect.uninterruptible(
    Effect.gen(function* () {
      for (const record of records.values()) {
        const quarantined = record.writerPool?.cleanupQuarantined ? true : undefined;
        if (record.view.writerCleanupQuarantined !== quarantined) record.view = { ...record.view, writerCleanupQuarantined: quarantined };
      }
      if (closed) return;
      const projection = yield* SubscriptionRef.updateAndGet(projectionRef, (current) => frozenProjection(current.revision + 1));
      invokeHostCallback(() => options.publish?.(projection), undefined);
      yield* recordSessionUsage(false);
    }),
  );
  // A direct subscription, not `SubscriptionRef.changes`: that stream turns an interrupted pull into
  // its end, so a cancelled await would surface a stream completion instead of its interruption.
  const waitForRevision = (after: number): Effect.Effect<void, SubagentRuntimeClosedError> =>
    Effect.scoped(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(projectionRef.pubsub);
        while ((yield* PubSub.take(subscription)).revision <= after) {}
      }),
    ).pipe(
      Effect.catchCauseIf(
        (cause) => closed && Cause.hasInterruptsOnly(cause),
        () => Effect.fail(sessionClosed()),
      ),
    );
  const requireRecord = (id: string): Effect.Effect<RunRecord, SubagentNotFoundError> =>
    Effect.suspend(() => {
      const record = records.get(id);
      return record ? Effect.succeed(record) : Effect.fail(runNotFound(id));
    });
  const runContext = {
    ownerScope,
    withLock,
    publish,
    records,
    writerPools: new WriterPools(),
    writerLeases,
    requireRecord,
    sendPeerNotices: peerNotifier(records),
    ...identities,
    sessionUsage,
  } satisfies RunContext & typeof identities;
  const workspaces = yield* workspaceControl({
    ...runContext,
    engine: Option.getOrUndefined(workspaceEngine),
    initialMode: options.writerWorkspaceMode ?? initialProfiles.effectiveConfig.writerWorkspaceMode,
    worktreeCreate: options.worktreeCreate ?? [],
    ownerId: options.workspaceOwnerId ?? runtimeNamespace,
    ...(options.workspaceSourceCwd && { sourceCwd: options.workspaceSourceCwd }),
    isClosed: () => closed,
  });

  const handoff = notificationHandoff(records);
  const delivery = yield* notificationDelivery({
    ...runContext,
    withCompletionGate,
    handoff,
    notify: notificationRouter({ ...runContext, handoff, ...turnInput, notifyHost: (notification) => options.notify?.(notification) }),
  });
  const messageWatches = agentMessageWatches();
  const observations = completionObservationOperations({
    ...runContext,
    withCompletionGate,
    currentProjection: () => SubscriptionRef.getUnsafe(projectionRef),
    waitForRevision,
    delivery,
    messageWatches,
  });

  const cleanup = recordCleanup(runContext);
  const settlement = settlementOperations({
    ...runContext,
    delivery,
    closeRecordScope: cleanup.closeRecordScope,
    ...turnInput,
    settleCompletedWorkspace: workspaces.settleCompletedWorkspace,
    archiveReport: options.archiveReport,
  });

  const processControls = processControlOperations(withLock);
  const assignment = assignmentOperations({ ...runContext, ...processControls, ...settlement });
  const controls = controlOperations({
    ...runContext,
    processControls,
    ...turnInput,
    ...cleanup,
    settle: settlement.settle,
    handOnTakenByLocked: delivery.handOnTakenByLocked,
    recordQuestionAnswer: options.recordQuestionAnswer,
  });
  const stop = subtreeStopper({ ...runContext, stopRun: controls.stop });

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
    allocateQuestionId: identities.allocateQuestionId,
    queueQuestionLocked: delivery.queueActionNotificationLocked,
    onProxyEvent: handleProxyEvent,
    recordChildWarning: options.recordChildWarning,
  });

  const initializeProcess = processInitializer({
    ...runContext,
    ...processControls,
    ...cleanup,
    handleBackendEvent: handleWireEvent,
    prepareBackendSpawn: writerSpawnPreparation(runContext),
    failRun: settlement.failRun,
  });

  const startup = { ...runContext, delivery, initializeProcess, workspaces };
  const launch = launchOperations({ ...startup, driver, isClosed: () => closed, cleanup, settle: settlement.settle, submitPrompt: assignment.submitPrompt });
  const { resume } = resumeOperations({
    ...startup,
    assignment,
    settlement,
    closeRecordScope: cleanup.closeRecordScope,
    currentNesting: profileService.capture.pipe(Effect.map(({ effectiveConfig }) => effectiveConfig.nesting)),
  });

  const projection = SubscriptionRef.get(projectionRef);
  const revision = projection.pipe(Effect.map((current) => current.revision));

  const agentMessages = agentMessageOperations({
    ...runContext,
    main: options.agentMain,
    deliverToRun: controls.deliver,
    resume: (id, agentMessage) => resume(id, undefined, undefined, agentMessage),
    revision,
    waitForRevision,
    messageWatches,
  });

  const { heldStarts, start, captureLaunchParent } = sessionStartOperations({
    ...runContext,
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
    capacityUse: (parentRunId, nesting) => Effect.sync(() => capacityUse(records, parentRunId, nesting)),
    ...visibilityOperations(runContext),
    send: Effect.fn("SubagentService.send")(agentMessages.sendFromUser),
    interrupt: Effect.fn("SubagentService.interrupt")(controls.interrupt),
    resume: Effect.fn("SubagentService.resume")(resume),
    rename: Effect.fn("SubagentService.rename")(controls.rename),
    stop: Effect.fn("SubagentService.stop")(stop),
    agentList: Effect.fn("SubagentService.agentList")(agentMessages.list),
    agentSend: Effect.fn("SubagentService.agentSend")(agentMessages.send),
    agentRead: Effect.fn("SubagentService.agentRead")(agentMessages.read),
    projection,
    ...transcriptOperations(runContext),
    retireDelivery: delivery.retireDelivery,
    awaitParentDrain: parentDrainAwaiter({ records, withLock, revision, waitForRevision, outboxChangedLocked: delivery.outboxChangedLocked }),
  };

  yield* Effect.addFinalizer(() =>
    withLock(
      Effect.sync(() => {
        closed = true;
      }),
    ).pipe(
      Effect.andThen(Scope.close(ownerScope, Exit.void)),
      Effect.andThen(closeRunsLeafFirst({ records, withLock, cleanup })),
      Effect.andThen(withLock(recordSessionUsage(true))),
      Effect.asVoid,
      Effect.ensuring(PubSub.shutdown(projectionRef.pubsub)),
    ),
  );

  return service;
});

export class SubagentService extends Context.Service<SubagentService, SubagentServiceContract>()("pi-subagents/run/service/SubagentService") {
  static readonly layer = (options: SubagentServiceOptions = {}) => Layer.effect(this, makeService(options));
}
