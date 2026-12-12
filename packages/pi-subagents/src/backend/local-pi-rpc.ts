import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import type { ChildProcessHandle } from "../boundary/child-process.ts";
import {
  appendShared,
  errorText,
  isOutcomeUncertain,
  processError,
  SubagentProcessError,
  withGuidance,
  type GuidedText,
  type SubagentError,
} from "../run/errors.ts";
import { MAX_ERROR_CHARS, sanitizeDiagnosticText } from "../run/state.ts";
import { requestRegistry, protocolError } from "./driver-shared.ts";
import type { LocalPiParentControl, RpcCommand, RpcResponse } from "./local-pi-protocol.ts";

const RPC_TIMEOUT = "10 seconds";

const commandLabel = (command: RpcCommand): string => (command.type === "prompt" && command.streamingBehavior === "steer" ? "guidance" : command.type);

const rpcOutcomeCode = (command: RpcCommand): string => `${command.type === "abort" ? "interrupt" : commandLabel(command)}_outcome_uncertain`;

const appendQueueNote = (text: GuidedText): GuidedText => appendShared(text, " Queue clearing could not be confirmed; abort was not sent.");

const mapTransportUncertainty = (command: RpcCommand, error: SubagentError): SubagentError =>
  Predicate.isTagged(error, "SubagentProcessError") && error.code === "transport_outcome_uncertain"
    ? processError(
        `execute ${command.type} in`,
        rpcOutcomeCode(command),
        command.type === "clear_queue"
          ? withGuidance(appendQueueNote(errorText(error)), "Inspect the run with agent_read before retrying interrupt.")
          : withGuidance(errorText(error), `Inspect the run with agent_read before retrying ${commandLabel(command)}.`),
      )
    : error;

type RpcResponseResolution = "unmatched" | "mismatched" | "resolved";

type RpcResponseHeader = Pick<RpcResponse, "id" | "command">;

interface RpcHeader {
  readonly command: string;
  readonly onResponse: ((response: RpcResponse) => void) | undefined;
}

export const localPiRpc = (child: Pick<ChildProcessHandle, "send" | "sendContactControl">) => {
  const responses = requestRegistry<RpcResponse, RpcHeader>();
  const ipcAcks = requestRegistry<void>();
  const cancel = (error: SubagentError) => {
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
        (id) => child.send({ ...command, id }).pipe(Effect.mapError((error) => mapTransportUncertainty(command, error))),
        () =>
          processError(
            "await RPC response from",
            rpcOutcomeCode(command),
            command.type === "clear_queue"
              ? withGuidance(
                  "Subagent did not answer clear_queue; queue clearing may already have applied, but abort was not sent.",
                  "Inspect the run with agent_read before retrying interrupt.",
                )
              : withGuidance(
                  `Subagent did not answer ${commandLabel(command)}; the command may already have applied.`,
                  "Inspect the run with agent_read before retrying.",
                ),
          ),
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
      (id) => child.sendContactControl(makeControl(id)).pipe(Effect.catchIf(isOutcomeUncertain, () => Effect.void)),
      timeoutError,
      RPC_TIMEOUT,
    );

  const resolveIpcAck = (requestId: string, outcome: Effect.Effect<void, SubagentError>) => {
    const deferred = ipcAcks.get(requestId)?.deferred;
    if (deferred) Deferred.doneUnsafe(deferred, outcome);
  };

  const settleResponse = (message: RpcResponse | (RpcResponseHeader & { failure: SubagentError })): RpcResponseResolution => {
    const pending = message.id ? responses.get(message.id) : undefined;
    if (!pending) return "unmatched";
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
  const resolveResponse = (value: RpcResponse) => settleResponse(value);
  /** A reply too large to read fails only the request it answers. */
  const rejectResponse = (header: RpcResponseHeader, failure: SubagentError) => settleResponse({ ...header, failure });

  return { rpc, ipcAck, resolveIpcAck, resolveResponse, rejectResponse, cancel };
};
