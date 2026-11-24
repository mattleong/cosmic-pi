import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fn from "effect/Function";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import { frozenProjection, type ProjectionError } from "pi-cosmic-core/projection";
import type { ResolvedSubagentConfig } from "../config/options.ts";
import type { WriterWorkspaceMode } from "../config/schema.ts";
import { resolveStartupProfileSet } from "../config/startup-profile-set.ts";
import { SubagentConfigStore } from "../config/store.ts";
import {
  conflict,
  restoredSessionProfileSnapshot,
  sessionProfileSeed,
  sessionProfileSnapshot,
  patchSessionDelegationSnapshot,
  patchSessionNestingSnapshot,
  patchSessionProfileSnapshot,
  replaceSessionProfileSnapshot,
  type SessionDelegationPatch,
  type SessionProfileConflictError,
  type SessionProfileEditError,
  type SessionNestingPatch,
  type SessionProfileOverrideSeed,
  type RestoredSessionProfile,
  type SessionProfilePatch,
  type SessionProfileRestore,
  type SessionProfileRestoreResets,
  type SessionProfileSetPatch,
  type SessionProfileSnapshot,
} from "./session-overrides.ts";

export interface SubagentProfileServiceContract {
  readonly capture: Effect.Effect<SessionProfileSnapshot>;
  readonly withSnapshotAtRevision: <A, E, R>(
    expectedRevision: number,
    operation: (snapshot: SessionProfileSnapshot) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | SessionProfileConflictError, R>;
  readonly patchSessionProfile: (
    patch: SessionProfilePatch,
  ) => Effect.Effect<SessionProfileSnapshot, SessionProfileEditError | ProjectionError>;
  readonly replaceSessionProfiles: (
    patch: SessionProfileSetPatch,
  ) => Effect.Effect<SessionProfileSnapshot, SessionProfileEditError | ProjectionError>;
  readonly patchSessionNesting: (
    patch: SessionNestingPatch,
  ) => Effect.Effect<SessionProfileSnapshot, SessionProfileEditError | ProjectionError>;
  readonly patchSessionDelegation: (
    patch: SessionDelegationPatch,
  ) => Effect.Effect<SessionProfileSnapshot, SessionProfileEditError | ProjectionError>;
  /**
   * Records a saved writer workspace default in the session's base configuration, which /tree
   * keeps, without changing current session's revision.
   */
  readonly recordWriterWorkspaceMode: (
    mode: WriterWorkspaceMode,
  ) => Effect.Effect<void, ProjectionError>;
}

export class SubagentProfileService extends Context.Service<
  SubagentProfileService,
  SubagentProfileServiceContract
>()("pi-subagents/profiles/service/SubagentProfileService") {}

export interface SubagentProfileLayerOptions {
  readonly cwd: string;
  readonly agentDirectory: string;
  readonly projectTrusted: boolean;
  /** The base configuration a replaced runtime published, which /tree keeps. */
  readonly sessionBaseConfig?: ResolvedSubagentConfig | undefined;
  /**
   * `--subagents-profile-set`, which replaces the saved default in a base configuration loaded
   * without `sessionBaseConfig`, so every fallback to configuration starts from the flagged set.
   */
  readonly startupProfileSet?: string | undefined;
  /** Receives why the flagged set was ignored, when the session's baseline came from configuration. */
  readonly reportStartupProfileSetIssue?: ((issue: string) => void) | undefined;
  readonly initialSessionOverrides?: SessionProfileOverrideSeed | undefined;
  /** A reload handoff, which replaces `initialSessionOverrides` once rebuilt over the configuration. */
  readonly restoredSession?: SessionProfileRestore | undefined;
  /** Receives the session settings `restoredSession` couldn't keep, when there are any. */
  readonly reportRestoreResets?: ((resets: SessionProfileRestoreResets) => void) | undefined;
  /**
   * Receives the initial snapshot and every committed change, including its base configuration.
   * A throw fails that change and leaves the committed snapshot unchanged.
   */
  readonly publishSession?: ((snapshot: SessionProfileSnapshot) => void) | undefined;
}

type SubagentProfileServiceOptions = Pick<
  SubagentProfileLayerOptions,
  "initialSessionOverrides" | "restoredSession" | "reportRestoreResets" | "publishSession"
>;

const subagentProfileService = Effect.fn("SubagentProfileService.make")(function* (
  config: ResolvedSubagentConfig,
  options: SubagentProfileServiceOptions,
): Effect.fn.Return<SubagentProfileServiceContract, ProjectionError> {
  const restored: RestoredSessionProfile = options.restoredSession
    ? restoredSessionProfileSnapshot(config, options.restoredSession)
    : { snapshot: sessionProfileSnapshot(config, options.initialSessionOverrides) };
  // A failed publication leaves the committed snapshot unchanged, so the handoff that /reload
  // and /tree restore from never disagrees with this service.
  const projection = yield* frozenProjection<SessionProfileSnapshot, SessionProfileSnapshot>(
    restored.snapshot,
    Fn.identity,
    (snapshot) => options.publishSession?.(snapshot),
  );
  // Serializes edits with saved-set writes, which read the snapshot without republishing it, so
  // a failed publication cannot report a saved-set write that already committed as failed.
  const lock = yield* Semaphore.make(1);
  const { resets } = restored;
  if (resets) yield* Effect.sync(() => options.reportRestoreResets?.(resets));
  const commit = <E>(
    transition: (current: SessionProfileSnapshot) => Effect.Effect<SessionProfileSnapshot, E>,
  ): Effect.Effect<SessionProfileSnapshot, E | ProjectionError> =>
    lock.withPermit(
      projection.transition((current) =>
        transition(current).pipe(Effect.map((next) => [next, next] as const)),
      ),
    );
  return SubagentProfileService.of({
    capture: projection.getState,
    withSnapshotAtRevision: <A, E, R>(
      expectedRevision: number,
      operation: (snapshot: SessionProfileSnapshot) => Effect.Effect<A, E, R>,
    ) =>
      lock.withPermit(
        Effect.flatMap(
          projection.getState,
          (current): Effect.Effect<A, E | SessionProfileConflictError, R> =>
            current.revision === expectedRevision
              ? operation(current)
              : conflict(
                  current,
                  expectedRevision,
                  "Current session changed while the saved-set write was pending; review it and try again.",
                ),
        ),
      ),
    patchSessionProfile: (patch) =>
      commit((current) => patchSessionProfileSnapshot(current, patch)),
    replaceSessionProfiles: (patch) =>
      commit((current) => replaceSessionProfileSnapshot(current, patch)),
    patchSessionNesting: (patch) =>
      commit((current) => patchSessionNestingSnapshot(current, patch)),
    patchSessionDelegation: (patch) =>
      commit((current) => patchSessionDelegationSnapshot(current, patch)),
    recordWriterWorkspaceMode: (mode) =>
      commit((current) =>
        Effect.succeed(
          sessionProfileSnapshot(
            { ...current.baseConfig, writerWorkspaceMode: mode },
            sessionProfileSeed(current),
          ),
        ),
      ).pipe(Effect.asVoid),
  });
});

export const subagentProfileServiceLayer = (options: SubagentProfileLayerOptions) =>
  Layer.effect(
    SubagentProfileService,
    Effect.gen(function* () {
      const store = yield* SubagentConfigStore;
      const { cwd, agentDirectory, projectTrusted, startupProfileSet } = options;
      const config =
        options.sessionBaseConfig ??
        (startupProfileSet === undefined
          ? yield* store.load(cwd, agentDirectory, projectTrusted)
          : yield* Effect.map(store.inspect(cwd, agentDirectory, projectTrusted), (inspection) =>
              resolveStartupProfileSet(
                inspection.config,
                { global: inspection.global, project: inspection.project, projectTrusted },
                startupProfileSet,
              ),
            ));
      if (config.diagnostics.length > 0)
        yield* Effect.logWarning(
          `Invalid Subagents configuration fields were ignored, clamped, or failed closed: ${Arr.join(config.diagnostics, ", ")}.`,
        );
      const service = yield* subagentProfileService(config, options);
      const issue = options.sessionBaseConfig ? undefined : config.startupProfileSetIssue;
      // A reload handoff that kept its baseline never started from the saved default.
      const baselineFromConfig = !options.restoredSession || options.restoredSession.lost.baseline;
      if (issue !== undefined && baselineFromConfig)
        yield* Effect.sync(() => options.reportStartupProfileSetIssue?.(issue));
      return service;
    }),
  );

/** Builds the profile service from an already resolved configuration. */
export const subagentProfileServiceLayerFor = (
  config: ResolvedSubagentConfig,
  options: SubagentProfileServiceOptions = {},
) => Layer.effect(SubagentProfileService, subagentProfileService(config, options));
