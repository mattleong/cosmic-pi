import * as Effect from "effect/Effect";
import { localCliEventIngress } from "./local-cli-events.ts";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import { type ChildProcessHandle, type ChildProcessContract, type ChildWireEvent } from "../boundary/child-process.ts";
import {
  candidateRejected,
  invalidRequest,
  isOutcomeUncertain,
  uncertainDelivery,
  type FailureEvidence,
  processError,
  type InvalidSubagentRequestError,
  SubagentProcessError,
  withGuidance,
  withGuidanceClause,
} from "../run/errors.ts";
import { localPiUsage } from "./local-pi-usage.ts";
import { requireNodeExecutable } from "../boundary/node-executable.ts";
import { isSafeNativeModelSelector } from "../profiles/model.ts";
import * as Protocol from "./local-pi-protocol.ts";
import { normalizeParentContact, normalizeRpcEvent, parentContactAckOutcome } from "./local-pi-events.ts";
import { localPiRpc, RPC_TIMEOUT } from "./local-pi-rpc.ts";
import { MAX_ERROR_CHARS, sanitizeStreamDiagnostic } from "../run/state.ts";
import { oversizedLineError, protocolError } from "./driver-shared.ts";
import {
  toBackendExit,
  type BackendAssistantTerminal,
  type BackendDriver,
  type BackendEvent,
  type BackendLaunchRequest,
  type BackendTranscript,
  type BackendTranscriptEvent,
  type BackendTranscriptListener,
  TRANSCRIPT_REPLY_OVERSIZED,
} from "./model.ts";
import { invokeHostCallback } from "pi-cosmic-core/host-session";

const STARTUP_RPC_TIMEOUT = "30 seconds";
/** The child events a transcript view draws; every other event stays with the run's own state. */
const TRANSCRIPT_EVENT_TYPES: ReadonlySet<string> = new Set([
  "agent_start",
  "agent_end",
  "message_start",
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "compaction_end",
]);
// Pi exits 1 at startup when `--model` names a model no loaded provider offers.
const MODEL_NOT_FOUND = /\bModel "[^"\n]{1,512}" not found\b/u;
const CHILD_EXTENSIONS_REMEDY =
  "Subagents load extensions from Pi settings and installed packages, not from -e. If an extension provides this model, install it with `pi install`.";

const LocalPiResumeToken = Schema.Struct({ type: Schema.Literal("local-pi-session-file"), sessionFile: Schema.String.check(Schema.isMinLength(1)) });

const decodeLocalPiResumeToken = Schema.decodeUnknownEffect(LocalPiResumeToken);

const makeLocalPiHandle = Effect.fn("LocalPiBackend.makeHandle")(function* (child: ChildProcessHandle) {
  const withTurnControl = (yield* Semaphore.make(1)).withPermits(1);
  const { rpc, ipcAck, sendWhileOpen, resolveIpcAck, resolveResponse, rejectResponse, cancel: cancelPending } = localPiRpc(child);
  let assignmentEpoch = 0;
  let latestTerminal: BackendAssistantTerminal | undefined;

  const { events, offer, release, acknowledge } = yield* localCliEventIngress(child.acknowledge);

  const streamDefect = (message: string) =>
    Effect.suspend(() => {
      cancelPending(protocolError(message));
      return offer({ type: "protocol_error", message });
    });
  const awaitExit = child.awaitExit.pipe(
    Effect.map((exit) => {
      const stderr = Str.trim(exit.stderr);
      const exited = `Subagent process exited${exit.exitCode === null ? "" : ` with code ${exit.exitCode}`}${exit.signal ? ` (${exit.signal})` : ""}.`;
      const missingModel = MODEL_NOT_FOUND.exec(stderr)?.[0];
      if (!missingModel)
        return { ...toBackendExit(exit), diagnostic: stderr ? `${exited} ${sanitizeStreamDiagnostic(stderr, MAX_ERROR_CHARS - exited.length - 1)}` : exited };
      // The remedy follows the first line, which alone becomes the short failure summary.
      const summary = `${exited} ${sanitizeStreamDiagnostic(missingModel, 512)}.\n${CHILD_EXTENSIONS_REMEDY}`;
      const diagnostic = `${summary}\n${sanitizeStreamDiagnostic(stderr, MAX_ERROR_CHARS - summary.length - 1)}`;
      return { ...toBackendExit(exit), diagnostic, failure: processError("run", "pi_model_not_found", diagnostic, candidateRejected) };
    }),
    Effect.tapError((error) => Effect.sync(() => cancelPending(error))),
  );

  const usageRequests = yield* Queue.dropping<void>(1);
  const accountUsage = localPiUsage();
  const withUsageControl = (yield* Semaphore.make(1)).withPermits(1);
  let usageDirty = false;
  let usageReady = false;
  let pendingSettlement: Extract<BackendEvent, { type: "run_settled" }> | undefined;
  // The settlement last handed to the run, until a new child turn makes it stale. Held weakly so
  // the handle never keeps a settled report alive after the run is done with it.
  let offeredSettlement: WeakRef<BackendEvent> | undefined;
  const restartTurn = () => {
    latestTerminal = undefined;
    pendingSettlement = undefined;
    offeredSettlement = undefined;
  };
  const reconcileUsage = Effect.gen(function* () {
    const response = yield* rpc({ type: "get_session_stats" });
    const usage = accountUsage.account(response.data);
    if (usage) yield* offer({ type: "usage", usage });
    return undefined;
  });
  const requireUsageBaseline = Effect.suspend(() =>
    accountUsage.hasBaseline() ? Effect.void : Effect.fail(protocolError("Subagent did not provide valid startup usage totals; no prompt was sent.")),
  );
  const drainUsage = Effect.gen(function* () {
    if (!usageReady) return;
    while (usageDirty || pendingSettlement) {
      usageDirty = false;
      const settlement = pendingSettlement;
      yield* Effect.ignore(reconcileUsage);
      if (settlement && settlement === pendingSettlement) {
        pendingSettlement = undefined;
        if (settlement.assignmentEpoch === assignmentEpoch) {
          offeredSettlement = new WeakRef(settlement);
          yield* offer(settlement);
          // The run owns the settled text now; a repeat settlement of this turn needs none.
          if (latestTerminal === settlement.terminal) latestTerminal = undefined;
        }
      }
    }
  });
  const requestUsage = () => {
    usageDirty = true;
    Queue.offerUnsafe(usageRequests, undefined);
  };
  yield* Stream.fromQueue(usageRequests).pipe(
    Stream.runForEach(() => withUsageControl(drainUsage)),
    Effect.catchDefect(() => streamDefect("Subagent usage processing failed.")),
    Effect.forkScoped,
  );

  const mismatchedResponse = (event: ChildWireEvent) =>
    offer({ type: "protocol_error", message: "Subagent returned a mismatched RPC response command." }, event);

  const consumeEnvelope = Effect.fnUntraced(function* (envelope: Protocol.RpcChildEnvelope, event: ChildWireEvent) {
    if (envelope.type === "response") {
      return yield* resolveResponse(envelope) === "mismatched" ? mismatchedResponse(event) : release(event);
    }
    if (envelope.type === "extension_ui_request")
      return yield* child.send({ type: "extension_ui_response", id: envelope.id, cancelled: true }).pipe(Effect.ignore, Effect.ensuring(release(event)));
    if (envelope.type === "ignored" && ["turn_end", "compaction_end", "entry_appended"].includes(envelope.eventType)) requestUsage();
    if (envelope.type === "agent_start" || (envelope.type === "message_start" && envelope.message.role === "assistant")) restartTurn();
    const normalized = yield* normalizeRpcEvent(envelope, assignmentEpoch);
    if (!normalized) return yield* release(event);
    if (normalized.type === "assistant_message") latestTerminal = normalized.terminal;
    if (normalized.type !== "run_settled") return yield* offer(normalized, event);
    pendingSettlement = { ...normalized, terminal: latestTerminal };
    requestUsage();
    return yield* release(event);
  });

  const transcriptListeners = new Set<BackendTranscriptListener>();
  const publishTranscript = (event: BackendTranscriptEvent): void => {
    for (const listener of transcriptListeners) invokeHostCallback(() => listener(event), undefined);
  };
  const transcript: BackendTranscript = {
    watch: Effect.fnUntraced(function* (since, listener) {
      let active = true;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          active = false;
          transcriptListeners.delete(listener);
        }),
      );
      yield* rpc({ type: "get_entries", ...(since !== undefined && { since }) }, RPC_TIMEOUT, (response) => {
        if (!active || !response.success) return;
        transcriptListeners.add(listener);
        invokeHostCallback(() => listener({ type: "entries", data: response.data }), undefined);
      });
    }),
  };

  const consumeChildEvent = (event: ChildWireEvent): Effect.Effect<void> => {
    if (event.type === "protocol_error") return offer({ type: "protocol_error", message: event.message }, event);
    if (event.type === "oversized_line") {
      // A snapshot too large to carry fails only the watch waiting for it; one that arrives after
      // its watch ended answers nothing. Neither concerns the run.
      const entriesResponse = Protocol.oversizedEntriesResponse(event);
      if (entriesResponse)
        return rejectResponse(
          entriesResponse,
          processError("read the conversation of", TRANSCRIPT_REPLY_OVERSIZED, `Subagent's conversation reply (${event.bytes} bytes) was too large to carry.`),
        ) === "mismatched"
          ? mismatchedResponse(event)
          : release(event);
      publishTranscript({ type: "gap" });
      const envelope = Protocol.oversizedRpcEnvelope(event);
      return envelope
        ? consumeEnvelope(envelope, event).pipe(Effect.catch(() => offer(oversizedLineError(event), event)))
        : offer(oversizedLineError(event), event);
    }
    if (event.type === "parent_contact") {
      const contact = event.value;
      if (contact.type === "parent_reply_ack" || contact.type === "proxy_notification_ack" || contact.type === "turn_input_barrier_ack") {
        resolveIpcAck(contact.requestId, parentContactAckOutcome(contact));
        return release(event);
      }
      return offer(normalizeParentContact(contact, assignmentEpoch, child), event);
    }
    return Protocol.decodeRpcEnvelope(event.value).pipe(
      Effect.flatMap((envelope) => {
        const type = envelope.type === "ignored" ? envelope.eventType : envelope.type;
        if (transcriptListeners.size && TRANSCRIPT_EVENT_TYPES.has(type)) publishTranscript({ type: "event", value: event.value });
        return consumeEnvelope(envelope, event);
      }),
      Effect.catch(() => offer({ type: "protocol_error", message: "Subagent emitted an invalid protocol event." }, event)),
    );
  };

  yield* Stream.fromQueue(child.events).pipe(
    Stream.runForEach(consumeChildEvent),
    Effect.andThen(awaitExit),
    Effect.match({
      onFailure: cancelPending,
      onSuccess: (exit) => cancelPending(exit.failure ?? SubagentProcessError.make({ operation: "run", message: exit.diagnostic })),
    }),
    // A normal exit drains outstanding settlement. Shutdown must not wait for a full event queue.
    Effect.andThen(withUsageControl(drainUsage)),
    Effect.catchDefect(() => streamDefect("Subagent event processing failed.")),
    Effect.ensuring(
      Effect.sync(() => {
        cancelPending(SubagentProcessError.make({ operation: "run", message: "Subagent backend transport closed." }));
        Queue.endUnsafe(events);
      }),
    ),
    Effect.forkScoped,
  );

  const prompt = Effect.fnUntraced(function* (message: string, kind: "start" | "steer") {
    const steer = kind === "steer";
    const { data } = yield* rpc({ type: "prompt", message, ...(steer && { streamingBehavior: "steer" }) });
    const { disposition } = yield* Protocol.decodeRpcPromptData(data).pipe(
      Effect.mapError(() =>
        steer
          ? processError(
              "deliver guidance to",
              "guidance_outcome_uncertain",
              withGuidance(
                "Subagent returned an unreadable guidance disposition; the guidance may already have applied.",
                "Inspect the run with agent_read before retrying.",
              ),
              uncertainDelivery("command"),
            )
          : processError(
              "start",
              "prompt_outcome_uncertain",
              withGuidanceClause(
                "Subagent did not confirm task admission.\nThe task may already have started",
                "inspect the run with agent_read before retrying.",
              ),
              uncertainDelivery("command"),
            ),
      ),
    );
    if (disposition === "handled")
      return yield* steer
        ? processError(
            "deliver guidance to",
            "guidance_not_delivered",
            "Subagent handled the guidance before it reached the model, for example as a slash command; nothing was queued.",
          )
        : processError(
            "start",
            "prompt_not_delivered",
            "A hook or slash command took the task before the model saw it.\nAn input hook or slash command handled the prompt, so the subagent never started on it.",
          );
    // Guidance queues into a working child but starts a new turn in one that has settled.
    if (steer && disposition === "started") restartTurn();
    return undefined;
  });

  const acknowledgeInput = (
    prefix: string,
    label: string,
    code: string,
    consequence: string,
    evidence: FailureEvidence,
    control: (id: string) => Protocol.LocalPiParentControl,
  ) =>
    ipcAck(prefix, control, () =>
      processError(`await ${label} acknowledgment from`, code, `Subagent did not acknowledge the ${label}; ${consequence}.`, evidence),
    );

  const controls = {
    initialize: Effect.gen(function* () {
      const { data } = yield* rpc({ type: "get_state" }, STARTUP_RPC_TIMEOUT);
      const state = yield* Protocol.decodeRpcStateData(data).pipe(Effect.mapError(() => protocolError("Subagent returned invalid startup state.")));
      yield* withUsageControl(
        Effect.gen(function* () {
          yield* reconcileUsage;
          yield* requireUsageBaseline;
          usageReady = true;
        }),
      );
      const model = Protocol.rpcStateModelId(state.model);
      return {
        ...(model && { model }),
        effort: state.thinkingLevel,
        sessionId: state.sessionId,
        ...(state.sessionFile && {
          sessionFile: state.sessionFile,
          resumeToken: { type: "local-pi-session-file", sessionFile: state.sessionFile } satisfies typeof LocalPiResumeToken.Type,
        }),
      };
    }),
    start: Effect.fnUntraced(function* (message: string, nextAssignmentEpoch: number) {
      yield* requireUsageBaseline;
      const previousAssignmentEpoch = assignmentEpoch;
      const previousTerminal = latestTerminal;
      assignmentEpoch = nextAssignmentEpoch;
      latestTerminal = undefined;
      yield* prompt(message, "start").pipe(
        Effect.tapError((error) =>
          Effect.sync(() => {
            const uncertain = isOutcomeUncertain(error);
            if (!uncertain && assignmentEpoch === nextAssignmentEpoch) {
              assignmentEpoch = previousAssignmentEpoch;
              latestTerminal = previousTerminal;
            }
          }),
        ),
      );
    }),
    steer: (message: string) => withTurnControl(prompt(message, "steer")),
    interrupt: withTurnControl(
      Effect.gen(function* () {
        yield* acknowledgeInput(
          "turn-input-barrier",
          "turn-input barrier",
          "turn_input_barrier_unconfirmed",
          "queue clearing and abort were not sent",
          {},
          (requestId) => ({ channel: "pi-subagents", type: "turn_input_barrier", requestId }),
        );
        // The queue can be confirmed empty even when abort later fails or times out.
        yield* rpc({ type: "clear_queue" }, RPC_TIMEOUT, (reply) => {
          if (reply.success) publishTranscript({ type: "queue_cleared" });
        });
        yield* rpc({ type: "abort" });
      }),
    ),
    reply: (requestId: string, message: string) =>
      withTurnControl(
        acknowledgeInput("parent-reply", "parent reply", "reply_outcome_uncertain", "it may already have applied", uncertainDelivery("reply"), (ackId) => ({
          channel: "pi-subagents",
          type: "parent_reply",
          requestId,
          ackId,
          message,
        })),
      ),
    notifyPeers: (message: string, details?: Schema.Json) =>
      sendWhileOpen(() => child.sendContactControl({ channel: "pi-subagents", type: "peer_notice", message, ...(details !== undefined && { details }) })),
    isSettlementCurrent: (event: BackendEvent) => event === offeredSettlement?.deref(),
    deliverNotification: (message: string, key: string, details?: Schema.Json) =>
      withTurnControl(
        acknowledgeInput(
          "notification",
          "descendant notification",
          "transport_outcome_uncertain",
          "it may already be queued",
          uncertainDelivery("transport"),
          (requestId) => ({ channel: "pi-subagents", type: "proxy_notification", requestId, key, message, ...(details !== undefined && { details }) }),
        ),
      ),
  };

  const { pid, terminate, cleanupVerifier } = child;
  return { pid, events, transcript, awaitExit, controls, acknowledge, terminate, cleanupVerifier, cancelPending };
});

export const localPiBackendDriver = (
  childProcesses: ChildProcessContract,
  // Children run on Pi's Node binary; a fake child boundary that never starts Node replaces the check.
  nodeExecutableCheck: Effect.Effect<void, InvalidSubagentRequestError> = requireNodeExecutable(),
): BackendDriver => ({
  preflight: (model) =>
    isSafeNativeModelSelector(model)
      ? nodeExecutableCheck
      : Effect.fail(invalidRequest("pi_model_unsupported", "Pi model selector is empty, excessive, or unsafe.")),
  spawn: Effect.fn("LocalPiBackend.spawn")(function* (request: BackendLaunchRequest) {
    const { resumeToken, ...launch } = request;
    const resumeSessionFile = resumeToken
      ? (yield* decodeLocalPiResumeToken(resumeToken).pipe(Effect.mapError(() => protocolError("Local Pi received an invalid backend resume token."))))
          .sessionFile
      : undefined;
    const child = yield* childProcesses.spawn({ ...launch, ...(resumeSessionFile && { resumeSessionFile }) });
    return yield* makeLocalPiHandle(child);
  }),
  reclaimRunState: (request) => childProcesses.reclaimRunState(request),
});
