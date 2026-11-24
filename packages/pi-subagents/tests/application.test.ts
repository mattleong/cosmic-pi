import { fakeActivityHost } from "pi-cosmic-ui/activity/testing";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import * as Effect from "effect/Effect";
import * as Fn from "effect/Function";
import * as Layer from "effect/Layer";
import {
  deferredPromise,
  extensionApiFixture,
  extensionContextFixture,
  plainTheme,
  recordingExtensionHost,
} from "pi-cosmic-core/testing";
import { nodeTemporaryRoot } from "pi-cosmic-core/platform/node-builtins";
import { describe, expect, vi } from "vitest";
import { registerSubagentApplication } from "../src/application/register.ts";
import { SubagentBackendRegistry } from "../src/backend/service.ts";
import * as SubagentLayers from "../src/layer.ts";
import { SubagentService } from "../src/run/service.ts";
import { encodeSubagentProxyInput } from "../src/tools/proxy-protocol.ts";
import { view } from "./fixtures/run-view.ts";
import { decodeCompactToolDetails } from "../src/tools/details-decode.ts";
import {
  completeBaseline,
  profileCandidate,
  profileReloadSlot,
  profileReloadSlotPresent,
  writeProfileReloadSlot,
} from "./fixtures/profiles.ts";
import { SubagentProfileService } from "../src/profiles/service.ts";
import { mountingCustomUi, sessionContextFixture as sessionContext } from "./fixtures/pi-host.ts";
import { describeActivationLifecycle } from "./support/activation-lifecycle.ts";
import { effectTest, settle, step } from "./support/effect-test.ts";
import { nodeFs, nodePath } from "./support/node-builtins.ts";
import { subagentServiceDouble } from "./tools/fixtures/subagent-service-double.ts";
import { fallbackProfileService } from "./tools/fixtures/tool-harness.ts";
import { inertDriver } from "./run/fixtures/run-context.ts";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";

type RegisteredToolSummary = {
  readonly name: string;
  readonly exposure?: string;
  readonly defaultActive?: boolean;
};

// Pi activates direct and model-only tools on registration unless they opt out.
const activatesOnRegistration = (tool: RegisteredToolSummary): boolean =>
  (tool.exposure === undefined || tool.exposure === "direct" || tool.exposure === "model-only") &&
  tool.defaultActive !== false;

const testAgentDirectory = () =>
  nodePath.join(nodeTemporaryRoot(), "pi-subagents-application-tests");

const applicationFixture = (
  overrides: Partial<ExtensionAPI> = {},
  options: Parameters<typeof registerSubagentApplication>[1] = {
    getAgentDirectory: testAgentDirectory,
    loadSettings: () => Promise.resolve(),
  },
) => {
  const host = recordingExtensionHost();
  const recorded = host.pi;
  const pi = extensionApiFixture({
    ...recorded,
    getActiveTools: () => ["read"],
    setActiveTools: vi.fn(),
    sendMessage: vi.fn(),
    ...overrides,
    registerTool: (tool) => {
      overrides.registerTool?.(tool);
      recorded.registerTool(tool);
    },
  });
  registerSubagentApplication(pi, options);
  const subagents = (args: string, ctx: ExtensionCommandContext) => {
    const command = host.commands.get("subagents");
    if (!command) throw new Error("Missing /subagents command");
    return command.handler(args, ctx);
  };
  return { emit: host.emit, tools: host.tools, pi, subagents };
};

const activeToolTracker = (onRegister?: (tool: RegisteredToolSummary) => void) => {
  let active: ReadonlyArray<string> = ["read"];
  const registered: string[] = [];
  /** Registered tools that registration activates. */
  const declared: string[] = [];
  const setActive = (names: ReadonlyArray<string>) => {
    active = [...names];
  };
  return {
    active: () => [...active],
    setActive,
    registered,
    declared,
    overrides: {
      registerTool: (tool: RegisteredToolSummary) => {
        registered.push(tool.name);
        if (activatesOnRegistration(tool)) {
          declared.push(tool.name);
          active = [...new Set([...active, tool.name])];
        }
        onRegister?.(tool);
      },
      getActiveTools: () => [...active],
      setActiveTools: setActive,
    } satisfies Partial<ExtensionAPI>,
  };
};

describeActivationLifecycle("root application", (loadSettings = () => Promise.resolve()) => {
  const tools = activeToolTracker();
  const { emit } = applicationFixture(tools.overrides, {
    getAgentDirectory: testAgentDirectory,
    loadSettings,
  });
  return {
    start: () => emit("session_start", sessionContext()),
    shutdown: () => emit("session_shutdown", sessionContext()),
    registeredToolCount: () => tools.registered.length,
    activeTools: tools.active,
  };
});

const signalledContext = (signal?: AbortSignal) => sessionContext({ signal });

// Gives each runtime a service double and returns the layer options each runtime received.
const withServiceDouble = (service: Parameters<typeof subagentServiceDouble>[0]) => {
  const captured: SubagentLayers.SubagentLayerOptions[] = [];
  const makeLayer = SubagentLayers.subagentApplicationLayer;
  const capture = vi
    .spyOn(SubagentLayers, "subagentApplicationLayer")
    .mockImplementation((options) => {
      captured.push(options);
      return makeLayer(options).pipe(
        Layer.merge(
          Layer.succeed(
            SubagentService,
            subagentServiceDouble({
              projection: Effect.succeed({ revision: 0, runs: [] }),
              retireDelivery: Effect.void,
              ...service,
            }),
          ),
        ),
      );
    });
  return Effect.addFinalizer(() => Effect.sync(() => capture.mockRestore())).pipe(
    Effect.as(captured),
  );
};

/** The profile cards `agent_profiles` returns for `ctx`. */
const profileCards = (
  tools: ReturnType<typeof applicationFixture>["tools"],
  ctx: ExtensionToolContext,
  args: { readonly profile?: string } = {},
) =>
  Effect.promise(() =>
    tools.get("agent_profiles")!.execute("models", args, undefined, undefined, ctx),
  ).pipe(
    Effect.map((result) => {
      const details = decodeCompactToolDetails(result.details);
      return details?.action === "models" ? details.profiles : [];
    }),
  );

const PENDING_REPORT = {
  type: "completed",
  runs: [
    {
      id: "agent-0",
      name: "finished-reader",
      generation: 1,
      outcome: "completed",
      finalText: "Pending report.",
    },
  ],
} as const satisfies Parameters<SubagentLayers.SubagentLayerOptions["notify"]>[0];

/** A TUI session whose application registers again on every reload, as Pi reloads extensions. */
const reloadingApplication = (sessionKey: string) => {
  const tools = activeToolTracker();
  let application = applicationFixture(tools.overrides);
  const notify = vi.fn();
  const ctx = sessionContext(
    {
      hasUI: true,
      mode: "tui",
      isProjectTrusted: () => false,
      ui: { notify },
      model: undefined,
      modelRegistry: { getAvailable: () => [] },
    },
    sessionKey,
  );
  const start = () =>
    settle(() =>
      application.emit("session_start", ctx, { type: "session_start", reason: "reload" }),
    );
  const shutdown = (reason: "reload" | "quit") =>
    settle(() => application.emit("session_shutdown", ctx, { type: "session_shutdown", reason }));
  return {
    ctx,
    tools,
    application: () => application,
    warnings: () => Arr.filter(notify.mock.calls, ([, level]) => level === "warning"),
    start,
    shutdown,
    reload: Effect.fnUntraced(function* () {
      yield* shutdown("reload");
      application = applicationFixture(tools.overrides);
      yield* start();
    }),
  };
};

describe("subagent Pi registration", () => {
  effectTest(
    "retired runtime callbacks cannot publish or notify into the next session",
    function* () {
      const captured: SubagentLayers.SubagentLayerOptions[] = [];
      const makeLayer = SubagentLayers.subagentApplicationLayer;
      const capture = vi
        .spyOn(SubagentLayers, "subagentApplicationLayer")
        .mockImplementation((options) => {
          captured.push(options);
          return makeLayer(options);
        });
      yield* Effect.addFinalizer(() => Effect.sync(() => capture.mockRestore()));
      const activity = fakeActivityHost("authority-session");
      const sendMessage = vi.fn();
      const ctx = sessionContext({ isProjectTrusted: () => false }, "authority-session");
      const { emit } = applicationFixture({ events: activity.events, sendMessage });
      yield* settle(() => emit("session_start", ctx));
      const retired = captured[0]!;
      yield* settle(() => emit("session_tree", ctx));
      const current = captured[1]!;
      current.publish({ revision: 1, runs: [view({ id: "current" })] });
      const before = activity.get();
      retired.publish({ revision: 99, runs: [view({ id: "retired" })] });
      const rejected = retired.notify({
        type: "question",
        id: "retired",
        name: "Retired run",
        requestId: "question",
        message: "No longer relevant",
        generation: 1,
      });
      expect(activity.get()).toBe(before);
      expect(rejected?.actionAccepted).toBe(false);
      expect(sendMessage).not.toHaveBeenCalled();
      const pending = view({
        id: "child",
        parentRunId: "caller",
        state: "waiting_for_parent",
        question: { requestId: "current-question", message: "Proceed?" },
      });
      const send = vi.fn(() =>
        Effect.succeed({
          messageId: "message-1",
          to: pending.id,
          name: pending.name,
          disposition: "answered" as const,
        }),
      );
      const service = subagentServiceDouble({
        visibleList: () => Effect.succeed([view({ id: "caller" }), pending]),
        agentSend: send,
      });
      const replyRequest = encodeSubagentProxyInput({
        tool: "agent_send",
        args: { to: pending.id, message: "Yes" },
      });
      const dispatch = (options: SubagentLayers.SubagentLayerOptions) =>
        options
          .proxyHandler(service, "caller", { ...replyRequest, requestId: "reply" })
          .pipe(
            Effect.provideService(SubagentProfileService, fallbackProfileService),
            Effect.provideService(SubagentBackendRegistry, inertDriver),
          );
      expect(yield* dispatch(retired).pipe(Effect.flip, Effect.orDie)).toMatchObject({
        code: "proxy_caller_disconnected",
      });
      expect(send).not.toHaveBeenCalled();
      yield* dispatch(current).pipe(Effect.orDie);
      expect(send).toHaveBeenCalledWith({ kind: "run", runId: "caller" }, pending.id, "Yes");
      current.notify({
        type: "question",
        id: "current",
        name: "Current run",
        requestId: "question",
        message: "Current question",
        generation: 1,
      });
      expect(sendMessage).toHaveBeenCalled();
      yield* settle(() => emit("session_shutdown", ctx));
    },
  );

  effectTest(
    "reload appends pending reports, then lists the runs it stops, without a turn",
    function* () {
      const order: string[] = [];
      const captured: SubagentLayers.SubagentLayerOptions[] = yield* withServiceDouble({
        retireDelivery: Effect.sync(() => {
          order.push("flush");
          captured.at(-1)!.notify(PENDING_REPORT);
          captured.at(-1)!.publish({
            revision: 1,
            runs: [
              view({ id: "agent-1", name: "parser-review", state: "running" }),
              view({ id: "agent-2", name: "lexer-review", state: "paused" }),
              view({ id: "agent-3", name: "done", state: "completed" }),
            ],
          });
        }),
      });
      const sendMessage = vi.fn<ExtensionAPI["sendMessage"]>((message) => {
        order.push(message.customType);
      });
      const notify = vi.fn();
      const ctx = sessionContext({ hasUI: true, mode: "tui", ui: { notify } }, "retiring-session");
      const { emit } = applicationFixture({ sendMessage });
      yield* settle(() => emit("session_start", ctx));

      yield* settle(() =>
        emit("session_shutdown", ctx, { type: "session_shutdown", reason: "reload" }),
      );
      expect(order).toEqual(["flush", "pi-subagents-completed", "pi-subagents-stopped"]);
      expect(Arr.map(sendMessage.mock.calls, ([, options]) => options?.triggerTurn)).toEqual([
        false,
        false,
      ]);
    },
  );

  effectTest(
    "a tree move stops the runs without adding their reports or a notice to the new branch",
    function* () {
      const flushes: string[] = [];
      const captured: SubagentLayers.SubagentLayerOptions[] = yield* withServiceDouble({
        retireDelivery: Effect.sync(() => {
          flushes.push("flush");
          captured.at(-1)!.notify(PENDING_REPORT);
        }),
      });
      const sendMessage = vi.fn<ExtensionAPI["sendMessage"]>();
      const notify = vi.fn();
      const ctx = sessionContext({ hasUI: true, mode: "tui", ui: { notify } }, "tree-session");
      const { emit } = applicationFixture({ sendMessage });
      yield* settle(() => emit("session_start", ctx));
      captured.at(-1)!.publish({
        revision: 1,
        runs: [
          view({ id: "agent-1", name: "parser-review", state: "running" }),
          view({ id: "agent-2", name: "done", state: "completed" }),
        ],
      });

      yield* settle(() => emit("session_tree", ctx));
      expect(flushes).toEqual([]);
      expect(sendMessage).not.toHaveBeenCalled();
    },
  );

  effectTest("retired tools cannot run against a replacement session", function* () {
    const ctx = sessionContext({ isProjectTrusted: () => false });
    const { emit, tools } = applicationFixture();
    yield* settle(() => emit("session_start", ctx));
    const oldModels = tools.get("agent_profiles");
    expect(oldModels).toBeDefined();
    yield* settle(() => emit("session_tree", ctx));
    const currentModels = tools.get("agent_profiles");
    expect(currentModels).not.toBe(oldModels);
    yield* step(() =>
      expect(oldModels!.execute("old-models", {}, undefined, undefined, ctx)).rejects.toThrow(),
    );
    const currentResult = yield* step(() =>
      currentModels!.execute("current-models", {}, undefined, undefined, ctx),
    );
    expect(currentResult.isError).not.toBe(true);
    yield* settle(() => emit("session_shutdown", ctx));
  });

  effectTest(
    "aborts superseded preview loading and never registers the stale activation",
    function* () {
      const first = deferredPromise();
      const second = deferredPromise();
      const loads: Array<readonly [string, boolean]> = [];
      const signals: AbortSignal[] = [];
      const tools: string[] = [];
      const { emit } = applicationFixture(
        { registerTool: vi.fn((tool: { name: string }) => tools.push(tool.name)) },
        {
          getAgentDirectory: testAgentDirectory,
          loadSettings: (cwd, trust, signal) => {
            loads.push([cwd, trust]);
            if (signal) signals.push(signal);
            return loads.length === 1 ? first.promise : second.promise;
          },
        },
      );

      let firstCwdReads = 0;
      let firstTrustReads = 0;
      const firstContext = extensionContextFixture({
        get cwd() {
          firstCwdReads += 1;
          return `${process.cwd()}/first`;
        },
        signal: undefined,
        get isProjectTrusted() {
          firstTrustReads += 1;
          return () => true;
        },
        hasUI: false,
        mode: "rpc",
      });
      const secondContext = sessionContext({
        cwd: `${process.cwd()}/second`,
        isProjectTrusted: () => false,
      });

      const firstStart = Promise.resolve(emit("session_start", firstContext));
      yield* step(() => vi.waitFor(() => expect(signals).toHaveLength(1)));
      const secondStart = Promise.resolve(emit("session_tree", secondContext));
      yield* step(() =>
        vi.waitFor(() => {
          expect(signals[0]?.aborted).toBe(true);
          expect(signals).toHaveLength(2);
        }),
      );
      second.resolve();
      yield* step(() => secondStart);
      expect(tools.length).toBeGreaterThan(0);
      const winningRegistrationCount = tools.length;
      yield* step(() => firstStart);

      first.resolve();
      yield* step(() => first.promise);
      expect(tools).toHaveLength(winningRegistrationCount);
      expect(loads).toEqual([
        [`${process.cwd()}/first`, true],
        [`${process.cwd()}/second`, false],
      ]);
      expect(firstCwdReads).toBe(1);
      expect(firstTrustReads).toBe(1);
      yield* settle(() => emit("session_shutdown", secondContext));
    },
  );

  effectTest(
    "accumulates partially disabled tool names across failures and clears after success",
    function* () {
      let callInActivation = 0;
      let throwAt = 2;
      const tools = activeToolTracker(() => {
        callInActivation += 1;
        if (callInActivation === throwAt) throw new Error("partial registration");
      });
      const { emit } = applicationFixture(tools.overrides);
      const ctx = sessionContext();
      const start = () => emit("session_start", ctx);

      yield* settle(start);
      expect(tools.active()).toEqual(["read"]);
      callInActivation = 0;
      throwAt = 3;
      yield* settle(start);
      expect(tools.active()).toEqual(["read"]);

      callInActivation = 0;
      throwAt = Number.POSITIVE_INFINITY;
      yield* settle(start);
      expect(tools.active()).toEqual(["read", ...new Set(tools.declared)]);
      yield* settle(() => emit("session_shutdown", ctx));
    },
  );

  effectTest(
    "keeps tools through tree replacement and deactivates them only when activation is lost",
    function* () {
      const tools = activeToolTracker();
      const replacementSettings = deferredPromise();
      let settingsLoads = 0;
      const { emit } = applicationFixture(tools.overrides, {
        getAgentDirectory: testAgentDirectory,
        loadSettings: () => {
          settingsLoads += 1;
          return settingsLoads === 2 ? replacementSettings.promise : Promise.resolve();
        },
      });

      yield* settle(() => emit("session_start", signalledContext()));
      expect(tools.declared.length).toBeGreaterThan(1);
      const disabledName = tools.declared[0]!;
      const expectedActive = () => [
        "read",
        ...new Set(Arr.filter(tools.declared, (name) => name !== disabledName)),
      ];
      tools.setActive(Arr.filter(tools.active(), (name) => name !== disabledName));

      const replacing = Promise.resolve(emit("session_tree", signalledContext()));
      yield* step(() => Promise.resolve());
      expect(tools.active()).toEqual(expectedActive());
      replacementSettings.resolve();
      yield* step(() => replacing);
      expect(tools.active()).toEqual(expectedActive());

      const failedCapture = signalledContext();
      Object.defineProperty(failedCapture, "cwd", {
        get: () => {
          throw new Error("capture failed");
        },
      });
      yield* settle(() => emit("session_tree", failedCapture));
      expect(tools.active()).toEqual(["read"]);
      yield* settle(() => emit("session_start", signalledContext()));
      expect(tools.active()).toEqual(expectedActive());

      const aborted = new AbortController();
      aborted.abort();
      yield* settle(() => emit("session_tree", signalledContext(aborted.signal)));
      expect(tools.active()).toEqual(["read"]);

      yield* settle(() => emit("session_start", signalledContext()));
      expect(tools.active()).toEqual(expectedActive());
      yield* settle(() => emit("session_shutdown", signalledContext()));
      expect(tools.active()).toEqual(["read"]);
    },
  );

  effectTest(
    "restores what a stale reload handoff still decodes and keeps subagents active",
    function* () {
      writeProfileReloadSlot({
        value: {
          version: 2,
          sessionKey: "application-stale-handoff",
          seed: {
            revision: 7,
            overrides: {
              reviewer: { candidates: [profileCandidate("openai/kept")] },
              // A field an earlier version saved and this one no longer knows.
              worker: {
                candidates: [
                  {
                    ...profileCandidate("openai/retired", { writeIntent: "writer" }),
                    runtime: "local",
                  },
                ],
              },
            },
            baseline: completeBaseline("global"),
          },
        },
      });
      const session = reloadingApplication("application-stale-handoff");
      yield* Effect.addFinalizer(() =>
        session
          .shutdown("quit")
          .pipe(
            Effect.ensuring(
              Effect.sync(() => Reflect.deleteProperty(globalThis, profileReloadSlot)),
            ),
          ),
      );
      const profileSources = () =>
        Effect.map(profileCards(session.application().tools, session.ctx), (cards) =>
          Rec.fromEntries(Arr.map(cards, ({ id, source }) => [id, source])),
        );

      yield* session.start();
      expect(session.tools.active()).toContain("agent_start");
      expect(profileReloadSlotPresent()).toBe(false);
      expect(yield* profileSources()).toMatchObject({ reviewer: "session", worker: "global" });
      expect(session.warnings()).toHaveLength(1);

      yield* session.reload();
      expect(session.tools.active()).toContain("agent_start");
      expect(yield* profileSources()).toMatchObject({ reviewer: "session", worker: "global" });
      expect(session.warnings()).toHaveLength(1);
    },
  );

  for (const recovery of ["tree", "reload"] as const)
    effectTest(
      `keeps a dropped read-only route read-only through a failed restoring start and a ${recovery}`,
      function* () {
        const baseline = completeBaseline("global");
        writeProfileReloadSlot({
          value: {
            version: 2,
            sessionKey: "application-failed-restore",
            seed: {
              revision: 3,
              // The session made worker read-only with a route this version can't decode.
              overrides: {
                worker: {
                  candidates: [{ ...profileCandidate("openai/retired"), runtime: "local" }],
                },
              },
              baseline: {
                ...baseline,
                profiles: {
                  ...baseline.profiles,
                  worker: {
                    candidates: [profileCandidate("openai/writer", { writeIntent: "writer" })],
                  },
                },
              },
            },
          },
        });
        const makeLayer = SubagentLayers.subagentApplicationLayer;
        let failing = true;
        const capture = vi
          .spyOn(SubagentLayers, "subagentApplicationLayer")
          .mockImplementation((options) =>
            failing
              ? makeLayer(options).pipe(
                  Layer.provide(Layer.effectDiscard(Effect.die("configuration unavailable"))),
                )
              : makeLayer(options),
          );
        const session = reloadingApplication("application-failed-restore");
        yield* Effect.addFinalizer(() =>
          session.shutdown("quit").pipe(
            Effect.ensuring(
              Effect.sync(() => {
                capture.mockRestore();
                Reflect.deleteProperty(globalThis, profileReloadSlot);
              }),
            ),
          ),
        );
        const workerRoute = () =>
          Effect.map(
            profileCards(session.application().tools, session.ctx, { profile: "worker" }),
            ([worker]) => worker,
          );

        yield* session.start();
        expect(session.tools.active()).not.toContain("agent_start");
        const failureWarnings = session.warnings().length;

        failing = false;
        if (recovery === "tree")
          yield* settle(() => session.application().emit("session_tree", session.ctx));
        else yield* session.reload();
        expect(session.tools.active()).toContain("agent_start");
        expect(profileReloadSlotPresent()).toBe(false);
        const readOnlyWorker = {
          source: "session",
          candidates: [{ model: "openai/writer", writeIntent: "read-only" }],
        };
        expect(yield* workerRoute()).toMatchObject(readOnlyWorker);
        expect(session.warnings()).toHaveLength(failureWarnings + 1);

        yield* session.reload();
        expect(yield* workerRoute()).toMatchObject(readOnlyWorker);
      },
    );

  effectTest(
    "preserves session overrides across tree and reload but clears them for a new session",
    function* () {
      const activeTools = activeToolTracker();
      const registerFreshApplication = () =>
        applicationFixture({ ...activeTools.overrides, getThinkingLevel: () => "high" });
      let { emit, subagents, tools } = registerFreshApplication();

      let component: Component | undefined;
      const ui = {
        notify: vi.fn(),
        confirm: () => Promise.resolve(false),
        custom: mountingCustomUi(plainTheme, (created) => {
          component = created;
        }).custom,
      };
      const contextFor = (sessionId: string) =>
        sessionContext(
          {
            hasUI: true,
            mode: "tui",
            ui,
            model: undefined,
            modelRegistry: { getAvailable: () => [] },
          },
          sessionId,
        );
      const ctx = contextFor("application-reload-session");
      const hasSessionOverride = (context: ExtensionToolContext): Effect.Effect<boolean> =>
        Effect.map(
          profileCards(tools, context),
          Arr.some((profile) => profile.source === "session"),
        );

      yield* settle(() => emit("session_start", ctx, { type: "session_start", reason: "startup" }));
      let editorClosed = false;
      const editing = subagents("profiles", ctx).then(() => {
        editorClosed = true;
        return undefined;
      });
      yield* step(() => vi.waitFor(() => expect(component).toBeDefined()));
      component?.handleInput?.("e");
      component?.handleInput?.("j");
      component?.handleInput?.("\r");
      yield* step(() =>
        vi.waitFor(() =>
          Effect.runPromise(hasSessionOverride(ctx)).then((value) => expect(value).toBe(true)),
        ),
      );
      yield* step(() =>
        vi.waitFor(() => {
          component?.handleInput?.("\u001b");
          expect(editorClosed).toBe(true);
        }),
      );
      yield* step(() => editing);

      yield* settle(() => emit("session_tree", ctx));
      expect(yield* hasSessionOverride(ctx)).toBe(true);

      yield* settle(() =>
        emit("session_shutdown", ctx, { type: "session_shutdown", reason: "reload" }),
      );
      ({ emit, subagents, tools } = registerFreshApplication());
      yield* settle(() => emit("session_start", ctx, { type: "session_start", reason: "reload" }));
      expect(yield* hasSessionOverride(ctx)).toBe(true);

      yield* settle(() =>
        emit("session_shutdown", ctx, { type: "session_shutdown", reason: "reload" }),
      );
      yield* settle(() => emit("session_start", ctx, { type: "session_start", reason: "reload" }));
      expect(yield* hasSessionOverride(ctx)).toBe(true);

      const failedTreeContext = { ...ctx };
      Object.defineProperty(failedTreeContext, "cwd", {
        get: () => {
          throw new Error("tree capture failed");
        },
      });
      yield* settle(() => emit("session_tree", failedTreeContext));
      yield* settle(() =>
        emit("session_shutdown", ctx, { type: "session_shutdown", reason: "reload" }),
      );
      yield* settle(() => emit("session_start", ctx, { type: "session_start", reason: "reload" }));
      expect(yield* hasSessionOverride(ctx)).toBe(true);

      yield* settle(() =>
        emit("session_shutdown", ctx, { type: "session_shutdown", reason: "quit" }),
      );
      const newSessionContext = contextFor("application-new-session");
      yield* settle(() =>
        emit("session_start", newSessionContext, { type: "session_start", reason: "new" }),
      );
      expect(yield* hasSessionOverride(newSessionContext)).toBe(false);
      yield* settle(() =>
        emit("session_shutdown", newSessionContext, { type: "session_shutdown", reason: "quit" }),
      );
    },
  );
});

describe("orphaned workspace sweep notice", () => {
  effectTest(
    "tells only the user which orphans a session start swept, and reload sweeps nothing",
    function* () {
      let sweeps = 0;
      const swept = [
        {
          workspaceId: "swept-workspace",
          sourceRoot: "/repo",
          changedPathCount: 2,
          patchPath: "/agent/subagent-worktrees/swept-workspace/revision.diff",
        },
      ];
      yield* withServiceDouble({
        sweepOrphanedWorkspaces: Effect.sync(() => {
          sweeps += 1;
          return swept;
        }),
      });
      const sendMessage = vi.fn<ExtensionAPI["sendMessage"]>();
      const notify = vi.fn();
      const ctx = sessionContext({ hasUI: true, mode: "tui", ui: { notify } }, "sweep-session");
      const { emit } = applicationFixture({ sendMessage });
      yield* settle(() => emit("session_start", ctx));
      yield* settle(() => Promise.resolve());
      expect(sweeps).toBe(1);
      const notices = Arr.filter(notify.mock.calls, ([text]) =>
        Fn.pipe(String(text), Str.includes("swept-workspace")),
      );
      expect(notices).toHaveLength(1);
      expect(String(notices[0]?.[0])).toContain(swept[0]?.patchPath);
      expect(sendMessage).not.toHaveBeenCalled();

      yield* settle(() =>
        emit("session_shutdown", ctx, { type: "session_shutdown", reason: "reload" }),
      );
      yield* settle(() => emit("session_start", ctx, { type: "session_start", reason: "reload" }));
      yield* settle(() => Promise.resolve());
      expect(sweeps).toBe(1);
      yield* settle(() =>
        emit("session_shutdown", ctx, { type: "session_shutdown", reason: "quit" }),
      );
    },
  );
});

describe("worktree tool activation", () => {
  effectTest("declares agent_worktree once a worktree writer runs", function* () {
    const captured = yield* withServiceDouble({});
    const tools = activeToolTracker();
    const { emit } = applicationFixture(tools.overrides);
    const ctx = sessionContext({}, "worktree-launch-session");
    yield* settle(() => emit("session_start", ctx));
    expect(tools.registered).toEqual(expect.arrayContaining(["agent_profiles", "agent_worktree"]));
    expect(tools.active()).toContain("agent_start");
    expect(tools.active()).not.toContain("agent_worktree");
    expect(tools.active()).not.toContain("agent_profiles");

    captured.at(-1)!.publish({ revision: 1, runs: [view({ id: "reader" })] });
    expect(tools.active()).not.toContain("agent_worktree");
    captured.at(-1)!.publish({
      revision: 2,
      runs: [view({ id: "writer", writeIntent: "writer", workspaceId: "workspace-1" })],
    });
    expect(tools.active()).toContain("agent_worktree");
    yield* settle(() => emit("session_shutdown", ctx));
  });

  effectTest("declares agent_worktree when a session starts beside an orphan", function* () {
    yield* withServiceDouble({
      workspaceList: () =>
        Effect.succeed({
          records: [],
          unavailable: [],
          orphans: new Map([["orphan-1", "adoptable" as const]]),
        }),
    });
    const tools = activeToolTracker();
    const { emit } = applicationFixture(tools.overrides);
    const ctx = sessionContext({}, "worktree-orphan-session");
    yield* settle(() => emit("session_start", ctx));
    yield* step(() => vi.waitFor(() => expect(tools.active()).toContain("agent_worktree")));
    yield* settle(() => emit("session_shutdown", ctx));
  });

  effectTest(
    "a new session in the same process declares agent_worktree only beside an orphan",
    function* () {
      let orphans = new Map<string, "adoptable">();
      let listings = 0;
      const captured = yield* withServiceDouble({
        workspaceList: () =>
          Effect.sync(() => {
            listings += 1;
            return { records: [], unavailable: [], orphans };
          }),
      });
      const tools = activeToolTracker();
      const { emit } = applicationFixture(tools.overrides);
      const replace = (from: ReturnType<typeof sessionContext>, key: string) =>
        Effect.gen(function* () {
          const listed = listings;
          yield* settle(() =>
            emit("session_shutdown", from, { type: "session_shutdown", reason: "new" }),
          );
          const next = sessionContext({}, key);
          yield* settle(() =>
            emit("session_start", next, { type: "session_start", reason: "new" }),
          );
          yield* step(() => vi.waitFor(() => expect(listings).toBe(listed + 1)));
          yield* settle(() => Promise.resolve());
          return next;
        });

      const first = sessionContext({}, "worktree-first-session");
      yield* settle(() => emit("session_start", first));
      captured.at(-1)!.publish({
        revision: 1,
        runs: [view({ id: "writer", writeIntent: "writer", workspaceId: "workspace-1" })],
      });
      expect(tools.active()).toContain("agent_worktree");

      const second = yield* replace(first, "worktree-second-session");
      expect(tools.active()).toContain("agent_start");
      expect(tools.active()).not.toContain("agent_worktree");

      orphans = new Map([["orphan-1", "adoptable"]]);
      const third = yield* replace(second, "worktree-third-session");
      yield* step(() => vi.waitFor(() => expect(tools.active()).toContain("agent_worktree")));
      yield* settle(() => emit("session_shutdown", third));
    },
  );
});

describe("startup profile set flag", () => {
  effectTest(
    "starts and reloads from the flagged set, and warns once when the set can't apply",
    function* () {
      const agentDirectory = nodeFs.mkdtempSync(
        nodePath.join(nodeTemporaryRoot(), "pi-subagents-startup-set-"),
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => nodeFs.rmSync(agentDirectory, { recursive: true, force: true })),
      );
      nodeFs.writeFileSync(
        nodePath.join(agentDirectory, "pi-subagents.json"),
        JSON.stringify({
          version: 6,
          defaultProfileSet: "default",
          profileSets: {
            default: { profiles: { reviewer: profileCandidate("openai/default") } },
            review: { profiles: { reviewer: profileCandidate("openai/flagged") } },
          },
        }),
      );
      let flag: string | undefined = "review";
      const registeredFlags = new Set<string>();
      const tools = activeToolTracker();
      const register = () =>
        applicationFixture(
          {
            ...tools.overrides,
            registerFlag: (name) => registeredFlags.add(name),
            // Pi reports values only for flags an extension registered.
            getFlag: (name) =>
              registeredFlags.has(name) && name === "subagents-profile-set" ? flag : undefined,
          },
          { getAgentDirectory: () => agentDirectory, loadSettings: () => Promise.resolve() },
        );
      let application = register();
      const notify = vi.fn();
      const contextFor = (sessionId: string) =>
        sessionContext(
          {
            hasUI: true,
            mode: "tui",
            isProjectTrusted: () => false,
            ui: { notify },
            model: undefined,
            modelRegistry: { getAvailable: () => [] },
          },
          sessionId,
        );
      const warnings = () => Arr.filter(notify.mock.calls, ([, level]) => level === "warning");
      const reviewerModel = (ctx: ExtensionToolContext) =>
        Effect.map(
          profileCards(application.tools, ctx, { profile: "reviewer" }),
          ([reviewer]) => reviewer?.candidates[0]?.model,
        );
      const reload = (ctx: ReturnType<typeof contextFor>) =>
        Effect.gen(function* () {
          yield* settle(() =>
            application.emit("session_shutdown", ctx, {
              type: "session_shutdown",
              reason: "reload",
            }),
          );
          application = register();
          yield* settle(() =>
            application.emit("session_start", ctx, { type: "session_start", reason: "reload" }),
          );
        });

      const first = contextFor("startup-set-first");
      yield* settle(() =>
        application.emit("session_start", first, { type: "session_start", reason: "startup" }),
      );
      expect(yield* reviewerModel(first)).toBe("openai/flagged");
      yield* settle(() => application.emit("session_tree", first));
      expect(yield* reviewerModel(first)).toBe("openai/flagged");
      yield* reload(first);
      expect(yield* reviewerModel(first)).toBe("openai/flagged");
      expect(warnings()).toEqual([]);

      flag = "missing";
      yield* settle(() =>
        application.emit("session_shutdown", first, { type: "session_shutdown", reason: "new" }),
      );
      const second = contextFor("startup-set-second");
      yield* settle(() =>
        application.emit("session_start", second, { type: "session_start", reason: "new" }),
      );
      expect(yield* reviewerModel(second)).toBe("openai/default");
      expect(warnings()).toHaveLength(1);

      // The reload keeps the session's baseline, so the flag isn't ignored again.
      yield* reload(second);
      expect(yield* reviewerModel(second)).toBe("openai/default");
      expect(warnings()).toHaveLength(1);
      yield* settle(() =>
        application.emit("session_shutdown", second, { type: "session_shutdown", reason: "quit" }),
      );
    },
  );
});
