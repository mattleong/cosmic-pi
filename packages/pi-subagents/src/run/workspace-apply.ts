import * as Effect from "effect/Effect";
import { runLock } from "./internal.ts";
import type { SubagentError } from "./errors.ts";
import { SUBAGENT_ROOT_RUN_ID } from "./model.ts";
import {
  integrationQuarantinedError,
  isBindingFinished,
  revisionKnowledge,
  type WorkspaceControlContext,
  workspaceFinishedError,
} from "./workspace-binding.ts";
import type {
  WorkspaceIntegrationOutcome,
  workspaceIntegrationOperations,
} from "./workspace-integration.ts";
import type { workspaceReviewOperations } from "./workspace-review.ts";

const MAX_APPLY_LISTED_PATHS = 20;

/**
 * Apply integrates the parent's preparation of the current revision, or else freezes, prepares,
 * and integrates it; `revisionId` optionally pins that revision.
 */
export interface WorkspaceApplyOptions {
  readonly revisionId?: string | undefined;
}

/**
 * `parent-tested`: apply integrated the parent's own prepared pair, which the parent was to test.
 * `untested`: apply prepared and integrated in one call, testing nothing.
 */
type WorkspaceApplyTesting = "parent-tested" | "untested";

export interface WorkspaceApplyResult extends WorkspaceIntegrationOutcome {
  readonly revisionId: string;
  readonly preparationId: string;
  /** The prepared tree the integration published from. */
  readonly preparedCwd: string;
  /** The first changed paths applied; `changedPathCount` counts them all. */
  readonly changedPaths: ReadonlyArray<string>;
  readonly changedPathCount: number;
  /** Credential files the worker created, which the revision leaves out on purpose. */
  readonly leftOutPaths: ReadonlyArray<string>;
  readonly testing: WorkspaceApplyTesting;
}

export function workspaceApplyOperations(
  context: WorkspaceControlContext,
  phases: ReturnType<typeof workspaceReviewOperations>["held"],
  integrateHeld: ReturnType<typeof workspaceIntegrationOperations>,
) {
  const { withLock, operations, requireEngine, state } = context;
  const phase = operations.withPermits(1);
  const locked = runLock(withLock);
  /**
   * Integrates the preparation the parent's `prepare` made of the current revision when it
   * matches any pinned revision; otherwise freezes, prepares, and integrates in one call. That
   * one-call preparation runs no WorktreeCreate hooks: nothing is tested in it. The binding stays
   * busy throughout; the operations permit is held per phase. Only a committed integration
   * publishes.
   */
  return Effect.fn("SubagentWorkspace.workspaceApply")(function* (
    workspaceId: string,
    { revisionId: pinnedRevisionId }: WorkspaceApplyOptions = {},
    caller: string = SUBAGENT_ROOT_RUN_ID,
  ): Effect.fn.Return<WorkspaceApplyResult, SubagentError> {
    const service = yield* requireEngine;
    return yield* phases.hold(workspaceId, caller, (held) =>
      Effect.gen(function* (): Effect.gen.Return<WorkspaceApplyResult, SubagentError> {
        const { binding } = held;
        const prepared = yield* locked.gen(function* () {
          if (isBindingFinished(binding)) return yield* workspaceFinishedError(binding);
          if (state.integrationQuarantined) return yield* integrationQuarantinedError();
          const knowledge = revisionKnowledge(binding);
          return knowledge?.kind === "prepared" &&
            knowledge.origin === "prepare" &&
            (pinnedRevisionId === undefined || pinnedRevisionId === knowledge.revisionId)
            ? knowledge
            : undefined;
        });
        const { revisionId } =
          prepared ?? (yield* phase(phases.settledRevision(service, held, pinnedRevisionId)));
        let preparationId: string;
        let beforeLocked: Effect.Effect<void, SubagentError> | undefined;
        if (prepared) preparationId = prepared.preparationId;
        else {
          const preparation = yield* phase(phases.prepareHeld(service, held, revisionId));
          preparationId = preparation.preparationId;
          beforeLocked = phases.markPrepared(held, preparation, "apply");
        }
        const { changedPaths, ...integration } = yield* phase(
          integrateHeld(held, caller, revisionId, preparationId, beforeLocked),
        );
        return {
          ...integration,
          revisionId,
          preparationId,
          changedPaths: changedPaths.slice(0, MAX_APPLY_LISTED_PATHS),
          changedPathCount: changedPaths.length,
          testing: prepared ? "parent-tested" : "untested",
        };
      }),
    );
  });
}
