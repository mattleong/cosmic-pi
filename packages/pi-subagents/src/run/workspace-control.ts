import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import type { WriterWorkspaceMode } from "../config/schema.ts";
import {
  isFinishedWorkspace,
  reopenedWorkspaceRecord,
  unpreparedWorkspaceRecord,
  type WorkspaceListing,
  type WorkspaceRecord,
  type WorkspaceSwept,
} from "../workspace/model.ts";
import { invalidRequest as invalid, type SubagentError } from "./errors.ts";
import { runLock, type RunContext } from "./internal.ts";
import { SUBAGENT_ROOT_RUN_ID } from "./model.ts";
import {
  isWithin,
  revisionKnowledge,
  workspaceControlContext,
  mapWorkspaceError,
  type WorkspaceControlContext,
  type WorkspaceControlDependencies,
} from "./workspace-binding.ts";
import { workspaceApplyOperations } from "./workspace-apply.ts";
import { workspaceIntegrationOperations } from "./workspace-integration.ts";
import { workspaceLaunchOperations } from "./workspace-launch.ts";
import {
  type OrphanDisposition,
  orphanDisposition,
  workspaceOrphanOperations,
} from "./workspace-orphan.ts";
import { workspaceReviewOperations } from "./workspace-review.ts";
import { workspaceSettleOperations } from "./workspace-settle.ts";

export interface WriterWorkspaceInspection {
  /** The default for writers whose start item doesn't set isolation. */
  readonly mode: WriterWorkspaceMode;
  /** Present when this checkout still has workspaces that are neither integrated nor discarded. */
  readonly unresolvedWorkspaceCount?: number;
}

interface WorkspaceCoordinatorListing extends WorkspaceListing {
  /** The root's listing marks other sessions' workspaces it may adopt or only discard. */
  readonly orphans?: ReadonlyMap<string, OrphanDisposition> | undefined;
}

export interface WorkspaceCoordinatorContract {
  readonly workspaceList: (
    callerRunId?: string,
  ) => Effect.Effect<WorkspaceCoordinatorListing, SubagentError>;
  readonly workspaceReview: RunWorkspaceControl["workspaceReview"];
  readonly workspacePrepare: RunWorkspaceControl["workspacePrepare"];
  /**
   * The direct parent's integration. Without a preparation it freezes, prepares, and integrates
   * in one step, without requiring the diff to be read; `paths` integrates only those changes and
   * keeps the rest as the workspace's proposal. With a preparation it integrates exactly that
   * reviewed and prepared pair.
   */
  readonly workspaceApply: RunWorkspaceControl["workspaceApply"];
  readonly workspaceDiscard: (
    workspaceId: string,
    callerRunId?: string,
  ) => Effect.Effect<void, SubagentError>;
  /** Starts a successor writer; `rebase` first rebuilds its tree from current parent files. */
  readonly workspaceRevise: ReturnType<RunWorkspaceControl["revise"]>;
  readonly inspectWriterWorkspace: Effect.Effect<WriterWorkspaceInspection, SubagentError>;
  /**
   * Discards this checkout's orphans unchanged for 30 days, keeping each one's revision patch
   * until collection; the root runs it once at session start.
   */
  readonly sweepOrphanedWorkspaces: Effect.Effect<ReadonlyArray<WorkspaceSwept>, SubagentError>;
  readonly setWriterWorkspaceMode: <A, E, R>(
    mode: WriterWorkspaceMode,
    persist: Effect.Effect<A, E, R>,
  ) => Effect.Effect<void, SubagentError | E, R>;
}

export const workspaceControl = (
  dependencies: WorkspaceControlDependencies & Pick<RunContext, "publish">,
) =>
  workspaceControlContext(dependencies).pipe(
    Effect.map((context) => workspaceControlOperations(context, dependencies.publish)),
  );

function workspaceControlOperations(
  context: WorkspaceControlContext,
  publish: RunContext["publish"],
) {
  const { engine, ownerId, withLock, isClosed, state, ownerFor } = context;
  const locked = runLock(withLock);
  const { requireEngine, sourceCwd, writerLeases } = context;
  const sourceRecords = Effect.fn("SubagentWorkspace.sourceRecords")(function* (
    listing: WorkspaceListing,
  ) {
    const entries = listing.records;
    const owned = (record: WorkspaceRecord) =>
      Fn.pipe(record.handle.ownerId, Str.startsWith(`${ownerId}/`));
    const source =
      sourceCwd !== undefined && Arr.some(entries, (record) => !owned(record))
        ? (yield* writerLeases.canonicalize(sourceCwd).pipe(Effect.mapError(mapWorkspaceError)))
            .path
        : undefined;
    return {
      unavailable: listing.unavailable,
      endedOwners: listing.endedOwners,
      records: Arr.filter(
        entries,
        (record) =>
          owned(record) || (source !== undefined && isWithin(source, record.handle.sourceRoot)),
      ),
    };
  });
  // A count needs no orphan verdicts, so it never probes other sessions' owner leases.
  const unresolvedWorkspaceCount = Effect.gen(function* () {
    if (!engine) return 0;
    const listing = yield* engine.listRecords.pipe(Effect.mapError(mapWorkspaceError));
    return Arr.filter(
      (yield* sourceRecords(listing)).records,
      (record) => !isFinishedWorkspace(record),
    ).length;
  });
  // Informational only: unreadable recovery records leave the count out instead of failing.
  const inspectWriterWorkspace: WorkspaceCoordinatorContract["inspectWriterWorkspace"] = Effect.gen(
    function* () {
      const mode = state.mode;
      const unresolved = yield* unresolvedWorkspaceCount.pipe(Effect.orElseSucceed(() => 0));
      return { mode, ...(unresolved > 0 && { unresolvedWorkspaceCount: unresolved }) };
    },
  );
  // The mode is a default for later launches; existing runs and workspaces keep their own.
  const setWriterWorkspaceMode: WorkspaceCoordinatorContract["setWriterWorkspaceMode"] = (
    next,
    persist,
  ) =>
    locked.gen(function* () {
      if (isClosed())
        return yield* invalid("workspace_runtime_closed", "The subagent session is closed.");
      return yield* Effect.uninterruptible(
        persist.pipe(
          Effect.map(() => {
            state.mode = next;
          }),
        ),
      );
    });
  const currentRecord = (record: WorkspaceRecord): WorkspaceRecord => {
    const binding = state.bindings.get(record.handle.workspaceId);
    const knowledge = binding && revisionKnowledge(binding);
    if (
      knowledge?.kind === "reopened" &&
      (record.status === "frozen" || record.status === "prepared")
    )
      return reopenedWorkspaceRecord(record);
    // A preparation whose WorktreeCreate hooks failed or are still running cannot be integrated.
    if (
      knowledge &&
      record.status === "prepared" &&
      !(
        knowledge.kind === "prepared" &&
        knowledge.preparationId === record.preparation?.preparationId
      )
    )
      return unpreparedWorkspaceRecord(record);
    return record;
  };
  const workspaceList: WorkspaceCoordinatorContract["workspaceList"] = Effect.fn(
    "SubagentWorkspace.workspaceList",
  )(function* (caller = SUBAGENT_ROOT_RUN_ID) {
    const service = yield* requireEngine;
    const listing: WorkspaceCoordinatorListing =
      caller === SUBAGENT_ROOT_RUN_ID
        ? yield* service.listAll.pipe(
            Effect.mapError(mapWorkspaceError),
            Effect.flatMap(sourceRecords),
          )
        : {
            records: yield* service
              .list({ ownerId: ownerFor(caller) })
              .pipe(Effect.mapError(mapWorkspaceError)),
            unavailable: [],
          };
    return yield* locked.sync(() => {
      const orphans = new Map(
        caller === SUBAGENT_ROOT_RUN_ID
          ? Arr.flatMap(listing.records, (record) => {
              const { workspaceId } = record.handle;
              const disposition = state.bindings.has(workspaceId)
                ? undefined
                : orphanDisposition(record, listing);
              return disposition ? [[workspaceId, disposition] as const] : [];
            })
          : [],
      );
      return {
        ...listing,
        records: Arr.map(listing.records, currentRecord),
        ...(orphans.size > 0 && { orphans }),
      };
    });
  });
  const review = workspaceReviewOperations(context, publish);
  const integrateHeld = workspaceIntegrationOperations(context, publish);
  const orphans = workspaceOrphanOperations(context, sourceRecords);
  const isOrphan = (workspaceId: string, caller: string) =>
    caller === SUBAGENT_ROOT_RUN_ID && !state.bindings.has(workspaceId);
  /**
   * The root takes over a workspace no live binding owns, once its creating session has ended,
   * before the operation runs as on its own.
   */
  const adopting =
    <
      Args extends [
        workspaceId: string,
        input?: unknown,
        caller?: string | undefined,
        ...extra: unknown[],
      ],
      A,
    >(
      operation: (...args: Args) => Effect.Effect<A, SubagentError>,
    ) =>
    (...args: Args) => {
      const [workspaceId, , caller] = args;
      const work = operation(...args);
      return Effect.suspend(() =>
        (isOrphan(workspaceId, caller ?? SUBAGENT_ROOT_RUN_ID)
          ? orphans.adopt(workspaceId)
          : context.awaitWriterCleanup(workspaceId)
        ).pipe(Effect.andThen(work)),
      );
    };
  // An orphan is discarded without adoption, so mid-integration orphans can go too.
  const workspaceDiscard: WorkspaceCoordinatorContract["workspaceDiscard"] = (
    workspaceId,
    caller = SUBAGENT_ROOT_RUN_ID,
  ) =>
    Effect.suspend(() =>
      isOrphan(workspaceId, caller)
        ? orphans.discardOrphan(workspaceId)
        : context
            .awaitWriterCleanup(workspaceId)
            .pipe(Effect.andThen(review.workspaceDiscard(workspaceId, caller))),
    );
  const launch = workspaceLaunchOperations(context);
  const apply = workspaceApplyOperations(context, review.held, integrateHeld);
  return {
    ...launch,
    revise: (start: Parameters<typeof launch.revise>[0]) => adopting(launch.revise(start)),
    workspaceReview: adopting(review.workspaceReview),
    workspacePrepare: adopting(review.workspacePrepare),
    workspaceDiscard,
    workspaceApply: adopting(apply),
    sweepOrphanedWorkspaces: orphans.sweepOrphans,
    /** Forked once a worktree writer completes; see `workspaceSettleOperations`. */
    settleCompletedWorkspace: workspaceSettleOperations(context, publish, review.held.discardHeld),
    workspaceList,
    inspectWriterWorkspace,
    setWriterWorkspaceMode,
  };
}

export type RunWorkspaceControl = ReturnType<typeof workspaceControlOperations>;
