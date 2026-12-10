import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  loadCodePreviewSettings,
  registerCodePreviewReplay,
  CodePreviewSchedulerService,
  type CodePreviewSchedulerServiceContract,
  type CompactAnimationScheduler,
  type CodePreviewSettings,
} from "pi-code-previews";
import { registerExtensionCommand } from "pi-cosmic-core/host-command";
import { isSubagentChildProcess } from "pi-cosmic-core/host-environment";
import { bestEffortHostBootstrap } from "pi-cosmic-core/runtime/host-bootstrap";
import {
  captureSessionHost,
  invokeHostCallback,
  isProjectTrusted,
  notifyAtHostBoundary,
} from "pi-cosmic-core/host-session";
import { synchronousRandomUuid } from "pi-cosmic-core/platform/native-crypto";
import { makePiManagedRuntime } from "pi-cosmic-core/runtime";
import { makePiSessionRuntimeSlot } from "pi-cosmic-core/runtime/session-runtime";
import {
  acceptsAsyncMessage,
  captureHistoricalDeliveries,
  hostAsyncDelivery,
  registerAskUserMessageOrigins,
} from "./boundary/host-delivery.ts";
import {
  createQuestionnaireActivity,
  type QuestionnaireActivityBridge,
} from "./boundary/host-activity.ts";
import { registerQuestionnaireCapability } from "./boundary/host-owned-calls.ts";
import { askInSession } from "./boundary/host-askers.ts";
import {
  registerAsyncAskUserMessageRenderer,
  registerAsyncAskUserTools,
  registerScriptedAwaitBoundary,
} from "./tools/ask-user-async.ts";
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
  active: boolean;
  activity?: QuestionnaireActivityBridge;
  revokeCapability?: (() => void) | undefined;
}

type PreviewSettingsLoader = (
  projectCwd: string,
  projectTrusted: boolean,
  signal?: AbortSignal,
) => PromiseLike<CodePreviewSettings | void>;

export function askUserWithDependencies(
  pi: ExtensionAPI,
  loadPreviewSettings: PreviewSettingsLoader = loadCodePreviewSettings,
): void {
  const bridge = createAskUserDialogBridge();
  const promptGate = createAskUserPromptGate();
  registerAsyncAskUserMessageRenderer(pi);
  registerScriptedAwaitBoundary(pi);
  const replay = registerCodePreviewReplay(pi, {
    command: "ask-user",
    tools: ["ask_user", "ask_user_async", "ask_user_async_control"],
  });
  pi.on("ui_prompt_start", () => promptGate.started());
  pi.on("ui_prompt_end", () => promptGate.ended());
  let currentGeneration: string | undefined;
  let historicalDeliveries: ReadonlySet<string> = new Set();

  const slot = makePiSessionRuntimeSlot<
    AskUserSessionInput,
    AskUserApplication,
    never,
    AskUserRuntimeError,
    CodePreviewSchedulerServiceContract
  >({
    makeRuntime: (input) => {
      input.activity = createQuestionnaireActivity({
        bridge,
        isCurrent: () => input.active,
        run: (effect, signal) =>
          input.active
            ? slot.run(effect, signal)
            : Promise.reject(
                AskUserRuntimeClosedError.make({ message: "Questionnaire session was replaced." }),
              ),
      });
      return makePiManagedRuntime(
        pi,
        askUserLayer(
          input.ctx,
          bridge,
          hostAsyncDelivery(pi, input.generation, () => input.active),
          input.generation,
          promptGate,
          input.activity.observer,
        ),
        {
          agentDirectory: getAgentDir,
          packageName: "pi-ask-user",
        },
      );
    },
    startup: ({ cwd, projectTrusted }) =>
      bestEffortHostBootstrap("pi-ask-user.preview-settings", (signal) =>
        loadPreviewSettings(cwd, projectTrusted, signal),
      ).pipe(Effect.andThen(CodePreviewSchedulerService)),
    onActivated: (input, token, scheduler) => {
      const scheduleAnimation: CompactAnimationScheduler = (interval, tick) =>
        input.active && slot.isCurrent(token) ? scheduler.schedule(interval, tick) : undefined;
      const runCurrent = <A, E>(
        effect: Effect.Effect<A, E, AskUserApplication>,
        signal: AbortSignal | undefined,
        message = "The ask-user session runtime is not active.",
      ) =>
        slot.isCurrent(token)
          ? slot.run(effect, signal)
          : Promise.reject(AskUserRuntimeClosedError.make({ message }));
      const { ctx } = input;
      input.active = true;
      currentGeneration = input.generation;
      bridge.setContext(ctx);
      const sessionId = invokeHostCallback(() => ctx.sessionManager.getSessionId(), "");
      // A subagent asks its parent, never the user: its session gets no questionnaire tools. One
      // with a screen of its own, which only a Rex-hosted one has, shows there the questionnaires
      // its root sends it, through this capability.
      const child = isSubagentChildProcess();
      if (sessionId)
        invokeHostCallback(() => input.activity?.activate(pi.events, sessionId), undefined);
      if (sessionId && child) {
        input.revokeCapability = invokeHostCallback(
          () =>
            registerQuestionnaireCapability({
              events: pi.events,
              sessionId,
              generation: input.generation,
              isCurrent: () => input.active && slot.isCurrent(token),
              run: (effect, signal) =>
                runCurrent(effect, signal, "The questionnaire session was replaced."),
            }),
          undefined,
        );
      }
      if (!child)
        registerAskUserTool(
          pi,
          (request, signal, shown) =>
            runCurrent(
              askInSession(pi.events, sessionId, request, () =>
                invokeHostCallback(shown, undefined),
              ),
              signal,
            ),
          scheduleAnimation,
          replay.shell,
        );
      if (ctx.mode === "tui" && !child)
        registerAsyncAskUserTools(
          pi,
          (request, signal) =>
            slot.isCurrent(token) && !promptGate.canQueue()
              ? Promise.reject(asyncBusy())
              : runCurrent(
                  AskUserService.use((service) => service.startAsync(request)),
                  signal,
                ),
          (control, signal, observe) =>
            runCurrent(
              AskUserService.use((service) =>
                service.controlAsync(control, (presence) =>
                  Effect.sync(() => invokeHostCallback(() => observe(presence), undefined)),
                ),
              ),
              signal,
            ),
          scheduleAnimation,
          replay.shell,
        );
      if (input.publishesReplay) replay.publish();
    },
    onDeactivated: (input) => {
      input.active = false;
      input.revokeCapability?.();
      input.activity?.dispose();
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
        if (!bridge.resume())
          notifyAtHostBoundary(ctx, "No hidden questionnaire to resume", "info");
      },
    },
  });

  const startSession = (ctx: ExtensionContext, publishesReplay: boolean) => {
    historicalDeliveries = captureHistoricalDeliveries(ctx);
    const captured = captureSessionHost(ctx);
    // A subagent's session without a screen has nothing to show a questionnaire on.
    if (
      !Predicate.isTagged(captured, "Captured") ||
      !ctx.hasUI ||
      (isSubagentChildProcess() && ctx.mode !== "tui")
    )
      return slot.shutdown();
    return slot
      .start({
        ctx,
        cwd: captured.cwd,
        projectTrusted: isProjectTrusted(ctx),
        generation: synchronousRandomUuid(),
        publishesReplay,
        active: false,
      })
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
  pi.on("context", (event) => ({
    messages: Arr.filter(event.messages, (message) =>
      acceptsAsyncMessage(message, currentGeneration, historicalDeliveries),
    ),
  }));
  registerAskUserMessageOrigins(pi);

  pi.on("session_shutdown", () => {
    replay.retire();
    return slot.shutdown();
  });
}
