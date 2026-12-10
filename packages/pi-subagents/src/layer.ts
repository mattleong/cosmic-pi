import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { CodePreviewSchedulerService } from "pi-code-previews";
import { nodeFilePlatformLayer } from "pi-cosmic-core/platform/node-file";
import { SafeFile } from "pi-cosmic-core/platform/safe-file";
import { localPiBackendDriver } from "./backend/local-pi.ts";
import { SubagentBackendRegistry } from "./backend/service.ts";
import { ChildProcess } from "./boundary/child-process.ts";
import { ChildWarningLog } from "./boundary/child-warning-log.ts";
import type { RexSessionHost } from "./boundary/rex-session-host.ts";
import { sweepAbandonedPrivateState } from "./boundary/private-state.ts";
import { pruneReportArchive, sessionReportArchive } from "./boundary/report-archive.ts";
import { WriterLeaseService } from "./boundary/writer-lease.ts";
import { WorkspaceService } from "./workspace/service.ts";
import type { SubagentNotifier } from "./boundary/host-notifier.ts";
import { subagentConfigStoreLayer } from "./config/store.ts";
import {
  SubagentProfileService,
  subagentProfileServiceLayer,
  type SubagentProfileLayerOptions,
} from "./profiles/service.ts";
import type { SubagentProjection } from "./run/model.ts";
import { SubagentService, type SubagentServiceOptions } from "./run/service.ts";

const subagentBackendRegistryLayer = Layer.effect(
  SubagentBackendRegistry,
  ChildProcess.useSync((children) => localPiBackendDriver(children)),
);

/** Startup housekeeping runs in the background for the runtime's lifetime and never blocks it. */
const privateStateHousekeepingLayer = (agentDirectory: string) =>
  Layer.effectDiscard(
    Effect.forkScoped(
      sweepAbandonedPrivateState(agentDirectory).pipe(
        Effect.andThen(pruneReportArchive(agentDirectory)),
      ),
    ),
  );

export interface SubagentLayerOptions extends SubagentProfileLayerOptions {
  readonly sessionKey?: string | undefined;
  /** Root session starts sweep private state that crashed or killed sessions left behind. */
  readonly sweepPrivateState?: boolean | undefined;
  readonly publish: (projection: SubagentProjection) => void;
  readonly restoredSessionUsage?: SubagentServiceOptions["restoredSessionUsage"];
  readonly recordSessionUsage?: SubagentServiceOptions["recordSessionUsage"];
  readonly notify: SubagentNotifier;
  readonly recordQuestionAnswer?: SubagentServiceOptions["recordQuestionAnswer"];
  readonly agentMain?: SubagentServiceOptions["agentMain"];
  readonly proxyHandler: NonNullable<SubagentServiceOptions["proxyHandler"]>;
  /** Hosts runs as interactive Pi sessions in Rex blocks while its setting is on. */
  readonly rexHost?: RexSessionHost | undefined;
}

export const subagentApplicationLayer = (options: SubagentLayerOptions) => {
  const configStore = subagentConfigStoreLayer.pipe(Layer.provide(nodeFilePlatformLayer));
  const profiles = subagentProfileServiceLayer(options).pipe(Layer.provide(configStore));
  const directory = { agentDirectory: options.agentDirectory };
  const backend = subagentBackendRegistryLayer.pipe(
    Layer.provide(ChildProcess.layer({ ...directory, rexHost: options.rexHost })),
  );
  const writerLeases = WriterLeaseService.layer(directory);
  const warningLog = ChildWarningLog.layer({
    ...directory,
    sessionKey: options.sessionKey,
  }).pipe(Layer.provide(nodeFilePlatformLayer));
  const service = Layer.unwrap(
    Effect.gen(function* () {
      // The session's base configuration, which the doctor reports and /tree keeps.
      const { baseConfig } = yield* SubagentProfileService.use((session) => session.capture);
      const { hooks } = baseConfig;
      const warnings = yield* ChildWarningLog;
      const workspaces = WorkspaceService.layer({
        ...directory,
        worktreeRemove: hooks.WorktreeRemove,
      });
      return SubagentService.layer({
        workspaceSourceCwd: options.cwd,
        ...(options.sessionKey && { workspaceOwnerId: options.sessionKey }),
        publish: options.publish,
        restoredSessionUsage: options.restoredSessionUsage,
        recordSessionUsage: options.recordSessionUsage,
        notify: options.notify,
        recordQuestionAnswer: options.recordQuestionAnswer,
        ...(options.sessionKey && {
          archiveReport: sessionReportArchive(options.agentDirectory, options.sessionKey),
        }),
        recordChildWarning: warnings.record,
        agentMain: options.agentMain,
        writerWorkspaceMode: baseConfig.writerWorkspaceMode,
        worktreeCreate:
          hooks.invalidWorktreeCreate.length > 0
            ? { invalid: hooks.invalidWorktreeCreate }
            : hooks.WorktreeCreate,
        proxyHandler: options.proxyHandler,
      }).pipe(Layer.provide(workspaces));
    }),
  ).pipe(Layer.provide(Layer.mergeAll(backend, writerLeases, profiles, configStore, warningLog)));
  return Layer.mergeAll(
    service,
    profiles,
    configStore,
    backend,
    CodePreviewSchedulerService.layer,
    // Doctor reads the checkout's .worktreeinclude the way workspace creation does, and checks
    // that private state is writable.
    SafeFile.layer.pipe(Layer.provideMerge(nodeFilePlatformLayer)),
    options.sweepPrivateState ? privateStateHousekeepingLayer(options.agentDirectory) : Layer.empty,
  );
};

type SubagentApplicationLayer = ReturnType<typeof subagentApplicationLayer>;
export type SubagentApplication = Layer.Success<SubagentApplicationLayer>;
export type SubagentRuntimeError = Layer.Error<SubagentApplicationLayer>;
