import * as Predicate from "effect/Predicate";

import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as Effect from "effect/Effect";
import * as MutableRef from "effect/MutableRef";
import { capturedHostSignal, captureHostSignal, invokeHostCallback, isProjectTrusted, notifyAtHostBoundary } from "pi-cosmic-core/host-session";
import { registerExtensionCommand } from "pi-cosmic-core/host-command";
import { forwardAbortSignal, makePiManagedRuntime } from "pi-cosmic-core/runtime";
import { makePiSessionRuntimeSlot, type PiSessionHandle } from "pi-cosmic-core/runtime/session-runtime";
import { decodeCompletedAssistantOutput, emptyTotals, createSessionUsageReader } from "./boundary/host-usage.ts";
import { shutdownHostUiTickers } from "./boundary/host-status.ts";
import { defaultResolvedCosmicUiConfig, type ResolvedCosmicUiConfig } from "./config/schema.ts";
import { createFooterRegistry } from "./footer/registry.ts";
import { cosmicUiApplicationLayer, type CosmicUiApplication, type CosmicUiRuntimeError, type CosmicUiSessionInput } from "./layer.ts";
import { CosmicUiService, createProjection, resetProjection } from "./protocol/service.ts";
import * as Protocol from "./protocol/protocol.ts";
import { registerSettingsCommand } from "./settings/controller.ts";
import { createFooterInstallation } from "./footer/installation.ts";
import { createWorkingRow, type WorkingRowOptions } from "./working/row.ts";
import { ActivityService, type ActivityServiceContract } from "./activity/service.ts";
import { createActivityHost, type ActivityHost } from "./boundary/host-activity.ts";

interface UiSession extends CosmicUiSessionInput {
  readonly activityHost: ActivityHost;
  handle?: PiSessionHandle<CosmicUiApplication, CosmicUiRuntimeError>;
}

export interface CosmicUiApplicationDependencies {
  readonly shutdownHostUiTickers?: () => Promise<void>;
  readonly workingRow?: WorkingRowOptions;
}

const sessionCwd = (ctx: ExtensionContext) =>
  invokeHostCallback(() => {
    const cwd = ctx.cwd;
    return Predicate.isString(cwd) && cwd.length > 0 ? cwd : undefined;
  }, undefined);

export function registerCosmicUiApplication(pi: ExtensionAPI, dependencies: CosmicUiApplicationDependencies = {}): void {
  const shutdownTickers = dependencies.shutdownHostUiTickers ?? shutdownHostUiTickers;
  const projection = createProjection();
  const workingRow = createWorkingRow(dependencies.workingRow);
  let activated: UiSession | undefined;
  let lifecycleGeneration = 0;
  let currentSession: Pick<CosmicUiSessionInput, "context" | "sessionManager"> | undefined;
  let currentPublicationOwner: MutableRef.MutableRef<boolean> | undefined;
  let subscriptions: Array<() => void> = [];
  let publishedHostState: string | undefined;

  const config = (): ResolvedCosmicUiConfig => MutableRef.get(projection).config ?? defaultResolvedCosmicUiConfig();
  /**
   * Admits a context only from the session that started the current one, by its immutable session manager, so late events from a replaced session cannot
   * redirect the replacement's reads.
   */
  const updateContext = (ctx: ExtensionContext): boolean => {
    const session = currentSession;
    if (session === undefined || !invokeHostCallback(() => ctx.sessionManager === session.sessionManager, false)) return false;
    MutableRef.set(session.context, ctx);
    return true;
  };
  const hostState = () => ({ active: footerInstallation.isActive(), ready: activated !== undefined, hidden: [...config().footer.hidden] });
  const publishHostState = () => {
    const state = { version: Protocol.COSMIC_UI_PROTOCOL_VERSION, ...hostState() };
    const key = JSON.stringify(state);
    if (publishedHostState === key) return;
    publishedHostState = key;
    invokeHostCallback(() => pi.events.emit(Protocol.COSMIC_UI_HOST_STATE, state), undefined);
  };
  const registry = createFooterRegistry({ requestRender: () => footerInstallation.requestRender(), sessionActive: () => activated !== undefined });
  const forceRefresh = CosmicUiService.use((service) => service.refreshAll(true));
  const footerInstallation = createFooterInstallation({
    pi,
    registry,
    projection,
    config,
    currentContext: () => (currentSession ? MutableRef.get(currentSession.context) : undefined),
    refreshAfterBranchChange: (ctx) => {
      forkFrom(
        CosmicUiService.use((service) => service.invalidateProbes().pipe(Effect.andThen(service.refreshAll(true)))),
        ctx,
      );
    },
    onActiveChange: publishHostState,
  });

  const retirePublication = (owner = currentPublicationOwner) => {
    if (owner) MutableRef.set(owner, false);
    if (currentPublicationOwner === owner) currentPublicationOwner = undefined;
  };
  const slot = makePiSessionRuntimeSlot<UiSession, CosmicUiApplication, never, CosmicUiRuntimeError, ActivityServiceContract>({
    makeRuntime: (input) =>
      makePiManagedRuntime(
        cosmicUiApplicationLayer(input, {
          exec: (command, args, options) => pi.exec(command, args, options),
          projection,
          requestRender: () => {
            footerInstallation.requestRender();
            publishHostState();
          },
          invalidateContextUsage: footerInstallation.invalidateContextUsage,
          activityHost: input.activityHost,
        }),
        { agentDirectory: getAgentDir, packageName: "pi-cosmic-ui" },
      ),
    startup: Effect.fn("CosmicUiApplication.startup")(function* () {
      yield* CosmicUiService;
      return yield* ActivityService;
    }),
    onActivated: (input, session) => {
      const { context, sessionManager } = input;
      input.handle = session;
      activated = input;
      currentSession = { context, sessionManager };
    },
    onPublished: ({ ctx, context, signal, activityHost }, session, activity) => {
      if (ctx.mode === "tui") workingRow.activate(context);
      invokeHostCallback(() => activityHost.activate(ctx, activity), undefined);
      session.publish(() => footerInstallation.update(ctx));
      session.publish(publishHostState);
      if (ctx.mode === "tui") session.fork(forceRefresh, signal);
    },
    onDeactivated: (input) => {
      const { context, releaseSignal, publicationOwner, activityHost } = input;
      retirePublication(publicationOwner);
      releaseSignal();
      if (currentSession?.context === context) currentSession = undefined;
      workingRow.deactivate();
      activityHost.deactivate();
      footerInstallation.uninstall();
      if (activated === input) {
        activated = undefined;
        registry.clear();
      }
      publishHostState();
    },
    onStartFailure: ({ ctx }) => notifyAtHostBoundary(ctx, "Cosmic UI couldn't start", "warning"),
  });

  registerExtensionCommand(pi, {
    name: "activity",
    description: "Browse session activity and actions",
    bare: {
      description: "Open Activity",
      handler: (_args, ctx) => activated?.handle?.run(activated.activityHost.open(ctx).pipe(Effect.ignore), capturedHostSignal(ctx)),
    },
  });

  const runFrom = <A, E>(effect: Effect.Effect<A, E, CosmicUiService>, ctx: ExtensionContext) => slot.run(effect, capturedHostSignal(ctx));
  const forkFrom = <A, E>(effect: Effect.Effect<A, E, CosmicUiService>, ctx: ExtensionContext) => slot.current()?.fork(effect, capturedHostSignal(ctx));
  const forkGitRefresh = (ctx: ExtensionContext, force?: boolean) =>
    forkFrom(
      CosmicUiService.use((service) => service.refreshGit(force)),
      ctx,
    );

  const ensureSubscriptions = () => {
    if (subscriptions.length) return;
    subscriptions = [
      pi.events.on(Protocol.COSMIC_UI_HOST_QUERY, (data) => {
        const query = invokeHostCallback(() => Protocol.normalizeCosmicUiHostQuery(data), undefined);
        if (query) invokeHostCallback(() => query.respond(hostState()), undefined);
      }),
      pi.events.on(Protocol.COSMIC_UI_FOOTER_UPSERT, (data) => {
        const event = invokeHostCallback(() => Protocol.normalizeCosmicFooterUpsertEvent(data), undefined);
        if (event) registry.upsert(event.owner, event.contribution);
      }),
      pi.events.on(Protocol.COSMIC_UI_FOOTER_REMOVE, (data) => {
        const event = invokeHostCallback(() => Protocol.normalizeCosmicFooterRemoveEvent(data), undefined);
        if (event) registry.remove(event.owner, event.id);
      }),
    ];
  };
  ensureSubscriptions();

  registerSettingsCommand(pi, { config, updateContext, update: footerInstallation.update, run: slot.run, captureAuthority: slot.captureAuthority });

  const beginLifecycle = () => {
    retirePublication();
    return ++lifecycleGeneration;
  };
  const clearRetired = (generation: number, clearRegistry: boolean) => {
    if (generation !== lifecycleGeneration) return;
    currentSession = undefined;
    if (clearRegistry) registry.clear();
    resetProjection(projection);
  };

  pi.on("session_start", (_event, ctx) => {
    const generation = beginLifecycle();
    const cwd = sessionCwd(ctx);
    const sessionManager = cwd === undefined ? undefined : invokeHostCallback(() => ctx.sessionManager, undefined);
    const captured = sessionManager === undefined ? undefined : captureHostSignal(ctx);
    const host = captured && Predicate.isTagged(captured, "Captured") ? captured : undefined;
    const abort = host?.signal === undefined ? undefined : forwardAbortSignal(host.signal);
    if (cwd === undefined || sessionManager === undefined || host === undefined || abort?.signal.aborted) {
      abort?.release();
      return slot.shutdown().then(() => clearRetired(generation, false));
    }
    const releaseSignal = abort?.release ?? (() => undefined);
    const projectTrusted = isProjectTrusted(ctx);
    ensureSubscriptions();
    footerInstallation.uninstall();
    const readUsageTotals = ctx.mode === "tui" ? createSessionUsageReader(sessionManager) : () => undefined;
    const initialTotals = readUsageTotals() ?? emptyTotals();
    resetProjection(projection, initialTotals);
    const context = MutableRef.make(ctx);
    currentSession = { context, sessionManager };
    const publicationOwner = MutableRef.make(true);
    currentPublicationOwner = publicationOwner;
    const activityHost = createActivityHost(
      pi,
      (effect, signal) => {
        input.handle?.fork(effect.pipe(Effect.ignore), signal);
      },
      (effect, signal) => input.handle?.run(effect, signal) ?? Promise.reject(new Error("Activity is not active.")),
    );
    const input: UiSession = {
      ctx,
      context,
      sessionManager,
      cwd,
      signal: abort?.signal,
      releaseSignal,
      initialTotals,
      readUsageTotals,
      projectTrusted,
      publicationOwner,
      activityHost,
    };
    return slot.start(input, abort?.signal).then((token) => {
      if (token !== undefined) return undefined;
      retirePublication(publicationOwner);
      if (currentSession?.context === context) currentSession = undefined;
      return releaseSignal();
    });
  });

  /** Repaints at once; the service reconciles persisted totals and repaints if they changed. */
  const refreshUsage = (ctx: ExtensionContext, refreshGit: boolean) => {
    if (!updateContext(ctx) || ctx.mode !== "tui") return undefined;
    footerInstallation.invalidateContextUsage();
    footerInstallation.requestRender();
    const reconciled = runFrom(
      CosmicUiService.use((service) => service.reconcileUsage()),
      ctx,
    ).catch(() => undefined);
    if (refreshGit) forkGitRefresh(ctx);
    return reconciled;
  };
  pi.on("turn_end", (_event, ctx) => refreshUsage(ctx, true));
  pi.on("session_compact", (_event, ctx) => refreshUsage(ctx, false));
  pi.on("session_tree", (_event, ctx) => refreshUsage(ctx, false));
  pi.on("agent_settled", (_event, ctx) => refreshUsage(ctx, false));
  const renderUpdatedContext = (ctx: ExtensionContext) => {
    if (updateContext(ctx)) footerInstallation.requestRender();
  };
  const invalidateContextUsage = (ctx: ExtensionContext) => {
    if (!updateContext(ctx)) return;
    footerInstallation.invalidateContextUsage();
    footerInstallation.requestRender();
  };
  pi.on("model_select", (_event, ctx) => invalidateContextUsage(ctx));
  pi.on("tool_execution_start", (_event, ctx) => {
    updateContext(ctx);
  });
  pi.on("tool_execution_end", (event, ctx) => {
    if (!updateContext(ctx) || ctx.mode !== "tui") return;
    // Only a shell command can open a pull request, such as with `gh pr create`.
    if (event.toolName === "bash") forkFrom(forceRefresh, ctx);
    else if (event.toolName === "edit" || event.toolName === "write") forkGitRefresh(ctx, true);
  });
  pi.on("thinking_level_select", (_event, ctx) => renderUpdatedContext(ctx));
  pi.on("session_info_changed", (_event, ctx) => renderUpdatedContext(ctx));
  pi.on("agent_start", (_event, ctx) => {
    invalidateContextUsage(ctx);
    workingRow.agentStart();
  });
  pi.on("agent_end", (_event, ctx) => {
    updateContext(ctx);
    workingRow.agentEnd();
  });
  pi.on("ui_prompt_start", (_event, ctx) => {
    if (!workingRow.canPrompt()) return;
    updateContext(ctx);
    workingRow.promptStart();
  });
  pi.on("ui_prompt_end", (_event, ctx) => {
    if (!workingRow.isPrompting()) return;
    updateContext(ctx);
    workingRow.promptEnd();
  });
  pi.on("context_with_system", () => workingRow.callStart());
  pi.on("message_start", (_event, ctx) => invalidateContextUsage(ctx));
  // Context usage derives from persisted entries, which change only at message boundaries, so
  // streamed chunks keep the footer's cached usage.
  pi.on("message_update", (event, ctx) => {
    updateContext(ctx);
    const update = event.assistantMessageEvent;
    if (!update || (update.type !== "text_delta" && update.type !== "thinking_delta" && update.type !== "toolcall_delta")) return;
    workingRow.output(update.delta.length);
  });
  pi.on("message_end", (event, ctx) => {
    if (!updateContext(ctx) || ctx.mode !== "tui") return;
    if (event.message?.role === "assistant") workingRow.callEnd(decodeCompletedAssistantOutput(event.message));
    invalidateContextUsage(ctx);
  });
  pi.on("session_shutdown", () => {
    const generation = beginLifecycle();
    footerInstallation.uninstall();
    for (const unsubscribe of subscriptions.splice(0)) invokeHostCallback(unsubscribe, undefined);
    return Promise.all([slot.shutdown(), shutdownTickers()]).then(() => clearRetired(generation, true));
  });
}
