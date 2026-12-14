import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as Preview from "pi-tool-presentation";
import { registerExtensionCommand } from "pi-cosmic-core/host-command";
import { isSubagentChildProcess } from "pi-cosmic-core/host-environment";
import { bestEffortHostBootstrap } from "pi-cosmic-core/runtime/host-bootstrap";
import { captureSessionHost, invokeHostCallback, isProjectTrusted, notifyAtHostBoundary } from "pi-cosmic-core/host-session";
import { synchronousRandomUuid } from "pi-cosmic-core/platform/native-crypto";
import { makePiManagedRuntime } from "pi-cosmic-core/runtime";
import { makePiSessionRuntimeSlot, type PiSessionHandle } from "pi-cosmic-core/runtime/session-runtime";
import { acceptsAsyncMessage, captureHistoricalDeliveries, hostAsyncDelivery, registerAskUserMessageOrigins } from "./boundary/host-delivery.ts";
import { createQuestionnaireActivity, type QuestionnaireActivityBridge } from "./boundary/host-activity.ts";
import { registerQuestionnaireCapability } from "./boundary/host-owned-calls.ts";
import { askInSession } from "./boundary/host-askers.ts";
import { registerAsyncAskUserMessageRenderer, registerAsyncAskUserTools, registerScriptedAwaitBoundary } from "./tools/ask-user-async.ts";
import { createAskUserPromptGate } from "./boundary/host-prompt.ts";
import { createAskUserDialogBridge } from "./boundary/host-ui.ts";
import { askUserLayer, type AskUserApplication, type AskUserRuntimeError } from "./layer.ts";
import { asyncBusy, AskUserRuntimeClosedError } from "./questionnaire/errors.ts";
import { AskUserService } from "./questionnaire/service.ts";
import { registerAskUserTool } from "./tools/ask-user.ts";

interface AskUserSessionInput {
  readonly ctx: ExtensionContext;
  readonly cwd: string;
  readonly projectTrusted: boolean;
  readonly generation: string;
  readonly publishesReplay: boolean;
  session?: PiSessionHandle<AskUserApplication, AskUserRuntimeError>;
  activity?: QuestionnaireActivityBridge;
  revokeCapability?: (() => void) | undefined;
}

type PreviewSettingsLoader = (projectCwd: string, projectTrusted: boolean, signal?: AbortSignal) => PromiseLike<Preview.CodePreviewSettings | void>;

export function askUserWithDependencies(pi: ExtensionAPI, loadPreviewSettings: PreviewSettingsLoader = Preview.loadCodePreviewSettings): void {
  const bridge = createAskUserDialogBridge();
  const promptGate = createAskUserPromptGate();
  registerAsyncAskUserMessageRenderer(pi);
  registerScriptedAwaitBoundary(pi);
  const replay = Preview.registerCodePreviewReplay(pi, { command: "ask-user", tools: ["ask_user", "ask_user_async", "ask_user_async_control"] });
  pi.on("ui_prompt_start", () => promptGate.started());
  pi.on("ui_prompt_end", () => promptGate.ended());
  let currentGeneration: string | undefined;
  let historicalDeliveries: ReadonlySet<string> = new Set();

  const slot = makePiSessionRuntimeSlot<AskUserSessionInput, AskUserApplication, never, AskUserRuntimeError, Preview.CodePreviewSchedulerServiceContract>({
    makeRuntime: (input) => {
      const isCurrent = () => input.session?.isCurrent() ?? false;
      input.activity = createQuestionnaireActivity({
        bridge,
        isCurrent,
        run: (effect, signal) =>
          input.session?.run(effect, signal) ?? Promise.reject(AskUserRuntimeClosedError.make({ message: "Questionnaire session was replaced." })),
      });
      return makePiManagedRuntime(
        askUserLayer(input.ctx, bridge, hostAsyncDelivery(pi, input.generation, isCurrent), input.generation, promptGate, input.activity.observer),
        { agentDirectory: getAgentDir, packageName: "pi-ask-user" },
      );
    },
    startup: ({ cwd, projectTrusted }) =>
      bestEffortHostBootstrap("pi-ask-user.preview-settings", (signal) => loadPreviewSettings(cwd, projectTrusted, signal)).pipe(
        Effect.andThen(Preview.CodePreviewSchedulerService),
      ),
    onActivated: (input, session, scheduler) => {
      const registration = replay.beginActivation(session.isCurrent, input.publishesReplay);
      const scheduleAnimation: Preview.CompactAnimationScheduler = (interval, tick) =>
        session.isCurrent() ? scheduler.schedule(interval, () => session.publish(tick)) : undefined;
      const runCurrent = <A, E>(
        effect: Effect.Effect<A, E, AskUserApplication>,
        signal: AbortSignal | undefined,
        message = "The ask-user session runtime is not active.",
      ) => (session.isCurrent() ? session.run(effect, signal) : Promise.reject(AskUserRuntimeClosedError.make({ message })));
      const { ctx } = input;
      const sessionId = invokeHostCallback(() => ctx.sessionManager.getSessionId(), "");
      // A subagent asks its parent, never the user: its session gets no questionnaire tools. One
      // with a screen of its own, which only a Rex-hosted one has, shows there the questionnaires
      // its root sends it, through this capability.
      const child = isSubagentChildProcess();
      if (sessionId && child) {
        input.revokeCapability = invokeHostCallback(
          () =>
            registerQuestionnaireCapability({
              events: pi.events,
              sessionId,
              generation: input.generation,
              isCurrent: session.isCurrent,
              run: (effect, signal) => runCurrent(effect, signal, "The questionnaire session was replaced."),
            }),
          undefined,
        );
      }
      if (!child)
        registerAskUserTool(
          pi,
          (request, signal, shown) =>
            runCurrent(
              askInSession(pi.events, sessionId, request, () => session.publish(() => invokeHostCallback(shown, undefined))),
              signal,
            ),
          scheduleAnimation,
          registration.shell,
        );
      if (ctx.mode === "tui" && !child)
        registerAsyncAskUserTools(
          pi,
          (request, signal) =>
            session.isCurrent() && !promptGate.canQueue()
              ? Promise.reject(asyncBusy())
              : runCurrent(
                  AskUserService.use((service) => service.startAsync(request)),
                  signal,
                ),
          (control, signal, observe) =>
            runCurrent(
              AskUserService.use((service) =>
                service.controlAsync(control, (presence) =>
                  Effect.sync(() => {
                    session.publish(() => invokeHostCallback(() => observe(presence), undefined));
                  }),
                ),
              ),
              signal,
            ),
          scheduleAnimation,
          registration.shell,
        );
      registration.publish();
    },
    onPublished: (input, session) => {
      input.session = session;
      currentGeneration = input.generation;
      bridge.setContext(input.ctx);
      const sessionId = invokeHostCallback(() => input.ctx.sessionManager.getSessionId(), "");
      if (sessionId && session.isCurrent()) invokeHostCallback(() => input.activity?.activate(pi.events, sessionId), undefined);
    },
    onDeactivated: (input) => {
      replay.revokeLive();
      if (input.revokeCapability) invokeHostCallback(input.revokeCapability, undefined);
      invokeHostCallback(() => input.activity?.dispose(), undefined);
      currentGeneration = undefined;
      bridge.clear();
      bridge.setContext(undefined);
    },
    onStartFailure: ({ ctx }) => {
      notifyAtHostBoundary(ctx, "Ask User couldn't start", "warning");
    },
  });

  registerExtensionCommand(pi, {
    name: "ask-user",
    description: "Questionnaires from your agent",
    bare: {
      description: "Resume a hidden questionnaire",
      handler: (_args, ctx) => {
        if (!bridge.resume()) notifyAtHostBoundary(ctx, "No hidden questionnaire to resume", "info");
      },
    },
  });

  const startSession = (ctx: ExtensionContext, publishesReplay: boolean) => {
    historicalDeliveries = captureHistoricalDeliveries(ctx);
    const captured = captureSessionHost(ctx);
    // A subagent's session without a screen has nothing to show a questionnaire on.
    if (!Predicate.isTagged(captured, "Captured") || !ctx.hasUI || (isSubagentChildProcess() && ctx.mode !== "tui")) return slot.shutdown();
    return slot
      .start({ ctx, cwd: captured.cwd, projectTrusted: isProjectTrusted(ctx), generation: synchronousRandomUuid(), publishesReplay })
      .then(() => undefined);
  };
  pi.on("session_start", (_event, ctx) => {
    try {
      return startSession(ctx, true).finally(replay.finishStartup);
    } catch (error) {
      replay.finishStartup();
      throw error;
    }
  });
  pi.on("session_tree", (_event, ctx) => startSession(ctx, false));
  pi.on("context", (event) => ({ messages: Arr.filter(event.messages, (message) => acceptsAsyncMessage(message, currentGeneration, historicalDeliveries)) }));
  registerAskUserMessageOrigins(pi);

  pi.on("session_shutdown", () => {
    replay.retire();
    return slot.shutdown();
  });
}
