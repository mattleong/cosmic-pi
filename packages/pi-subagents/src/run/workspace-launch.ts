import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fn from "effect/Function";
import * as Predicate from "effect/Predicate";
import * as Str from "effect/String";
import { DEFAULT_SUBAGENT_NESTING_POLICY, type WriterWorkspaceMode } from "../config/schema.ts";
import type { WorkspaceHandle, WorkspaceLaunch, WorkspaceRebase } from "../workspace/model.ts";
import { capacityError } from "./admission.ts";
import { invalidRequest as invalid, type SubagentError, withGuidance, withGuidanceClause } from "./errors.ts";
import type { RunRecord } from "./internal.ts";
import { SUBAGENT_ROOT_RUN_ID, type StartSubagentRequest, type SubagentRunView } from "./model.ts";
import { commitSessionOwned } from "./session-owned.ts";
import { runWorktreeCreateHooks } from "./workspace-hooks.ts";
import * as Binding from "./workspace-binding.ts";

type WorkspaceStart = (request: StartSubagentRequest) => Effect.Effect<SubagentRunView, SubagentError>;

export interface WorkspaceReviseOptions {
  /** Rebuild the worker from current parent files and reapply its changes before the pass. */
  readonly rebase?: boolean | undefined;
  /**
   * Resolves an adopted orphan's recorded launch into a new writer request with `task`, the way a start item naming that launch would; required to revise a
   * workspace this session adopted.
   */
  readonly resolveLaunch?: ((launch: WorkspaceLaunch, task: string) => Effect.Effect<StartSubagentRequest, SubagentError>) | undefined;
}

export interface WorkspaceRevised {
  readonly run: SubagentRunView;
  /** Present when the successor's worker tree was rebuilt; it lists the conflicted files. */
  readonly rebase?: WorkspaceRebase | undefined;
}

type Succession = Readonly<{ binding: Binding.WorkspaceBinding; revision: Binding.RevisionHold }>;

// Pinning the mode keeps revision successors in this workspace after the session default changes.
const bindingRequest = (request: StartSubagentRequest, handle: WorkspaceHandle): StartSubagentRequest => ({
  ...request,
  cwd: handle.sourceCwd,
  workspace: undefined,
  writerWorkspaceModeOverride: "worktree",
});

const launchFacts = (request: StartSubagentRequest): WorkspaceLaunch => ({
  ...(request.profile !== undefined && { profile: request.profile }),
  ...(request.agent !== undefined && { agent: request.agent }),
  ...(request.name !== undefined && { name: request.name }),
});

const MAX_PROMPT_CONFLICTS = 50;

/** The successor's task names the rebase and every file it must resolve first. */
const rebasedSuccessor = (request: StartSubagentRequest, { conflictedPaths }: WorkspaceRebase): StartSubagentRequest => {
  const listed = Arr.map(conflictedPaths.slice(0, MAX_PROMPT_CONFLICTS), (name) => `- ${JSON.stringify(Fn.pipe(name, Str.slice(0, 256)))}`);
  const more =
    conflictedPaths.length > MAX_PROMPT_CONFLICTS
      ? [`- and ${conflictedPaths.length - MAX_PROMPT_CONFLICTS} more; search the workspace for <<<<<<< to find them`]
      : [];
  const note =
    conflictedPaths.length === 0
      ? "Your workspace was rebuilt from the parent's current files, and your previous changes reapplied cleanly with a three-way merge. Check that they still fit the parent's changes."
      : Arr.join(
          [
            `Your workspace was rebuilt from the parent's current files, and your previous changes were reapplied with a three-way merge. These ${conflictedPaths.length === 1 ? "file has" : `${conflictedPaths.length} files have`} conflicts; resolve them before anything else:`,
            ...listed,
            ...more,
            "In each text file, replace every block from <<<<<<< through >>>>>>> with content that keeps both the parent's change (ours) and yours (theirs), and leave no markers. A conflicted binary file holds the parent's version; redo your change to it.",
          ],
          "\n",
        );
  return { ...request, task: `${request.task}\n\nParent rebase:\n${note}` };
};

const workspaceOwnerChanged = () =>
  invalid("workspace_owner_unavailable", withGuidance("Workspace ownership changed while its revision was being prepared.", "Retry the revision."));

const excludedResumeError = () =>
  invalid("workspace_operation_in_progress", withGuidance("A workspace operation is removing or writing this run's directory.", "Retry once it finishes."));

const integrationQuarantinedError = () => invalid("workspace_integration_quarantined", "Integration ownership is quarantined; writer admission is blocked.");

/** The binding's revising state while this succession's revision still holds it. */
const heldRevision = ({ binding, revision }: Succession) => {
  const { state } = binding;
  return state.phase === "revising" && state.hold === revision ? state : undefined;
};

const releaseRevisionLocked = (succession: Succession) => {
  const current = heldRevision(succession);
  if (current) succession.binding.state = { phase: "idle", knowledge: current.knowledge };
};

export function workspaceLaunchOperations(context: Binding.WorkspaceControlContext) {
  const { records, isClosed, state, ownerFor, requireEngine, requireBinding } = context;
  const { worktreeCreate, locked, phase: runPhase, ownerScope } = context;
  const releaseSlotLocked = (slot: Binding.LaunchSlot | undefined) => {
    if (!slot || !state.launchSlots.delete(slot)) return;
    const released = state.slotReleased;
    state.slotReleased = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(released, Effect.void);
  };
  const releaseBindingSlotLocked = (binding: Binding.WorkspaceBinding) => {
    const slot = Binding.bindingSlot(binding);
    Binding.clearBindingSlot(binding);
    releaseSlotLocked(slot);
  };
  /** Reserves a launch's directory until admission, so destructive work sees it; while that work excludes the directory, returns the wait for it to end instead. */
  const reserveLaunchLocked = (reservation: Binding.LaunchReservation) => {
    if (Binding.isExcluded(state.exclusions, reservation.cwd)) return state.exclusionReleased;
    state.launchReservations.add(reservation);
    return undefined;
  };
  /** Admission settles a new workspace, or commits a revision to its successor. */
  const bind = (request: StartSubagentRequest, admitted?: RunRecord) => {
    if (!request.workspace) return;
    const binding = state.bindings.get(request.workspace.workspaceId);
    if (!binding) return;
    releaseBindingSlotLocked(binding);
    if (!admitted) return;
    binding.record = admitted;
    const { state: current } = binding;
    if (current.phase === "creating") binding.state = Binding.UNREVIEWED;
    if (current.phase !== "revising") return;
    binding.request = current.hold.successor;
    Binding.reopenBindingLocked(binding);
  };
  /** Slots still creating workspaces count against both limits, except our own slot. */
  const heldLaunchSlots = (caller: string, request?: StartSubagentRequest) => {
    const binding = request?.workspace && state.bindings.get(request.workspace.workspaceId);
    const own = binding && Binding.bindingSlot(binding);
    let direct = 0;
    let tree = 0;
    for (const slot of state.launchSlots) {
      if (slot === own) continue;
      tree++;
      if (slot.caller === caller) direct++;
    }
    return { direct, tree };
  };
  const checkLaunchLocked = Effect.fn("SubagentWorkspace.checkLaunchLocked")(function* (
    request: StartSubagentRequest,
  ): Effect.fn.Return<WriterWorkspaceMode | Deferred.Deferred<void>, SubagentError> {
    if (isClosed()) return yield* invalid("workspace_runtime_closed", "The subagent session is closed.");
    if (state.integrationQuarantined) return yield* integrationQuarantinedError();
    const caller = request.parentRunId ?? SUBAGENT_ROOT_RUN_ID;
    // Only the root starts worktree writers. A nested writer shares its parent's checkout or
    // worker tree, whatever the session default, unless its custom agent asks for a worktree.
    if (caller !== SUBAGENT_ROOT_RUN_ID) {
      if (request.writerWorkspaceModeOverride === "worktree")
        return yield* invalid(
          "workspace_nested_writer_unsupported",
          "Only the root parent may start worktree writers, and this agent asks for one. Ask the root to launch this writer; nested read-only work and shared-checkout writers remain available.",
        );
      return "shared-checkout";
    }
    const mode = request.writerWorkspaceModeOverride ?? state.mode;
    if (mode !== "worktree") return mode;
    const nesting = request.nestingPolicy ?? DEFAULT_SUBAGENT_NESTING_POLICY;
    const failure = capacityError(records, caller, nesting);
    if (failure) return yield* failure;
    // Only launches still creating workspaces fill the limit, so wait for one to resolve.
    return capacityError(records, caller, nesting, undefined, heldLaunchSlots(caller)) ? state.slotReleased : mode;
  });
  const discardUnadmitted = (binding: Binding.WorkspaceBinding) => {
    const { workspaceId, ownerId } = binding.handle;
    return Effect.gen(function* () {
      const unadmitted = yield* locked.sync(() => {
        releaseBindingSlotLocked(binding);
        return binding.record === undefined;
      });
      if (!unadmitted) return;
      const service = yield* requireEngine;
      yield* service.discard({ workspaceId, ownerId, processCleanupConfirmed: true }).pipe(Effect.mapError(Binding.mapWorkspaceError));
      yield* locked.sync(() => {
        if (state.bindings.get(workspaceId) === binding) state.bindings.delete(workspaceId);
      });
    }).pipe(Effect.catch((error) => Effect.logWarning("Could not discard an unadmitted writer workspace.").pipe(Effect.annotateLogs("failure", error._tag))));
  };
  // Exclusions and capacity return a signal, not a reservation. Never acquire the lock
  // again on cancellation unless this launch actually claimed something.
  const reserve = <A extends string>(selectLocked: Effect.Effect<A | Deferred.Deferred<void>, SubagentError>, releaseLocked: () => void) =>
    Effect.gen(function* () {
      while (true) {
        const result = yield* context.withLock(
          Effect.uninterruptible(
            Effect.gen(function* () {
              const selection = yield* selectLocked;
              if (Predicate.isString(selection)) yield* Effect.addFinalizer(() => locked.sync(releaseLocked));
              return selection;
            }),
          ),
        );
        if (Predicate.isString(result)) return result;
        yield* Deferred.await(result);
      }
    });

  const launchWriter = (request: StartSubagentRequest, start: WorkspaceStart, succession?: Succession): Effect.Effect<SubagentRunView, SubagentError> =>
    Effect.uninterruptibleMask((restore) => {
      const caller = request.parentRunId ?? SUBAGENT_ROOT_RUN_ID;
      const slot: Binding.LaunchSlot = { caller };
      const reservation: Binding.LaunchReservation = { cwd: request.cwd, caller, sharedWriter: true };
      return Effect.gen(function* () {
        let binding: Binding.WorkspaceBinding | undefined;
        const select = Effect.gen(function* () {
          const mode = yield* checkLaunchLocked(request);
          if (mode === "worktree") state.launchSlots.add(slot);
          if (mode === "shared-checkout") return reserveLaunchLocked(reservation) ?? mode;
          return mode;
        });
        const selectedMode = yield* restore(
          reserve(select, () => {
            state.launchReservations.delete(reservation);
            releaseSlotLocked(slot);
            const holder = binding ?? succession?.binding;
            if (holder && Binding.bindingSlot(holder) === slot) Binding.clearBindingSlot(holder);
            // An unadmitted workspace whose discard failed stays for the parent to discard.
            if (binding?.state.phase === "creating") binding.state = Binding.UNREVIEWED;
          }),
        );
        const onAcquired = (handle: WorkspaceHandle) => {
          if (binding?.handle === handle) return;
          binding = { handle, request: bindingRequest(request, handle), state: { phase: "creating", slot } };
          state.bindings.set(handle.workspaceId, binding);
        };
        const acquireHandle = Effect.gen(function* () {
          if (succession) {
            yield* locked.sync(() => {
              const current = heldRevision(succession);
              if (current) succession.binding.state = { ...current, slot };
            });
            return succession.binding.handle;
          }
          const service = yield* requireEngine;
          const handle = yield* restore(
            service
              .create({ sourceCwd: request.cwd, ownerId: ownerFor(caller), launch: launchFacts(request), onAcquired })
              .pipe(Effect.mapError(Binding.mapWorkspaceError)),
          );
          yield* locked.sync(() => onAcquired(handle));
          yield* restore(runWorktreeCreateHooks(service, worktreeCreate, handle, {}));
          return handle;
        });
        return yield* Effect.gen(function* () {
          const workspace = selectedMode === "worktree" ? yield* acquireHandle : undefined;
          return yield* restore(start({ ...request, cwd: workspace?.cwd ?? request.cwd, workspace, writerWorkspaceMode: selectedMode }));
        }).pipe(Effect.onError(() => (binding ? discardUnadmitted(binding) : Effect.void)));
      });
    }).pipe(Effect.scoped);
  /**
   * Rebuilds the held workspace's worker tree from current parent files and runs the WorktreeCreate hooks there like a new launch. Once the tree changed, no
   * earlier review or preparation describes it, even if the hooks or the successor's admission then fail.
   */
  const rebaseHeld = Effect.fn("SubagentWorkspace.rebaseHeld")(function* (held: Succession): Effect.fn.Return<WorkspaceRebase, SubagentError> {
    const service = yield* requireEngine;
    const { binding } = held;
    const { workspaceId, ownerId } = binding.handle;
    yield* locked.gen(function* () {
      if (!heldRevision(held)) return yield* invalid("workspace_owner_unavailable", "The revision that requested this rebase no longer holds its workspace.");
      // A rebase removes and rewrites the worker's files, like discard removes them.
      if (Binding.isTreeInUse(records, state.launchReservations, binding.handle.artifactRoot))
        return yield* invalid(
          "workspace_process_unsettled",
          withGuidance("A run still uses this workspace's tree.", "Stop it and confirm cleanup before a rebase rebuilds the tree."),
        );
      return undefined;
    });
    const rebased = yield* service.rebase({ workspaceId, ownerId, processCleanupConfirmed: true }).pipe(Effect.mapError(Binding.mapWorkspaceError));
    yield* locked.sync(() => {
      const current = heldRevision(held);
      if (current) binding.state = { ...current, knowledge: { kind: "unreviewed" } };
    });
    yield* runWorktreeCreateHooks(service, worktreeCreate, binding.handle, { runId: binding.record?.view.id });
    return rebased;
  });
  const launchSuccessor = (held: Succession, start: WorkspaceStart): Effect.Effect<WorkspaceRevised, SubagentError> =>
    Effect.uninterruptibleMask((restore) => {
      if (!heldRevision(held) || held.revision.launched)
        return Effect.fail(invalid("workspace_owner_unavailable", "The revision that requested this successor no longer holds its workspace."));
      held.revision.launched = true;
      return Effect.gen(function* () {
        const { successor } = held.revision;
        if (!held.revision.rebase) return { run: yield* restore(launchWriter(successor, start, held)) };
        const rebase = yield* restore(rebaseHeld(held));
        // The note goes to this successor only; later revisions extend the plain request.
        const run = yield* restore(launchWriter(rebasedSuccessor(successor, rebase), start, held));
        return { run, rebase };
      }).pipe(Effect.ensuring(locked.sync(() => releaseRevisionLocked(held))));
    });
  /** A read-only launch waits while destructive work excludes its directory, so it never starts in a tree being removed or a checkout being written. */
  const launchReader = (request: StartSubagentRequest, start: WorkspaceStart): Effect.Effect<SubagentRunView, SubagentError> => {
    const reservation: Binding.LaunchReservation = { cwd: request.cwd, caller: request.parentRunId ?? SUBAGENT_ROOT_RUN_ID, sharedWriter: false };
    return reserve(
      Effect.sync(() => reserveLaunchLocked(reservation) ?? "read-only"),
      () => state.launchReservations.delete(reservation),
    ).pipe(
      Effect.andThen(() => start({ ...request, workspace: undefined, writerWorkspaceMode: undefined })),
      Effect.scoped,
    );
  };
  const withLaunch = (request: StartSubagentRequest, start: WorkspaceStart): Effect.Effect<SubagentRunView, SubagentError> =>
    request.writeIntent === "writer" ? launchWriter(request, start) : launchReader(request, start);
  const invalidateForResume = Effect.fn("SubagentWorkspace.invalidateForResume")(function* (record: RunRecord): Effect.fn.Return<() => void, SubagentError> {
    if (!record.view.workspaceId) {
      // A worktree writer's own binding is busy throughout any work that excludes its tree.
      if (Binding.isExcluded(state.exclusions, record.view.cwd)) return yield* excludedResumeError();
      return () => {};
    }
    const binding = state.bindings.get(record.view.workspaceId);
    const phase = binding?.state.phase;
    if (!binding || binding.record !== record || phase === "creating" || phase === "revising")
      return yield* invalid("workspace_owner_unavailable", "Workspace resume ownership is unavailable or belongs to a revision successor.");
    if (phase === "busy") return yield* Binding.workspaceBusyError();
    if (Binding.isBindingFinished(binding)) return yield* Binding.workspaceFinishedError(binding);
    if (state.integrationQuarantined) return yield* integrationQuarantinedError();
    if (record.process !== undefined) return () => {};
    return () => Binding.reopenBindingLocked(binding);
  });
  const revise =
    (start: WorkspaceStart) =>
    (
      workspaceId: string,
      message: string,
      caller = SUBAGENT_ROOT_RUN_ID,
      options: WorkspaceReviseOptions = {},
    ): Effect.Effect<WorkspaceRevised, SubagentError> => {
      const resolveAdopted = Effect.fn("SubagentWorkspace.resolveAdopted")(function* (launch: WorkspaceLaunch, task: string) {
        const { resolveLaunch } = options;
        if (!resolveLaunch)
          return yield* invalid(
            "workspace_launch_unavailable",
            withGuidanceClause("This adopted workspace has no writer request to extend", "revise it through agent_worktree."),
          );
        const resolved = yield* resolveLaunch(launch, task);
        if (resolved.writeIntent !== "writer")
          return yield* invalid(
            "workspace_launch_unavailable",
            `The recorded launch profile ${resolved.profile ?? "unknown"} no longer starts writers. Apply or discard this workspace, or start a new writer.`,
          );
        return resolved;
      });
      return Effect.uninterruptibleMask((restore) => {
        let held: Succession | undefined;
        return Effect.gen(function* () {
          if (!Str.trim(message)) return yield* invalid("message_required", "A revision request is required.");
          const reserved = yield* restore(
            runPhase(
              Effect.gen(function* () {
                // An adopted workspace's successor is resolved from its recorded launch first,
                // outside the run lock; the binding is rechecked under it.
                const adopted = yield* locked.sync(() => {
                  const binding = state.bindings.get(workspaceId);
                  return binding && binding.request === undefined ? (binding.launch ?? {}) : undefined;
                });
                const resolved = adopted === undefined ? undefined : yield* resolveAdopted(adopted, message);
                return yield* locked.gen(function* () {
                  const binding = yield* requireBinding(workspaceId, caller);
                  const { state: current } = binding;
                  if (current.phase !== "idle") return yield* Binding.workspaceFinishedError();
                  const successor = binding.request
                    ? { ...binding.request, task: `${binding.request.task}\n\nParent revision request:\n${message}` }
                    : // An adopted workspace starts afresh with only this message as its task.
                      resolved && { ...bindingRequest(resolved, binding.handle), task: message };
                  if (!successor) return yield* workspaceOwnerChanged();
                  const revision: Binding.RevisionHold = { successor, rebase: options.rebase === true, launched: false };
                  yield* checkLaunchLocked(revision.successor);
                  binding.state = { phase: "revising", hold: revision, slot: undefined, knowledge: current.knowledge };
                  held = { binding, revision };
                  return held;
                });
              }),
            ),
          );
          return yield* restore(commitSessionOwned(ownerScope, launchSuccessor(reserved, start)));
        }).pipe(
          Effect.ensuring(
            locked.sync(() => {
              if (held && !held.revision.launched) releaseRevisionLocked(held);
            }),
          ),
        );
      });
    };
  return { bind, heldLaunchSlots, withLaunch, invalidateForResume, revise };
}
