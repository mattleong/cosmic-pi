import * as Effect from "effect/Effect";
import * as Fn from "effect/Function";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Str from "effect/String";
import { isHighSurrogate, isLowSurrogate } from "pi-cosmic-core/text";
import { revisionSummary } from "../workspace/diffstat.ts";
import type { WorkspacePreparation, WorkspaceRevision, WorkspaceRevisionMetadata } from "../workspace/model.ts";
import type { WorkspaceServiceContract } from "../workspace/service.ts";
import { invalidRequest as invalid, type SubagentError, withGuidance } from "./errors.ts";
import { SUBAGENT_ROOT_RUN_ID } from "./model.ts";
import * as Binding from "./workspace-binding.ts";
import { runWorktreeCreateHooks } from "./workspace-hooks.ts";
import { integrationTarget } from "./workspace-integration.ts";

/**
 * One page of a revision's review text: its summary followed by its patch. `text` is the page; offsets index the whole text, which is deterministic for the
 * revision.
 */
export interface WorkspaceReview extends WorkspaceRevisionMetadata {
  readonly text: string;
  readonly offset: number;
  readonly totalChars: number;
  readonly nextOffset?: number;
}

/** The text review pages: the revision's summary, then its patch. */
export const revisionReviewText = (revision: WorkspaceRevision) => `${revisionSummary(revision)}${revision.diff}`;

export interface WorkspacePrepared extends WorkspacePreparation {
  /** Credential files the worker created, which the revision leaves out on purpose. */
  readonly leftOutPaths: ReadonlyArray<string>;
}

export interface WorkspaceReviewOptions {
  readonly revisionId?: string;
  readonly offset?: number;
}

/** UTF-16 units per review page. */
const REVIEW_PAGE_CHARS = 16_000;

/** Where a page starting at `offset` ends: at most one page of UTF-16 units, never between the two halves of a character. */
const pageEnd = (text: string, offset: number) => {
  const end = Math.min(text.length, offset + REVIEW_PAGE_CHARS);
  if (end >= text.length || !Option.exists(Str.charCodeAt(text, end - 1), isHighSurrogate) || !Option.exists(Str.charCodeAt(text, end), isLowSurrogate))
    return end;
  return end - 1;
};

const targetOf = ({ handle: { workspaceId, ownerId } }: Binding.WorkspaceBinding) => ({ workspaceId, ownerId });
const engineRecord = (service: WorkspaceServiceContract, binding: Binding.WorkspaceBinding) =>
  service.inspect(targetOf(binding)).pipe(Effect.mapError(Binding.mapWorkspaceError));

const staleRevision = () =>
  invalid(
    "workspace_revision_stale",
    "The proposal changed since that revision; review it again.\nThe requested revision is no longer the proposal's current revision.",
  );

const engineRevision = (service: WorkspaceServiceContract, binding: Binding.WorkspaceBinding) =>
  service.revision(targetOf(binding)).pipe(Effect.mapError(Binding.mapWorkspaceError), Effect.filterOrFail(Predicate.isNotUndefined, staleRevision));

/** A review of the current revision; a preparation of it stays integrable. */
const reviewed = (knowledge: Binding.RevisionKnowledge, revisionId: string): Binding.RevisionKnowledge =>
  knowledge.kind === "prepared" && knowledge.revisionId === revisionId ? knowledge : { kind: "frozen" };

/** The engine replaces any earlier preparation, which is no longer integrable from here on. */
const withoutPreparation = (knowledge: Binding.RevisionKnowledge): Binding.RevisionKnowledge =>
  knowledge.kind === "prepared" ? { kind: "frozen" } : knowledge;

/** Records a ready preparation, which makes it integrable. */
const withPreparation = (preparation: WorkspacePreparation, origin: "prepare" | "apply") => (): Binding.RevisionKnowledge => ({
  kind: "prepared",
  revisionId: preparation.revisionId,
  preparationId: preparation.preparationId,
  origin,
});

export function workspaceReviewOperations(context: Binding.WorkspaceControlContext, publish: Effect.Effect<void>) {
  const { records, withLock, locked, state, requireBinding, requireEngine, phase } = context;
  const { worktreeCreate, excludeTrees } = context;
  const checkout = integrationTarget(context);
  /** Marks the binding busy for `use`, so resume, revise, and other operations refuse it. */
  const hold = <A>(workspaceId: string, caller: string, use: (held: Binding.HeldBinding) => Effect.Effect<A, SubagentError>): Effect.Effect<A, SubagentError> =>
    Effect.acquireUseRelease(
      locked.gen(function* () {
        const binding = yield* requireBinding(workspaceId, caller);
        const held = Binding.holdBindingLocked(state.bindings, binding);
        if (!held) return yield* Binding.workspaceBusyError();
        return held;
      }),
      use,
      (held) => locked.sync(() => Binding.releaseBindingLocked(held)),
    );
  const operate: typeof hold = (...args) => phase(hold(...args));
  const reviewedRevision = Effect.fn("SubagentWorkspace.reviewedRevision")(function* (
    service: WorkspaceServiceContract,
    binding: Binding.WorkspaceBinding,
    revisionId: string | undefined,
  ): Effect.fn.Return<WorkspaceRevision, SubagentError> {
    const target = { ...targetOf(binding), processCleanupConfirmed: true as const };
    if (Binding.revisionKnowledge(binding)?.kind === "reopened") {
      if (revisionId) return yield* staleRevision();
      yield* service.revise(target).pipe(Effect.mapError(Binding.mapWorkspaceError));
      return yield* service.freeze(target).pipe(Effect.mapError(Binding.mapWorkspaceError));
    }
    const { status, revision } = yield* engineRecord(service, binding);
    if (revisionId) {
      if (revision?.revisionId !== revisionId) return yield* staleRevision();
      return yield* engineRevision(service, binding);
    }
    // The engine freezes only active workspaces; a frozen or prepared one keeps its revision.
    if (revision && (status === "frozen" || status === "prepared")) return yield* engineRevision(service, binding);
    return yield* service.freeze(target).pipe(Effect.mapError(Binding.mapWorkspaceError));
  });
  /** Freezes or reuses the current revision; a freeze after resume or revision settles its reopen. */
  const settledRevision = Effect.fn("SubagentWorkspace.settledRevision")(function* (
    service: WorkspaceServiceContract,
    { binding, heldLocked }: Binding.HeldBinding,
    revisionId: string | undefined,
  ): Effect.fn.Return<WorkspaceRevision, SubagentError> {
    const reopened = Binding.revisionKnowledge(binding)?.kind === "reopened" && !revisionId;
    const revision = yield* reviewedRevision(service, binding, revisionId);
    yield* locked.gen(function* () {
      yield* heldLocked;
      if (reopened) Binding.updateKnowledge(binding, () => ({ kind: "unreviewed" }));
    });
    return revision;
  });
  /** Prepares the revision. The preparation isn't integrable until the caller records it, after its WorktreeCreate hooks have run when it is for testing. */
  const prepareHeld = Effect.fn("SubagentWorkspace.prepareHeld")(function* (
    service: WorkspaceServiceContract,
    { binding }: Binding.HeldBinding,
    revisionId: string,
  ): Effect.fn.Return<WorkspacePreparation, SubagentError> {
    yield* locked.sync(() => Binding.updateKnowledge(binding, withoutPreparation));
    return yield* service.prepare({ ...targetOf(binding), revisionId }).pipe(Effect.mapError(Binding.mapWorkspaceError));
  });
  /** Records a held binding's preparation under the run lock. */
  const markPrepared = ({ binding, heldLocked }: Binding.HeldBinding, preparation: WorkspacePreparation, origin: "prepare" | "apply") =>
    heldLocked.pipe(Effect.map(() => Binding.updateKnowledge(binding, withPreparation(preparation, origin))));
  /**
   * Like integration, destructive cleanup keeps admission out of the workspace's trees from the cwd check through removal; the engine removes them outside the
   * run lock. A stopped integration's rollback writes the parent's files, so it also holds the integration target. Natural writer completion does not stop its
   * read-only descendants.
   */
  const discardHeld = Effect.fn("SubagentWorkspace.discardHeld")(function* (
    service: WorkspaceServiceContract,
    { binding, heldLocked }: Binding.HeldBinding,
    outcome: "discarded" | "auto-discarded" = "discarded",
  ): Effect.fn.Return<void, SubagentError> {
    const { workspaceId, ownerId } = binding.handle;
    const artifact = yield* engineRecord(service, binding);
    const { artifactRoot, sourceRoot } = artifact.handle;
    const integrating = artifact.status === "integrating";
    const discard = service.discard({ workspaceId, ownerId, processCleanupConfirmed: true }).pipe(Effect.mapError(Binding.mapWorkspaceError));
    yield* excludeTrees(
      Effect.gen(function* () {
        yield* heldLocked;
        if (Binding.isTreeInUse(records, state.launchReservations, artifactRoot))
          return yield* invalid("workspace_process_unsettled", withGuidance("A run still uses this workspace.", "Stop it and confirm cleanup before discard."));
        if (integrating) yield* checkout.requireIdleLocked(sourceRoot);
        return { exclusion: { artifactRoot, target: integrating ? sourceRoot : undefined } };
      }),
      // Once the engine has discarded, the outcome commits even if the caller is cancelled.
      () =>
        Effect.uninterruptibleMask((restore) =>
          restore(integrating ? checkout.holdTarget(workspaceId, artifact.handle, discard) : discard).pipe(
            Effect.andThen(
              locked.gen(function* () {
                Binding.settleBinding(binding, { phase: "finished", outcome });
                Binding.recordWorkspaceOutcomeLocked(binding, { status: outcome });
                yield* publish;
              }),
            ),
          ),
        ),
    );
  });
  const workspaceReview = Effect.fn("SubagentWorkspace.workspaceReview")(function* (
    workspaceId: string,
    options: WorkspaceReviewOptions = {},
    caller: string = SUBAGENT_ROOT_RUN_ID,
  ): Effect.fn.Return<WorkspaceReview, SubagentError> {
    const offset = options.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0) return yield* invalid("workspace_diff_bounds", "Review offset must be a nonnegative integer.");
    const service = yield* requireEngine;
    return yield* operate(workspaceId, caller, (held) =>
      Effect.gen(function* () {
        const { binding, heldLocked } = held;
        const current = yield* settledRevision(service, held, options.revisionId);
        const text = revisionReviewText(current);
        const { diff: _diff, ...revision } = current;
        return yield* locked.gen(function* () {
          yield* heldLocked;
          if (offset > text.length) return yield* invalid("workspace_diff_bounds", "Review offset exceeds this revision.");
          const nextOffset = pageEnd(text, offset);
          Binding.updateKnowledge(binding, (knowledge) => reviewed(knowledge, revision.revisionId));
          return {
            ...revision,
            text: Fn.pipe(text, Str.slice(offset, nextOffset)),
            offset,
            totalChars: text.length,
            ...(nextOffset < text.length && { nextOffset }),
          };
        });
      }),
    );
  });
  const workspacePrepare = Effect.fn("SubagentWorkspace.workspacePrepare")(function* (
    workspaceId: string,
    revisionId: string,
    caller: string = SUBAGENT_ROOT_RUN_ID,
  ): Effect.fn.Return<WorkspacePrepared, SubagentError> {
    const service = yield* requireEngine;
    return yield* operate(workspaceId, caller, (held) =>
      Effect.gen(function* () {
        const { binding } = held;
        const { revision } = yield* engineRecord(service, binding);
        const reopened = yield* locked.sync(() => Binding.revisionKnowledge(binding)?.kind === "reopened");
        if (reopened || revision?.revisionId !== revisionId) return yield* staleRevision();
        // The careful path leaves testing to the parent in the prepared tree.
        const preparation = yield* prepareHeld(service, held, revisionId);
        yield* runWorktreeCreateHooks(service, worktreeCreate, binding.handle, { preparationId: preparation.preparationId, runId: binding.record?.view.id });
        yield* withLock(markPrepared(held, preparation, "prepare"));
        return { ...preparation, leftOutPaths: revision.uncapturedPaths ?? [] };
      }),
    );
  });
  const workspaceDiscard = Effect.fn("SubagentWorkspace.workspaceDiscard")(function* (
    workspaceId: string,
    caller: string = SUBAGENT_ROOT_RUN_ID,
  ): Effect.fn.Return<void, SubagentError> {
    const service = yield* requireEngine;
    yield* operate(workspaceId, caller, (held) => discardHeld(service, held));
  });
  return {
    workspaceReview,
    workspacePrepare,
    workspaceDiscard,
    /** Phases a multi-step operation composes while it keeps one binding busy. */
    held: { hold, settledRevision, prepareHeld, markPrepared, discardHeld },
  };
}
