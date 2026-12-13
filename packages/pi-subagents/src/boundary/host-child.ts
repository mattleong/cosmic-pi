import { openRexChildSession, type RexPaneAsks, type RexPanePresenter } from "./host-child-rex.ts";
import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { decodeUnknownOrUndefined } from "pi-cosmic-core/schema/decode";
import * as Schema from "effect/Schema";
import * as Predicate from "effect/Predicate";
import * as Arr from "effect/Array";
import { Type } from "typebox";
import { toolArgumentPreparer } from "pi-cosmic-core/tool-arguments";
import * as Preview from "pi-tool-presentation";
import { bestEffortHostBootstrap } from "pi-cosmic-core/runtime/host-bootstrap";
import { captureSessionHost, invokeBestEffort, invokeHostCallback, isProjectTrusted } from "pi-cosmic-core/host-session";
import { isSubagentChildProcess } from "pi-cosmic-core/host-environment";
import { synchronousRandomUuid } from "pi-cosmic-core/platform/native-crypto";
import { decodeQuestionnaireRequest, QuestionnaireOutcomeSchema } from "pi-ask-user/protocol";
import { makePiManagedRuntime } from "pi-cosmic-core/runtime";
import { makePiSessionRuntimeSlot, type PiSessionHandle } from "pi-cosmic-core/runtime/session-runtime";
import { safeTextPrefix } from "pi-cosmic-core/text";
import { registerSubagentMessageOrigins, registerSubagentMessageRenderers } from "../application/messages.ts";
import type { LocalPiContact, LocalPiParentControl } from "../backend/local-pi-protocol.ts";
import { MAX_PARENT_MESSAGE_CHARS, MAX_TOOL_OUTPUT_CHARS } from "../run/limits.ts";
import { clipUtf8Text } from "../run/state.ts";
import * as Policy from "../run/tool-policy.ts";
import { decodeSubagentProxyResult, encodeSubagentProxyInput, withSubagentProxyParent } from "../tools/proxy-protocol.ts";
import type { SubagentParentContext } from "../run/model.ts";
import { decodeSubagentContract, isSubagentContractTool } from "../tools/contract-schema.ts";
import type { AgentToolInput, SubagentToolInput } from "../tools/schema.ts";
import { registerAgentTools } from "../tools/agent.ts";
import { scriptedAgentSendRefusal } from "../tools/execute-agents.ts";
import { observeAwaitInterruption, withProxyWaitBackstop, type ProxyWaitBackstop } from "../tools/execute-await.ts";
import { askSessionQuestionnaire } from "./host-ask-user.ts";
import {
  CONTACT_PARENT_LABEL,
  contactParentCompactSummary,
  contactParentExpandedContent,
  contactParentRenderers,
  PARENT_REPLY_PREFIX,
} from "../tools/render-parent.ts";
import { registerSubagentTools } from "../tools/subagent.ts";
import { registerSubagentErrorReceipts } from "./host-tool-result.ts";
import { capturePiParentContext, childNestingLevels, consumeRuntimeApiCredentials, registerChildPiFastModeHook } from "./host-child-pi.ts";
import { PEER_NOTICE_MESSAGE_TYPE, registerChildSettle } from "./host-child-settle.ts";
import { parentCorrelations, parentContactRejection } from "./host-child-correlation.ts";
import { openLocalPiChildIpc, ParentContactError, type LocalPiChildIpcChannel } from "./local-pi-ipc.ts";

const MAX_TOOL_REPLY_BYTES = MAX_TOOL_OUTPUT_CHARS - PARENT_REPLY_PREFIX.length;
let nextRequest = 1;

const clipToolReply = (value: string): string => clipUtf8Text(value, MAX_TOOL_REPLY_BYTES);

const decodeProxyFailure = decodeUnknownOrUndefined(
  Schema.fromJsonString(Schema.Struct({ message: Schema.String.check(Schema.isMaxLength(MAX_TOOL_OUTPUT_CHARS)) })),
);

const proxyFailure = (source: string): ParentContactError => {
  const decoded = decodeProxyFailure(source);
  return ParentContactError.make({ message: decoded ? clipToolReply(decoded.message) : "The root subagent coordinator rejected the call." });
};

const ContactParentParameters = Type.Object(
  { kind: Type.Enum(["progress", "question", "warning"] as const), message: Type.String({ minLength: 1, maxLength: MAX_PARENT_MESSAGE_CHARS }) },
  { additionalProperties: false },
);
const prepareContactParentArguments = toolArgumentPreparer(Policy.CONTACT_PARENT_TOOL_NAME, ContactParentParameters);

export interface SubagentChildBridgeBoundaries {
  readonly loadSettings: (cwd: string, projectTrusted: boolean, signal: AbortSignal) => PromiseLike<Preview.CodePreviewSettings | void>;
  readonly openIpc: () => LocalPiChildIpcChannel;
  /** The questionnaires the root shows the user in this session, which only a Rex-hosted child has. */
  readonly paneAsks?: RexPaneAsks | undefined;
}

const LIVE_CHILD_BRIDGE_BOUNDARIES: SubagentChildBridgeBoundaries = { loadSettings: Preview.loadCodePreviewSettings, openIpc: openLocalPiChildIpc };
const encodeQuestionnaireOutcome = Schema.encodeSync(QuestionnaireOutcomeSchema);

const parentContactUnavailable = () => new Error("Parent contact is unavailable for this session.");

type ChildSession = PiSessionHandle<Preview.CodePreviewSchedulerService, never>;

interface ChildSessionInput {
  readonly sessionId: string | undefined;
  detachPaneAsks?: (() => void) | undefined;
  readonly cwd: string;
  readonly projectTrusted: boolean;
  readonly isIdle: () => boolean;
  readonly captureParentContext: () => SubagentParentContext;
  session?: ChildSession | undefined;
}

export function registerSubagentChildBridge(pi: ExtensionAPI, boundaries: SubagentChildBridgeBoundaries = LIVE_CHILD_BRIDGE_BOUNDARIES): void {
  registerSubagentMessageRenderers(pi);
  registerSubagentMessageOrigins(pi);
  const receipts = registerSubagentErrorReceipts(pi);
  registerChildPiFastModeHook(pi, process.env);
  const runtimeApi = consumeRuntimeApiCredentials(process.env);
  if (runtimeApi.apiKey && runtimeApi.provider) pi.registerProvider(runtimeApi.provider, { apiKey: runtimeApi.apiKey });

  // The root's nesting policy for this run, fixed at launch. At the limit, the child registers no
  // tool that starts or manages subagents.
  const nestingLevels = childNestingLevels(process.env);
  // agent_profiles stays deferred, as in the root: tool search loads it and scripts call it.
  const activatedToolNames = Arr.filter(Policy.childCoordinationToolNames(nestingLevels), (name) => name !== Policy.SUBAGENT_TOOL_NAME.models);
  const ipc = boundaries.openIpc();
  const pending = parentCorrelations<string>();
  const pendingProxy = parentCorrelations<AgentToolResult<unknown>>();
  let currentSession: ChildSessionInput | undefined;
  const deliverNotice = registerChildSettle(pi, () => currentSession?.isIdle() ?? false);
  // Descendant notice keys shown by this process. Only in memory: a parent process that dies takes
  // its connection to its children with it.
  const shownNotices = new Set<string>();

  const rejectPending = (): void => {
    pending.rejectAll("The parent subagent supervisor disconnected.");
    pendingProxy.rejectAll("The root subagent coordinator disconnected.");
  };
  const deactivate = (input: ChildSessionInput | undefined): void => {
    receipts.deactivate();
    if (input) {
      input.session = undefined;
      input.detachPaneAsks?.();
      input.detachPaneAsks = undefined;
    }
    if (currentSession === input) currentSession = undefined;
    // Every private name is removed on deactivation, whichever surface this child registered.
    invokeHostCallback(() => pi.setActiveTools(Arr.filter(pi.getActiveTools(), (name) => !Policy.isCoordinationTool(name))), undefined);
    rejectPending();
  };
  const isSessionCurrent = (input: ChildSessionInput): boolean => currentSession === input;
  const forkContact = (session: ChildSession, contact: LocalPiContact): void => {
    session.fork(ipc.sendContact(contact).pipe(Effect.ignore));
  };

  const onControl = (input: ChildSessionInput, message: LocalPiParentControl): void => {
    const { session } = input;
    if (!session?.isCurrent()) return;
    const ack = (type: "proxy_notification_ack" | "parent_reply_ack", requestId: string, ok: boolean) =>
      forkContact(session, { channel: "pi-subagents", type, requestId, ok });
    if (message.type === "proxy_response") {
      const result = message.ok ? decodeSubagentProxyResult(message.payloadJson) : undefined;
      pendingProxy.settle(message.requestId, result ? Effect.succeed(result) : Effect.fail(proxyFailure(message.ok ? "{}" : message.payloadJson)));
      return;
    }
    if (message.type === "proxy_notification") {
      // A repeat is a retry after an uncertain acknowledgement; it was already shown.
      const ok = shownNotices.has(message.key) || deliverNotice(message.message, message.details);
      if (ok) shownNotices.add(message.key);
      return ack("proxy_notification_ack", message.requestId, ok);
    }
    if (message.type === "turn_input_barrier")
      return forkContact(session, { channel: "pi-subagents", type: "turn_input_barrier_ack", requestId: message.requestId });
    if (message.type === "parent_reply") return ack("parent_reply_ack", message.ackId, pending.settle(message.requestId, Effect.succeed(message.message)));
    if (message.type === "peer_notice")
      invokeBestEffort(() =>
        pi.sendMessage(
          { customType: PEER_NOTICE_MESSAGE_TYPE, content: message.message, display: true, ...(message.details !== undefined && { details: message.details }) },
          { deliverAs: "nextTurn", triggerTurn: false },
        ),
      );
  };

  const activate = (input: ChildSessionInput, session: ChildSession, scheduler: Preview.CodePreviewSchedulerServiceContract): void => {
    input.session = session;
    const { isCurrent: current, run } = session;
    const scheduleAnimation: Preview.CompactAnimationScheduler = (interval, tick) =>
      current() ? scheduler.schedule(interval, () => session.publish(tick)) : undefined;
    const cancel = (type: "proxy_cancel" | "contact_cancel", requestId: string) => () => {
      forkContact(session, { channel: "pi-subagents", type, requestId });
    };
    const proxyCall = (params: AgentToolInput | SubagentToolInput, signal?: AbortSignal, onInterruption?: () => void, backstop?: ProxyWaitBackstop) => {
      const encoded = encodeSubagentProxyInput(params);
      if (!current()) return Promise.reject(new Error("Subagent proxy is unavailable for this session."));
      const requestId = `proxy-${process.pid}-${nextRequest++}`;
      // Only management calls carry this session's native facts; the root binds every caller itself.
      const request = Policy.isAgentToolName(encoded.tool) ? encoded : withSubagentProxyParent(encoded, input.captureParentContext());
      const reply = pendingProxy.await(
        requestId,
        ipc.sendContact({ channel: "pi-subagents", type: "proxy_request", requestId, ...request }),
        cancel("proxy_cancel", requestId),
      );
      const guarded = observeAwaitInterruption(withProxyWaitBackstop(reply, backstop), onInterruption);
      return run(guarded, signal).then((result) => {
        if (!current()) throw new Error("Subagent proxy is unavailable for this session.");
        if (
          result.structuredContent !== undefined &&
          (!isSubagentContractTool(encoded.tool) || decodeSubagentContract(encoded.tool)(result.structuredContent) === undefined)
        )
          throw new Error("Subagent proxy returned a mismatched orchestration result.");
        return result;
      });
    };

    const owner = receipts.activate();
    // The root decided the user must answer and found this session's pane open: the
    // questionnaire opens here, through this session's own Ask User, and the answer goes back.
    const presentInPane: RexPanePresenter = (request, signal, shown) => {
      const questionnaire = decodeQuestionnaireRequest(request);
      const { sessionId } = input;
      if (!questionnaire || !sessionId || !current()) return Promise.resolve(undefined);
      // The root asks here on the main agent's behalf; each ask is its own owner.
      const asker = { runId: "root", assignmentEpoch: 0, requestId: synchronousRandomUuid() };
      return run(askSessionQuestionnaire(pi.events, sessionId, questionnaire, asker, () => session.publish(shown), signal)).then(
        (outcome) => (current() ? encodeQuestionnaireOutcome(outcome) : undefined),
        () => undefined,
      );
    };
    try {
      input.detachPaneAsks = boundaries.paneAsks?.listen(presentInPane);
      if (nestingLevels > 0)
        registerSubagentTools(
          pi,
          {
            scheduleAnimation,
            environment: { cwd: input.cwd, projectTrusted: input.projectTrusted },
            proxyCall,
            run: () => Promise.reject(new Error("Nested Pi uses the root coordinator proxy.")),
          },
          { receipts, owner },
        );
      registerAgentTools(pi, {
        execute: (toolInput, scripted, signal) =>
          scripted && toolInput.tool === Policy.AGENT_TOOL_NAME.send
            ? Promise.reject(new Error(scriptedAgentSendRefusal().message))
            : proxyCall(toolInput, signal),
        isScripted: (id) => receipts.isNested(owner, id),
        scheduleAnimation,
        nested: true,
      });
      pi.registerTool(
        Preview.withCodePreviewShell(
          {
            ...contactParentRenderers,
            name: Policy.CONTACT_PARENT_TOOL_NAME,
            label: CONTACT_PARENT_LABEL,
            description: "Send progress, record a non-blocking warning in parent-visible run status, or ask a blocking parent question.",
            parameters: ContactParentParameters,
            prepareArguments: prepareContactParentArguments,
            executionMode: "sequential",
            execute(_toolCallId, params, signal) {
              if (!current()) return Promise.reject(parentContactUnavailable());
              const requestId = `contact-${process.pid}-${nextRequest++}`;
              const send = ipc.sendContact({
                channel: "pi-subagents",
                type: "contact_request",
                requestId,
                kind: params.kind,
                message: safeTextPrefix(params.message, MAX_PARENT_MESSAGE_CHARS),
              });
              const question = params.kind === "question";
              const delivery = question
                ? pending
                    .await(requestId, send, cancel("contact_cancel", requestId), false)
                    .pipe(Effect.map((reply) => `${PARENT_REPLY_PREFIX}${clipToolReply(reply)}`))
                : send.pipe(Effect.as(`Parent received ${params.kind}.`));
              return run(delivery, signal).then(
                (text) => {
                  if (!current()) throw parentContactUnavailable();
                  return { content: [{ type: "text" as const, text }], details: {} };
                },
                question
                  ? (cause: unknown) => {
                      if (signal?.aborted) throw new Error("Parent question was cancelled.");
                      throw parentContactRejection(cause);
                    }
                  : undefined,
              );
            },
          },
          { scheduleAnimation, compactSummary: contactParentCompactSummary, expandedContent: contactParentExpandedContent },
        ),
      );
      if (!current()) throw new Error("Stale child activation.");
      pi.setActiveTools([...new Set([...pi.getActiveTools(), ...activatedToolNames])]);
    } catch {
      if (current()) slot.shutdown().catch(() => undefined);
    }
  };

  const slot = makePiSessionRuntimeSlot({
    makeRuntime: (input: ChildSessionInput) =>
      makePiManagedRuntime(
        pi,
        Layer.effectDiscard(
          Effect.acquireRelease(
            Effect.sync(() =>
              ipc.listen({
                onControl: (message) => onControl(input, message),
                onDisconnect: () => {
                  if (isSessionCurrent(input)) rejectPending();
                },
              }),
            ),
            (detach) =>
              Effect.sync(() => {
                detach();
                rejectPending();
              }),
          ),
        ).pipe(Layer.merge(Preview.CodePreviewSchedulerService.layer)),
      ),
    startup: (input) =>
      bestEffortHostBootstrap("pi-subagents.child-preview-settings", (signal) => boundaries.loadSettings(input.cwd, input.projectTrusted, signal)).pipe(
        Effect.andThen(Preview.CodePreviewSchedulerService),
      ),
    onActivated: activate,
    onDeactivated: deactivate,
    onStartFailure: deactivate,
  });

  pi.on("session_start", (_event, ctx) => {
    deactivate(currentSession);
    const captured = captureSessionHost(ctx);
    if (!Predicate.isTagged(captured, "Captured")) return slot.shutdown();
    const sessionId = invokeHostCallback(() => ctx.sessionManager.getSessionId(), undefined);
    const input: ChildSessionInput = {
      sessionId,
      cwd: captured.cwd,
      projectTrusted: isProjectTrusted(ctx),
      isIdle: () => ctx.isIdle(),
      captureParentContext: () => capturePiParentContext(pi, ctx),
    };
    currentSession = input;
    return slot.start(input, captured.signal).then(() => undefined);
  });

  pi.on("session_shutdown", () => {
    deactivate(currentSession);
    return slot.shutdown();
  });
}

export default function subagentChildBridge(pi: ExtensionAPI): void {
  if (!isSubagentChildProcess()) return;
  // A child Rex hosts is an interactive Pi: the same bridge, over its launcher's socket.
  const rex = openRexChildSession(pi);
  registerSubagentChildBridge(pi, rex ? { ...LIVE_CHILD_BRIDGE_BOUNDARIES, openIpc: () => rex.ipc, paneAsks: rex.paneAsks } : undefined);
}
