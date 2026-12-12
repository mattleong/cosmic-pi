import { getAgentDir, type ExtensionAPI, type ExtensionContext, type SessionShutdownEvent } from "@earendil-works/pi-coding-agent";
import type { Terminal } from "@earendil-works/pi-tui";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fn from "effect/Function";
import * as Predicate from "effect/Predicate";
import type * as Schema from "effect/Schema";
import * as Str from "effect/String";
import {
  CodePreviewSchedulerService,
  type CodePreviewSchedulerServiceContract,
  type CodePreviewSettings,
  loadCodePreviewSettings,
  registerCodePreviewReplay,
} from "pi-code-previews";
import { bestEffortHostBootstrap } from "pi-cosmic-core/runtime/host-bootstrap";
import { captureSessionHost, invokeHostCallback, isProjectTrusted, notifyAtHostBoundary } from "pi-cosmic-core/host-session";
import { makePiManagedRuntime } from "pi-cosmic-core/runtime";
import { makePiSessionRuntimeSlot, type PiSessionRuntimeSlot } from "pi-cosmic-core/runtime/session-runtime";
import { promptSubagentActivityInput, registerSubagentActivity, runSubagentActivityAction } from "../boundary/host-activity.ts";
import { publishQuestionnaireAskers } from "../boundary/host-ask-user.ts";
import { registerActiveRunsPrompt } from "../boundary/host-active-runs-prompt.ts";
import { registerDelegationPrompt } from "../boundary/host-delegation-prompt.ts";
import { questionAnswerReceipts } from "../boundary/host-question-rows.ts";
import { hostNotifier } from "../boundary/host-notifier.ts";
import { notifyStoppedRuns, reportStoppedRuns, type RuntimeRetirement, runsStoppedByReplacement } from "../boundary/host-stopped-runs.ts";
import { registerParentWake } from "../boundary/host-parent-wake.ts";
import { agentMainCapabilities } from "../boundary/host-agent-messages.ts";
import { subagentSessionFooter } from "../boundary/host-session-footer.ts";
import { restoreSessionUsage, sessionUsageRecorder } from "../boundary/host-session-usage.ts";
import { discoverActivityView } from "pi-cosmic-ui/activity/view";
import { openSubagentSessionView } from "../boundary/host-session-view.ts";
import { rexSessionHost } from "../boundary/rex-session-host.ts";
import { registerSubagentErrorReceipts } from "../boundary/host-tool-result.ts";
import { registerUserInputSignal } from "../boundary/host-user-input.ts";
import { subagentProjectionBridge } from "../boundary/host-ui.ts";
import type { SessionProfileRestoreResets } from "../profiles/session-overrides.ts";
import { STARTUP_PROFILE_SET_FLAG } from "../config/startup-profile-set.ts";
import { subagentApplicationLayer, type SubagentApplication, type SubagentRuntimeError } from "../layer.ts";
import type { SubagentProjection } from "../run/model.ts";
import { invalidRequest, userFailureText } from "../run/errors.ts";
import { SubagentProfileService } from "../profiles/service.ts";
import { SubagentService, type SubagentServiceContract } from "../run/service.ts";
import { CONTACT_PARENT_TOOL_NAME, ROOT_TOOL_NAMES, SUBAGENT_TOOL_NAME } from "../run/tool-policy.ts";
import { contactParentToolRenderers } from "../tools/render-parent.ts";
import { executeAgentActionEffect } from "../tools/execute-agents.ts";
import { executeSubagentActionEffect, type SubagentToolRuntime } from "../tools/execute.ts";
import { decodeAgentProxyRequest, decodeSubagentProxyParent, decodeSubagentProxyRequest } from "../tools/proxy-protocol.ts";
import { registerSubagentTools } from "../tools/subagent.ts";
import { registerApplicationCommands } from "./commands.ts";
import { orphanSweepNotice, registerSubagentMessageRenderers, subagentMessageRenderer } from "./messages.ts";
import { createProfileOverrideHandoff } from "./profile-override-handoff.ts";
import { profileReloadHandoff, profileReloadSessionKey, sessionRestoreNotice, type ProfileReloadCapture } from "./profile-reload-handoff.ts";
import { findOrUndefined } from "pi-cosmic-core/array";

const ROOT_TOOL_NAME_SET: ReadonlySet<string> = new Set(ROOT_TOOL_NAMES);
const PARENT_IDLE_CHECK_INTERVAL = "50 millis";

interface SubagentApplicationBoundaries {
  readonly loadSettings: (cwd: string, projectTrusted: boolean, signal?: AbortSignal) => PromiseLike<CodePreviewSettings | void>;
  readonly getAgentDirectory: () => string;
}

const LIVE_APPLICATION_BOUNDARIES: SubagentApplicationBoundaries = { loadSettings: loadCodePreviewSettings, getAgentDirectory: getAgentDir };

type ActivationTrigger = "start" | "reload" | "tree";

interface CapturedActivation {
  readonly ctx: ExtensionContext;
  readonly cwd: string;
  readonly projectTrusted: boolean;
  readonly agentDirectory: string;
  readonly trigger: ActivationTrigger;
  readonly sessionKey?: string | undefined;
  /** `--subagents-profile-set`, read for start and reload activations; /tree keeps its setup. */
  readonly startupProfileSet?: string | undefined;
}

interface PreparedActivation {
  readonly scheduler: CodePreviewSchedulerServiceContract;
  readonly projection: SubagentProjection;
  readonly agents: SubagentToolRuntime["agents"];
  readonly toolPresentation: SubagentToolRuntime["toolPresentation"];
}

const deactivateSubagentTools = (pi: ExtensionAPI, keep?: ReadonlySet<string>) =>
  invokeHostCallback(() => {
    const active = pi.getActiveTools();
    const removed = Arr.filter(active, (name) => ROOT_TOOL_NAME_SET.has(name) && !keep?.has(name));
    if (removed.length) pi.setActiveTools(Arr.filter(active, (name) => !removed.includes(name)));
    return removed;
  }, []);

/**
 * The root registers agent_worktree inactive and declares it once there is a worktree to act on. Pi also restores it on resume and /tree wherever the branch
 * recorded it active.
 */
const activateSubagentTools = (pi: ExtensionAPI, names?: ReadonlyArray<string>) =>
  invokeHostCallback(() => {
    if (names?.length === 0) return;
    const active = pi.getActiveTools();
    if (names) pi.setActiveTools([...new Set([...active, ...names])]);
    else if (!active.includes(SUBAGENT_TOOL_NAME.workspace)) pi.setActiveTools([...active, SUBAGENT_TOOL_NAME.workspace]);
  }, undefined);

/** The authenticated caller's own run, while the service still holds it. */
const callerRun = (service: Pick<SubagentServiceContract, "visibleList">, id: string) =>
  Effect.map(service.visibleList(id), (runs) => findOrUndefined(runs, (run) => run.id === id));

function notifyActivationWarning(ctx: ExtensionContext, message: string): void {
  if (invokeHostCallback(() => ctx.hasUI, false)) notifyAtHostBoundary(ctx, message, "warning");
}

/** The flag's value, trimmed, or undefined when it is absent or blank. */
const startupProfileSetFlag = (pi: ExtensionAPI): string | undefined => {
  const value = invokeHostCallback<unknown>(() => pi.getFlag(STARTUP_PROFILE_SET_FLAG), undefined);
  const trimmed = Predicate.isString(value) ? Str.trim(value) : "";
  return Str.isEmpty(trimmed) ? undefined : trimmed;
};

const startupProfileSetNotice = (issue: string): string => `Subagents ignored --${STARTUP_PROFILE_SET_FLAG}: ${issue}. The saved default applies.`;

export function registerSubagentApplication(pi: ExtensionAPI, boundaries: SubagentApplicationBoundaries = LIVE_APPLICATION_BOUNDARIES): void {
  // Only the root registers it: subagent children never load this application.
  pi.registerFlag(STARTUP_PROFILE_SET_FLAG, { description: "Start subagents with a saved profile set: name, project:name, or global:name", type: "string" });
  const bridge = subagentProjectionBridge(pi.events);
  const answers = questionAnswerReceipts(pi);
  registerSubagentMessageRenderers(pi, (questionId, runId) => {
    if (!questionId) return "historical";
    if (answers.has(questionId)) return "answered";
    return Arr.some(bridge.get().runs, (run) => run.id === runId && run.question?.questionId === questionId) ? "pending" : "historical";
  });
  const replay = registerCodePreviewReplay(pi, { command: "subagents", tools: [...ROOT_TOOL_NAME_SET] });
  const receipts = registerSubagentErrorReceipts(pi);
  const userInput = registerUserInputSignal(pi);
  // One per root Pi: hosted sessions and their panes outlive a runtime replaced by /tree.
  const rexHost = rexSessionHost({
    onResume: (runId, text) => {
      slot
        .run(
          SubagentService.use((service) => service.resume(runId, text)).pipe(
            Effect.asVoid,
            // The words were typed into the session's own pane, so the reason is shown there.
            Effect.catch((error) => Effect.sync(() => rexHost.notify(runId, userFailureText(error)))),
          ),
        )
        .catch(() => rexHost.notify(runId, "This subagent can't be resumed right now"));
    },
  });
  const profileOverrideHandoff = createProfileOverrideHandoff();
  const sessionFooter = subagentSessionFooter(pi.events);
  let releaseActivity: (() => void) | undefined;
  let currentActivation: CapturedActivation | undefined;
  const wake = registerParentWake(pi, {
    projection: bridge.get,
    drain: () => (currentActivation ? slot.run(SubagentService.use((service) => service.awaitParentDrain)).catch(() => undefined) : undefined),
    isIdle: () => currentActivation?.ctx.isIdle() ?? false,
    later: (check) => {
      slot.fork(Effect.sleep(PARENT_IDLE_CHECK_INTERVAL).pipe(Effect.andThen(Effect.sync(check))));
    },
  });
  const notify = hostNotifier(pi, { delivery: wake });
  const retireAskers = publishQuestionnaireAskers(pi.events, {
    sessionId: () => currentActivation?.ctx.sessionManager.getSessionId(),
    runs: () => (currentActivation ? bridge.get().runs : []),
    present: (runId, request, shown, signal) =>
      slot.run(
        Effect.callback<Schema.Json | undefined>((resume) => {
          const withdraw = rexHost.ask(runId, request, { shown, settled: (outcome) => resume(Effect.succeed(outcome)) });
          // The parent's call ended first: the pane stops showing what no one waits on.
          return Effect.suspend(withdraw);
        }),
        signal,
      ),
  });
  let startupFailureTools: ReadonlyArray<string> = [];
  let hasRegisteredTools = false;
  // A reload handoff no runtime has applied yet, and resets no activation has announced: a failed
  // start keeps both, so the session never runs on configuration a dropped override restricted.
  let pendingRestore: ProfileReloadCapture | undefined;
  let unannouncedResets: SessionProfileRestoreResets | undefined;
  let unannouncedStartupIssue: string | undefined;
  let retainingTools = false;

  const disableTools = (): void => {
    startupFailureTools = [...new Set([...startupFailureTools, ...deactivateSubagentTools(pi)])];
  };
  const showSessionFooter = (): void => {
    const session = profileOverrideHandoff.captureSnapshot();
    if (currentActivation && session) sessionFooter.show(currentActivation.ctx, session);
  };
  const detachActivation = (keepTools: boolean): void => {
    // The runtime that owned these runs is ending, so none of their sessions waits behind it.
    rexHost.setParking(false);
    receipts.deactivate();
    releaseActivity?.();
    releaseActivity = undefined;
    if (!keepTools) disableTools();
    currentActivation = undefined;
    sessionFooter.clear();
    bridge.clear();
  };
  registerActiveRunsPrompt(pi, () => (currentActivation ? bridge.get() : undefined));
  registerDelegationPrompt(pi, () => (currentActivation ? profileOverrideHandoff.captureSnapshot()?.effectiveConfig.delegation : undefined));
  const transition = <A>(keep: boolean, change: () => A): A => {
    retainingTools = keep;
    try {
      return change();
    } finally {
      retainingTools = false;
    }
  };

  const slot: PiSessionRuntimeSlot<CapturedActivation, SubagentApplication, SubagentRuntimeError> = makePiSessionRuntimeSlot<
    CapturedActivation,
    SubagentApplication,
    never,
    SubagentRuntimeError,
    PreparedActivation
  >({
    makeRuntime: (activation) => {
      const ownsActivation = slot.captureAuthority();
      const isLive = () => ownsActivation() && currentActivation === activation;
      if (activation.trigger !== "tree") profileOverrideHandoff.clear();
      const owner = profileOverrideHandoff.open();
      if (activation.trigger === "reload") pendingRestore = activation.sessionKey ? profileReloadHandoff.capture(activation.sessionKey) : undefined;
      const restore = pendingRestore;
      const sessionBaseConfig = profileOverrideHandoff.captureBaseConfig();
      let worktreeSeen = false;
      const layer = subagentApplicationLayer({
        rexHost,
        sessionKey: activation.sessionKey,
        sweepPrivateState: activation.trigger === "start",
        cwd: activation.cwd,
        agentDirectory: activation.agentDirectory,
        projectTrusted: activation.projectTrusted,
        ...(sessionBaseConfig && { sessionBaseConfig }),
        initialSessionOverrides: profileOverrideHandoff.capture(),
        restoredSession: restore?.restore,
        reportRestoreResets: (resets) => {
          if (ownsActivation()) unannouncedResets = resets;
        },
        startupProfileSet: activation.startupProfileSet,
        reportStartupProfileSetIssue: (issue) => {
          if (ownsActivation()) unannouncedStartupIssue = issue;
        },
        publishSession: (snapshot) => {
          // The service's first snapshot applies the restore, failing closed, as this session's.
          if (profileOverrideHandoff.publishSnapshot(owner, snapshot) && pendingRestore === restore) pendingRestore = undefined;
          // The footer is presentation; its failure must not fail the committed change.
          if (isLive()) invokeHostCallback(showSessionFooter, undefined);
        },
        publish: (projection) => {
          if (!ownsActivation()) return;
          bridge.publish(projection);
          // Once per runtime, so a user who disables the tool afterwards keeps it disabled.
          if (!worktreeSeen && Arr.some(projection.runs, (run) => run.workspaceId !== undefined)) {
            worktreeSeen = true;
            activateSubagentTools(pi);
          }
        },
        restoredSessionUsage: restoreSessionUsage(activation.ctx),
        // Not gated on activation authority: runs closed while this runtime is replaced still
        // spent their usage in this session.
        recordSessionUsage: sessionUsageRecorder(pi, activation.ctx),
        notify: (notification) => (isLive() ? notify(notification) : { deliveredCompletionKeys: [], actionAccepted: false }),
        recordQuestionAnswer: (questionId) => {
          if (isLive()) answers.record(questionId);
        },
        agentMain: agentMainCapabilities(pi, { wake, session: () => (isLive() ? activation.ctx : undefined) }),
        proxyHandler: Effect.fn("SubagentsExtension.proxyHandler")(function* (service, callerRunId, request) {
          if (!isLive()) return yield* invalidRequest("proxy_caller_disconnected", "The subagent session was replaced.");
          // The authenticated channel names the caller; agent payloads carry no identity.
          const agentInput = yield* Effect.fromResult(decodeAgentProxyRequest(request));
          if (agentInput) {
            const callerCwd = (yield* callerRun(service, callerRunId))?.cwd;
            return yield* executeAgentActionEffect(agentInput, { kind: "run", runId: callerRunId }, false, callerCwd).pipe(
              Effect.provideService(SubagentService, service),
            );
          }
          const decoded = yield* Effect.fromResult(decodeSubagentProxyParent(request));
          const parent = decoded.parentContext ? yield* service.captureLaunchParent(callerRunId, decoded.parentContext) : undefined;
          const input = yield* Effect.fromResult(decodeSubagentProxyRequest(decoded.request));
          const caller = yield* callerRun(service, callerRunId);
          if (!caller) return yield* invalidRequest("parent_run_not_found", "The authenticated caller is no longer registered.");
          return yield* executeSubagentActionEffect(
            pi,
            { cwd: caller.cwd, projectTrusted: activation.projectTrusted, ...(parent && { parentContext: parent.parentContext }) },
            input,
            undefined,
            activation.ctx,
            callerRunId,
            undefined,
            false,
          ).pipe(Effect.provideService(SubagentService, service));
        }),
      });
      return makePiManagedRuntime(pi, layer, { agentDirectory: () => activation.agentDirectory, packageName: "pi-subagents" });
    },
    startup: Effect.fn("SubagentsExtension.startup")(function* (activation) {
      yield* bestEffortHostBootstrap("pi-subagents.preview-settings", (signal) => boundaries.loadSettings(activation.cwd, activation.projectTrusted, signal));
      const projection = yield* SubagentService.use((service) => service.projection);
      const scheduler = yield* CodePreviewSchedulerService;
      // The start schema lists the agents this activation's configuration declares.
      const profiles = yield* SubagentProfileService.use((service) => service.capture);
      return { scheduler, projection, agents: profiles.effectiveConfig.agents, toolPresentation: bridge.bindToolPresentation() };
    }),
    onActivated: (activation, token, prepared) => {
      if (!slot.isCurrent(token)) return;
      const owns = () => slot.isCurrent(token);
      const run: typeof slot.run = (effect, signal) => (owns() ? slot.run(effect, signal) : Promise.reject(new Error("Subagents session was replaced.")));
      const { ctx, cwd, projectTrusted } = activation;
      try {
        const { agents, toolPresentation, scheduler } = prepared;
        const keep = new Set([...invokeHostCallback(() => pi.getActiveTools(), []), ...startupFailureTools]);
        registerSubagentTools(
          pi,
          {
            environment: { cwd, projectTrusted },
            agents,
            toolPresentation,
            scheduleAnimation: (interval, tick) => (owns() ? scheduler.schedule(interval, tick) : undefined),
            run,
            userInput,
          },
          { receipts, owner: receipts.activate() },
          replay.shell,
        );
        if (hasRegisteredTools) deactivateSubagentTools(pi, keep);
        hasRegisteredTools = true;
      } catch {
        disableTools();
        if (!owns()) return;
        notifyActivationWarning(ctx, "Subagents couldn't register their tools");
        if (owns()) slot.shutdown().catch(Fn.constVoid);
        return;
      }
      if (!owns()) {
        disableTools();
        return;
      }
      if (activation.trigger !== "tree") replay.publish();
      bridge.publish(prepared.projection);
      currentActivation = activation;
      showSessionFooter();
      if (unannouncedResets) {
        notifyActivationWarning(ctx, sessionRestoreNotice(unannouncedResets));
        unannouncedResets = undefined;
      }
      if (unannouncedStartupIssue !== undefined) {
        notifyActivationWarning(ctx, startupProfileSetNotice(unannouncedStartupIssue));
        unannouncedStartupIssue = undefined;
      }
      bridge.setContext(ctx);
      // A new session declares agent_worktree only once it has a worktree, which the orphan
      // check below or the first worktree writer supplies. Reload keeps it, and resume and tree
      // keep the loadout Pi restored from the branch.
      activateSubagentTools(
        pi,
        activation.trigger === "start" ? Arr.filter(startupFailureTools, (name) => name !== SUBAGENT_TOOL_NAME.workspace) : startupFailureTools,
      );
      startupFailureTools = [];
      const isCurrent = () => owns() && currentActivation === activation;
      rexHost.setParking(true);
      // A new or reloaded session takes the saved choice; /tree keeps the session's own.
      if (activation.trigger !== "tree")
        run(SubagentProfileService.use((profiles) => profiles.capture))
          .then(({ baseConfig }) => {
            if (isCurrent()) rexHost.setEnabled(baseConfig.sessionHost === "rex");
            return undefined;
          })
          .catch(Fn.constVoid);
      // Once per session start, in the background; the notice reaches only the user. Worktrees
      // the sweep keeps from ended sessions need agent_worktree to adopt or discard them.
      if (activation.trigger === "start")
        run(SubagentService.use((service) => service.sweepOrphanedWorkspaces))
          .then((swept) => {
            if (swept.length > 0 && isCurrent() && invokeHostCallback(() => ctx.hasUI, false)) notifyAtHostBoundary(ctx, orphanSweepNotice(swept), "info");
            return undefined;
          })
          .catch(Fn.constVoid)
          .then(() => run(SubagentService.use((service) => service.workspaceList())))
          .then((listing) => {
            if ((listing.orphans?.size ?? 0) > 0 && isCurrent()) activateSubagentTools(pi);
            return undefined;
          })
          .catch(Fn.constVoid);
      const openView = (runId: string, signal: AbortSignal, terminal?: Terminal) =>
        slot.run(
          openSubagentSessionView({
            ctx,
            events: pi.events,
            runId,
            terminal,
            projection: bridge.get,
            subscribeProjection: bridge.subscribe,
            isCurrent,
            messageRenderer: subagentMessageRenderer,
            childToolRenderers: (name) => (name === CONTACT_PARENT_TOOL_NAME ? contactParentToolRenderers() : undefined),
          }),
          signal,
        );
      const writerView = (runId: string) =>
        rexHost.isEnabled() && rexHost.isAvailable()
          ? findOrUndefined(bridge.get().runs, (candidate) => candidate.id === runId && candidate.writeIntent === "writer")
          : undefined;
      if (activation.sessionKey && owns())
        releaseActivity = registerSubagentActivity({
          events: pi.events,
          sessionId: activation.sessionKey,
          bridge,
          isCurrent,
          input: (selected, action, signal) => slot.run(promptSubagentActivityInput(ctx, selected, action), signal),
          act: (id, request, signal, expected) =>
            slot.run(
              SubagentService.use((service) => runSubagentActivityAction(service, id, request, expected)),
              signal,
            ),
          panes: {
            state: (id) => rexHost.pane(id) ?? (writerView(id) ? "hidden" : undefined),
            toggle: (id) => {
              const writer = writerView(id);
              return writer ? rexHost.toggleWriterView(id, writer.name, (terminal, signal) => openView(id, signal, terminal)) : rexHost.togglePane(id);
            },
            subscribe: rexHost.subscribe,
          },
          open: (runId, signal) =>
            openView(runId, signal).then(() => {
              // Leaving a session returns to the list it was opened from.
              if (isCurrent() && !signal.aborted && activation.sessionKey)
                void discoverActivityView(pi.events, activation.sessionKey)?.open("subagents").catch(Fn.constVoid);
              return undefined;
            }),
        });
      if (!owns()) detachActivation(false);
    },
    onDeactivated: () => detachActivation(retainingTools),
    onStartFailure: (activation) => {
      disableTools();
      notifyActivationWarning(activation.ctx, "Subagents couldn't start; check pi-subagents.json, then run /reload");
    },
  });

  registerApplicationCommands(pi, {
    rexHost,
    run: slot.run,
    current: () => currentActivation,
    captureAuthority: slot.captureAuthority,
    isActive: () => slot.isActive(),
  });

  const resetHandoff = () => {
    pendingRestore = unannouncedResets = unannouncedStartupIssue = undefined;
  };

  const prepareActivation = (ctx: ExtensionContext, trigger: ActivationTrigger): Promise<void> => {
    const tree = trigger === "tree";
    detachActivation(tree);
    const captured = captureSessionHost(ctx);
    if (!Predicate.isTagged(captured, "Captured")) return slot.shutdown();
    const projectTrusted = isProjectTrusted(ctx);
    const agentDirectory = invokeHostCallback<string | undefined>(() => boundaries.getAgentDirectory(), undefined);
    if (agentDirectory === undefined) {
      const shutdown = slot.shutdown();
      notifyActivationWarning(ctx, "Subagents couldn't read this session's environment");
      return shutdown;
    }
    const activation: CapturedActivation = {
      ctx,
      cwd: captured.cwd,
      projectTrusted,
      agentDirectory,
      trigger,
      sessionKey: profileReloadSessionKey(ctx),
      // Read per activation: Pi applies flag values after registration and keeps them across
      // session replacement and reload.
      ...(!tree && { startupProfileSet: startupProfileSetFlag(pi) }),
    };
    const start = () => slot.start(activation, captured.signal);
    return transition(tree, start).then(Fn.constVoid);
  };

  pi.on("session_start", (event, ctx) => {
    try {
      const trigger = event.reason === "reload" ? "reload" : "start";
      if (trigger === "start") {
        profileReloadHandoff.clear();
        resetHandoff();
      }
      return prepareActivation(ctx, trigger).finally(replay.finishStartup);
    } catch (error) {
      replay.finishStartup();
      throw error;
    }
  });

  pi.on("turn_end", () => {
    if (!currentActivation) return;
    bridge.setContext(currentActivation.ctx);
  });

  // Reloading or leaving the session stops every run, so first append pending reports without a
  // turn, then tell the model and the user which runs stop.
  const retireActivation = (ctx: ExtensionContext, cause: RuntimeRetirement): Promise<void> => {
    if (!currentActivation) return Promise.resolve();
    return slot
      .run(SubagentService.use((service) => service.retireDelivery.pipe(Effect.timeoutOption("2 seconds"))))
      .catch(() => undefined)
      .then(() => (currentActivation ? reportStoppedRuns(pi, ctx, runsStoppedByReplacement(bridge.get().runs), cause) : undefined));
  };

  // Pi switches the branch before this event. The runs belong to the branch the user left, so they
  // stop without appending their reports or a notice to the new one; only the user is told.
  pi.on("session_tree", (_event, ctx) => {
    const stopped = currentActivation ? runsStoppedByReplacement(bridge.get().runs) : [];
    return prepareActivation(ctx, "tree").then(() => notifyStoppedRuns(ctx, stopped));
  });

  const shutdownSession = (event: SessionShutdownEvent, ctx: ExtensionContext) => {
    const reload = event.reason === "reload";
    replay.retire();
    const sessionKey = profileReloadSessionKey(ctx) ?? currentActivation?.sessionKey;
    detachActivation(reload);
    if (reload) {
      // A handoff no runtime applied goes back as it came, so the next one restores it instead.
      const authoritative = profileOverrideHandoff.captureAuthoritative();
      if (pendingRestore) pendingRestore.retain();
      else if (sessionKey && authoritative) profileReloadHandoff.publish(sessionKey, authoritative);
    } else profileReloadHandoff.clear();
    resetHandoff();
    profileOverrideHandoff.clear();
    return transition(reload, slot.shutdown);
  };

  pi.on("session_shutdown", (event, ctx) => {
    wake.hold();
    return retireActivation(ctx, event.reason === "reload" ? "reload" : "session")
      .then(() => shutdownSession(event, ctx))
      .finally(() => {
        invokeHostCallback(retireAskers, undefined);
        rexHost.close();
      });
  });
}
