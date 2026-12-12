import * as Effect from "effect/Effect";
import { isInactiveRunRecord, type RunContext } from "./internal.ts";
import type { launchOperations } from "./launch.ts";
import type {
  StartSubagentRequest,
  SubagentLaunchParent,
  SubagentParentContext,
  SubagentRunView,
} from "./model.ts";
import type { StartFailureHold } from "./completion.ts";
import { invalidRequest } from "./errors.ts";
import { runSessionOwned } from "./session-owned.ts";
import type { RunWorkspaceControl } from "./workspace-control.ts";

interface RunSessionStartDependencies extends Pick<
  RunContext,
  "ownerScope" | "withLock" | "requireRecord"
> {
  readonly launch: Pick<ReturnType<typeof launchOperations>, "validate" | "start">;
  readonly workspaces: Pick<RunWorkspaceControl, "withLaunch">;
  readonly redactCompletionReport: (view: SubagentRunView) => SubagentRunView;
}

export function sessionStartOperations(dependencies: RunSessionStartDependencies) {
  const { ownerScope, withLock, requireRecord, launch, workspaces, redactCompletionReport } =
    dependencies;

  const startWithWorkspace = (
    request: StartSubagentRequest,
    scriptedRoot = false,
    hold?: StartFailureHold,
  ) =>
    launch
      .validate(request, scriptedRoot)
      .pipe(
        Effect.andThen(
          workspaces.withLaunch(request, (prepared) => launch.start(prepared, scriptedRoot, hold)),
        ),
      );
  const startWorkspaceSessionOwned = (...args: Parameters<typeof startWithWorkspace>) =>
    runSessionOwned(ownerScope, Effect.void, () => startWithWorkspace(...args)).pipe(
      Effect.map(redactCompletionReport),
    );
  const captureLaunchParent = (runId: string, nativeContext?: SubagentParentContext) =>
    withLock(
      Effect.gen(function* () {
        const record = yield* requireRecord(runId);
        const { view } = record;
        const sameSession = (context: SubagentParentContext) =>
          context.sessionId === view.sessionId &&
          (context.sessionFile === undefined || context.sessionFile === view.sessionFile);
        if (nativeContext) {
          if (isInactiveRunRecord(record))
            return yield* invalidRequest(
              "proxy_caller_disconnected",
              "The parent Pi session is no longer active.",
            );
          if (!sameSession(nativeContext))
            return yield* invalidRequest(
              "parent_context_mismatch",
              "The parent context does not match its registered Pi session.",
            );
          record.parentContext = { ...nativeContext };
        }
        const captured = record.parentContext;
        if (captured && sameSession(captured))
          return { cwd: view.cwd, parentContext: { ...captured } };
        // Without an owned snapshot there is no stable native branch to fork.
        record.parentContext = undefined;
        return {
          cwd: view.cwd,
          parentContext: {
            sessionId: view.sessionId ?? view.id,
            model: view.model,
            effort: view.effort,
          },
        } satisfies SubagentLaunchParent;
      }),
    );
  const startSessionOwnedFrom = (
    callerRunId: string,
    request: StartSubagentRequest,
    hold?: StartFailureHold,
  ) =>
    withLock(requireRecord(callerRunId).pipe(Effect.map((record) => record.view.cwd))).pipe(
      Effect.flatMap((cwd) =>
        startWorkspaceSessionOwned({ ...request, cwd, parentRunId: callerRunId }, false, hold),
      ),
    );

  return {
    start: (request: StartSubagentRequest) => startWithWorkspace(request),
    startSessionOwned: (request: StartSubagentRequest, hold?: StartFailureHold) =>
      startWorkspaceSessionOwned(request, false, hold),
    startScriptSessionOwned: (request: StartSubagentRequest, hold?: StartFailureHold) =>
      startWorkspaceSessionOwned(request, true, hold),
    startSessionOwnedFrom,
    captureLaunchParent,
  };
}
