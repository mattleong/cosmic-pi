import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import type * as Scope from "effect/Scope";
import type { BackendEvent, BackendProxyRequest, BackendProxyResult } from "../backend/model.ts";
import { encodeSubagentProxyPayload } from "../backend/proxy-payload.ts";
import { processError, subagentErrorCode, type SubagentError } from "./errors.ts";
import type { RunRecord } from "./internal.ts";
import { isActiveRunState } from "./model.ts";

interface RunProxyExecutionDependencies {
  readonly ownerScope: Scope.Scope;
  readonly executions: FiberMap.FiberMap<string, void, never>;
  readonly executeProxy?: (callerRunId: string, request: BackendProxyRequest) => Effect.Effect<BackendProxyResult, SubagentError>;
}

export function proxyExecutionHandler(dependencies: RunProxyExecutionDependencies) {
  const { ownerScope, executions, executeProxy } = dependencies;
  // Admission reads the live execution map, so it runs when the returned effect does.
  return (record: RunRecord, event: Extract<BackendEvent, { readonly type: "proxy_request" | "proxy_cancel" }>): Effect.Effect<void> =>
    Effect.suspend(() => {
      const key = `${record.view.id}:${event.requestId}`;
      if (event.type === "proxy_cancel") return FiberMap.remove(executions, key).pipe(Effect.forkIn(ownerScope, { startImmediately: true }), Effect.asVoid);
      // A send may already have reached the caller. Never turn a delivery defect into a second response.
      const respond = (ok: boolean, payloadJson: string) =>
        Effect.suspend(() => event.respond(ok, payloadJson)).pipe(
          Effect.ignore,
          Effect.catchDefect(() => Effect.logWarning("Nested Pi coordinator response delivery is unconfirmed.")),
        );
      const reject = (code: string, message: string) => respond(false, encodeSubagentProxyPayload({ code, message }) ?? "{}");
      if (!executeProxy || record.stoppedByParent || !isActiveRunState(record.view.state))
        return reject("proxy_caller_disconnected", "Nested Pi coordinator access is unavailable for this run.");
      const runKeyPrefix = `${record.view.id}:`;
      const concurrent = Arr.filter([...executions], ([candidateKey]) => Fn.pipe(candidateKey, Str.startsWith(runKeyPrefix))).length;
      if (concurrent >= 16) return reject("proxy_capacity", "Nested Pi has too many concurrent coordinator calls.");
      if (FiberMap.hasUnsafe(executions, key)) return reject("proxy_request_conflict", "Nested Pi reused an active coordinator request identity.");
      const execute = Effect.suspend(() => executeProxy(record.view.id, event)).pipe(
        Effect.map(encodeSubagentProxyPayload),
        Effect.catchDefect(() =>
          Effect.fail(processError("proxy", "proxy_execution_failed", "Nested Pi coordinator call ended unexpectedly. Its outcome is unknown.")),
        ),
        Effect.matchEffect({
          onFailure: (error) => reject(subagentErrorCode(error), error.message),
          onSuccess: (payloadJson) =>
            payloadJson ? respond(true, payloadJson) : reject("proxy_response_oversized", "Nested Pi coordinator response exceeded its bound."),
        }),
      );
      // The caller owns its wait and completion claims; session-owned commits retain
      // their separate root scope. Register cancellation before releasing admission. A closing
      // run scope refuses the fork, and the child it would answer closes with that scope.
      return Effect.uninterruptible(
        Effect.forkIn(execute, record.scope, { startImmediately: true }).pipe(
          Effect.flatMap((fiber) => FiberMap.set(executions, key, fiber, { onlyIfMissing: true })),
        ),
      );
    });
}

export type RunProxyExecution = ReturnType<typeof proxyExecutionHandler>;
