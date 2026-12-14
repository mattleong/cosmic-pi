import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type { ChildProcessHandle } from "../boundary/child-process.ts";
import {
  appendShared,
  errorText,
  isOutcomeUncertain,
  processError,
  uncertainDelivery,
  SubagentProcessError,
  withGuidance,
  type GuidedText,
  type SubagentError,
} from "../run/errors.ts";
import { MAX_ERROR_CHARS, sanitizeDiagnosticText } from "../run/state.ts";
import { requestRegistry, protocolError } from "./driver-shared.ts";
import type { LocalPiParentControl, RpcCommand, RpcResponse } from "./local-pi-protocol.ts";

export const RPC_TIMEOUT = "10 seconds";

const commandLabel = (command: RpcCommand): string => (command.type === "prompt" && command.streamingBehavior === "steer" ? "guidance" : command.type);

const rpcFailure = (command: RpcCommand, operation: string, message: GuidedText) => {
  const abort = command.type === "abort";
  return processError(
    operation,
    `${abort ? "interrupt" : commandLabel(command)}_outcome_uncertain`,
    message,
    uncertainDelivery(abort ? "interrupt" : "command"),
  );
};

const retry = (command: RpcCommand, detail: string | GuidedText, label = "") =>
  withGuidance(detail, `Inspect the run with agent_read before retrying${command.type === "clear_queue" ? " interrupt" : label}.`);

const mapTransportUncertainty = (command: RpcCommand, error: SubagentError): SubagentError => {
  if (!isOutcomeUncertain(error, "transport")) return error;
  const text = errorText(error);
  const detail = command.type === "clear_queue" ? appendShared(text, " Queue clearing could not be confirmed; abort was not sent.") : text;
  return rpcFailure(command, `execute ${command.type} in`, retry(command, detail, ` ${commandLabel(command)}`));
};

const rpcTimeout = (command: RpcCommand) => {
  const detail =
    command.type === "clear_queue"
      ? "Subagent did not answer clear_queue; queue clearing may already have applied, but abort was not sent."
      : `Subagent did not answer ${commandLabel(command)}; the command may already have applied.`;
  return rpcFailure(command, "await RPC response from", retry(command, detail));
};

type RpcResponseResolution = "unmatched" | "mismatched" | "resolved";

type RpcResponseHeader = Pick<RpcResponse, "id" | "command">;

interface RpcHeader {
  readonly command: string;
  readonly onResponse: ((response: RpcResponse) => void) | undefined;
}

export const localPiRpc = (child: Pick<ChildProcessHandle, "send" | "sendContactControl">) => {
  const responses = requestRegistry<RpcResponse, RpcHeader>();
  const ipcAcks = requestRegistry<void>();
  // A control queued behind another turn can reach the wire after stop has cancelled all waiters.
  let closed: SubagentError | undefined;
  const sendWhileOpen = (send: () => Effect.Effect<void, SubagentError>) => Effect.suspend(() => (closed ? Effect.fail(closed) : send()));
  const cancel = (error: SubagentError) => {
    closed ??= error;
    responses.cancel(error);
    ipcAcks.cancel(error);
  };

  /** `onResponse` runs where the child's reply is read, before any later child event, so a caller can act on the reply at its exact place in the stream. */
  const rpc = (
    command: RpcCommand,
    timeout: Duration.Input = RPC_TIMEOUT,
    onResponse?: (response: RpcResponse) => void,
  ): Effect.Effect<RpcResponse, SubagentError> =>
    responses
      .request(
        "backend-rpc",
        { command: command.type, onResponse },
        (id) => sendWhileOpen(() => child.send({ ...command, id }).pipe(Effect.mapError((error) => mapTransportUncertainty(command, error)))),
        () => rpcTimeout(command),
        timeout,
      )
      .pipe(
        Effect.filterOrFail(
          (response) => response.success,
          (response) =>
            SubagentProcessError.make({
              operation: `execute ${command.type} in`,
              message: sanitizeDiagnosticText(
                `${response.error ?? `Subagent RPC command ${command.type} failed.`}${command.type === "clear_queue" ? " Abort was not sent." : ""}`,
                MAX_ERROR_CHARS,
              ),
            }),
        ),
      );

  const ipcAck = (idPrefix: string, makeControl: (id: string) => LocalPiParentControl, timeoutError: () => SubagentError): Effect.Effect<void, SubagentError> =>
    ipcAcks.request(
      idPrefix,
      undefined,
      (id) =>
        sendWhileOpen(() =>
          child.sendContactControl(makeControl(id)).pipe(
            Effect.catchIf(
              (error) => isOutcomeUncertain(error),
              () => Effect.void,
            ),
          ),
        ),
      timeoutError,
      RPC_TIMEOUT,
    );

  const resolveIpcAck = (requestId: string, outcome: Effect.Effect<void, SubagentError>) => {
    const deferred = ipcAcks.get(requestId)?.deferred;
    if (deferred) Deferred.doneUnsafe(deferred, outcome);
  };

  const settleResponse = (message: RpcResponse | (RpcResponseHeader & { failure: SubagentError })): RpcResponseResolution => {
    const pending = message.id ? responses.get(message.id) : undefined;
    if (!pending || Deferred.isDoneUnsafe(pending.deferred)) return "unmatched";
    const { header, deferred } = pending;
    if (header.command !== message.command) {
      const mismatch = protocolError(`Subagent RPC response command did not match ${header.command}.`);
      Deferred.doneUnsafe(deferred, Effect.fail(mismatch));
      return "mismatched";
    }
    if ("failure" in message) Deferred.doneUnsafe(deferred, Effect.fail(message.failure));
    else {
      header.onResponse?.(message);
      Deferred.doneUnsafe(deferred, Effect.succeed(message));
    }
    return "resolved";
  };
  /** A reply too large to read fails only the request it answers. */
  const rejectResponse = (header: RpcResponseHeader, failure: SubagentError) => settleResponse({ ...header, failure });

  return { rpc, ipcAck, sendWhileOpen, resolveIpcAck, resolveResponse: (value: RpcResponse) => settleResponse(value), rejectResponse, cancel };
};
