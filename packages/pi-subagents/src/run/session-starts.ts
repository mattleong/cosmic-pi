import * as Effect from "effect/Effect";
import { runLock, isInactiveRunRecord, type RunOwner, type RunAccess } from "./internal.ts";
import type { launchOperations } from "./launch.ts";
import type { StartSubagentRequest, SubagentLaunchParent, SubagentParentContext, SubagentRunView } from "./model.ts";
import type { SubagentHeldStarts } from "./service.ts";
import type { StartFailureHold } from "../completions/claims.ts";
import { invalidRequest } from "./errors.ts";
import { runSessionOwned } from "./session-owned.ts";
import type { RunWorkspaceControl } from "./workspace-control.ts";

interface RunSessionStartDependencies extends RunOwner, Pick<RunAccess, "withLock" | "requireRecord"> {
  readonly launch: ReturnType<typeof launchOperations>;
  readonly workspaces: Pick<RunWorkspaceControl, "withLaunch" | "revise">;
  readonly redactCompletionReport: (view: SubagentRunView) => SubagentRunView;
}

export function sessionStartOperations(dependencies: RunSessionStartDependencies) {
  const { ownerScope, withLock, requireRecord, launch, workspaces, redactCompletionReport } = dependencies;

  const startWithWorkspace = (request: StartSubagentRequest, scriptedRoot = false, hold?: StartFailureHold) =>
    launch.validate(request, scriptedRoot).pipe(Effect.andThen(workspaces.withLaunch(request, (prepared) => launch.start(prepared, scriptedRoot, hold))));
  const startWorkspaceSessionOwned = (...args: Parameters<typeof startWithWorkspace>) =>
    runSessionOwned(ownerScope, Effect.void, () => startWithWorkspace(...args)).pipe(Effect.map(redactCompletionReport));
  const captureLaunchParent = (runId: string, nativeContext?: SubagentParentContext) =>
    runLock(withLock).gen(function* () {
      const record = yield* requireRecord(runId);
      const { view } = record;
      const sameSession = (context: SubagentParentContext) =>
        context.sessionId === view.sessionId && (context.sessionFile === undefined || context.sessionFile === view.sessionFile);
      if (nativeContext) {
        if (isInactiveRunRecord(record)) return yield* invalidRequest("proxy_caller_disconnected", "The parent Pi session is no longer active.");
        if (!sameSession(nativeContext))
          return yield* invalidRequest("parent_context_mismatch", "The parent context does not match its registered Pi session.");
        record.parentContext = { ...nativeContext };
      }
      const captured = record.parentContext;
      if (captured && sameSession(captured)) return { cwd: view.cwd, parentContext: { ...captured } };
      // Without an owned snapshot there is no stable native branch to fork.
      record.parentContext = undefined;
      return { cwd: view.cwd, parentContext: { sessionId: view.sessionId ?? view.id, model: view.model, effort: view.effort } } satisfies SubagentLaunchParent;
    });
  const heldStarts = (hold?: StartFailureHold): SubagentHeldStarts => ({
    startSessionOwned: Effect.fn("SubagentService.startSessionOwned")((request: StartSubagentRequest) => startWorkspaceSessionOwned(request, false, hold)),
    startScriptSessionOwned: Effect.fn("SubagentService.startScriptSessionOwned")((request: StartSubagentRequest) =>
      startWorkspaceSessionOwned(request, true, hold),
    ),
    startSessionOwnedFrom: Effect.fn("SubagentService.startSessionOwnedFrom")((parentRunId: string, request: StartSubagentRequest) =>
      withLock(requireRecord(parentRunId).pipe(Effect.map(({ view }) => view.cwd))).pipe(
        Effect.flatMap((cwd) => startWorkspaceSessionOwned({ ...request, cwd, parentRunId }, false, hold)),
      ),
    ),
    workspaceRevise: Effect.fn("SubagentService.workspaceRevise")(workspaces.revise((request) => launch.start(request, false, hold))),
  });
  return { start: Effect.fn("SubagentService.start")((request: StartSubagentRequest) => startWithWorkspace(request)), heldStarts, captureLaunchParent };
}
