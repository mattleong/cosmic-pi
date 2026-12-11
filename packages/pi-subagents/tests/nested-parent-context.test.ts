import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
  defineTool,
  SessionManager,
  type ExtensionContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  extensionContextFixture,
  modelFixture,
  recordingExtensionHost,
  temporaryDirectory,
} from "pi-cosmic-core/testing";
import { createForkedSession } from "../src/boundary/child-process.ts";
import { registerSubagentChildBridge } from "../src/boundary/host-child.ts";
import { capturePiParentContext } from "../src/boundary/host-child-pi.ts";
import { resolveProfileStart } from "../src/boundary/host-profile-resolution.ts";
import { SubagentService } from "../src/run/service.ts";
import { executeSubagentActionEffect } from "../src/tools/execute.ts";
import { encodeSubagentProxyInput, withSubagentProxyParent } from "../src/tools/proxy-protocol.ts";
import type { SubagentToolInput } from "../src/tools/schema.ts";
import { sessionContextFixture } from "./fixtures/pi-host.ts";
import {
  activateRoot,
  proxyBackend,
  proxyIpcChannel,
  proxyServiceLayer,
} from "./fixtures/proxy-parent.ts";
import { profileLayerFor, request, runViews } from "./run/fixtures/service-harness.ts";
import { issueStyle, settledSummary } from "./tools/fixtures/tool-harness.ts";
import { createSubagentCompactSummary } from "../src/tools/compact-summary.ts";
import * as Arr from "effect/Array";
import { findOrUndefined } from "pi-cosmic-core/array";

const rootModel = modelFixture({
  provider: "openai",
  id: "root-model",
  api: "openai-responses",
  reasoning: true,
  contextWindow: 10_000,
});
const childModel = modelFixture({
  ...rootModel,
  id: "child-model",
  contextWindow: 1_000,
  compat: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true },
});
const changedChildModel = modelFixture({ ...childModel, id: "changed-child-model" });
const models = [rootModel, childModel, changedChildModel];
const modelRegistry = {
  getAvailable: () => models,
  find: (provider: string, id: string) =>
    findOrUndefined(models, (model) => model.provider === provider && model.id === id),
  hasConfiguredAuth: () => true,
  getProviderAuthStatus: () => ({ configured: true, source: "stored" as const }),
};

const contextFor = (session: SessionManager, model = rootModel): ExtensionContext =>
  sessionContextFixture({
    cwd: session.getCwd(),
    model,
    modelRegistry,
    sessionManager: session,
    getContextUsage: () => ({ tokens: 1, contextWindow: 10_000, percent: 0.01 }),
  });

// The first run is the persisted child session whose facts later launches inherit.
const backendFixture = (parent: SessionManager) =>
  proxyBackend((launch, index) => (index === 0 ? parent : SessionManager.inMemory(launch.cwd)));

const profiles = profileLayerFor({
  version: 6,
  defaultProfileSet: "nested",
  profileSets: {
    nested: {
      profiles: {
        oracle: Arr.map([0, 1], () => ({
          model: "parent",
          effort: "default",
          context: "fork",
          writeIntent: "read-only",
        })),
        worker: [{ model: "parent", effort: "default", context: "fresh", writeIntent: "writer" }],
      },
    },
  },
});

const openRoot = (ctx: ExtensionContext, directory: string) =>
  Effect.gen(function* () {
    const host = recordingExtensionHost(
      {},
      {
        getThinkingLevel: () => "low",
        getActiveTools: () => ["read", "bash"],
      },
    );
    return { host, activation: yield* activateRoot(host, ctx, directory) };
  });

describe("authenticated immediate-parent context", () => {
  it.live("uses the child model, effort and findings through public proxy wiring", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory("pi-nested-parent-");
      const root = SessionManager.create(directory, directory);
      root.appendMessage({ role: "user", content: "ROOT-ONLY-HISTORY", timestamp: 1 });
      root.appendMessage(fauxAssistantMessage("Root answer"));
      const child = SessionManager.create(directory, directory);
      child.appendMessage({ role: "user", content: "Child assignment", timestamp: 2 });
      child.appendMessage(fauxAssistantMessage("CHILD-FINDINGS"));
      const findingsLeaf = child.appendMessage({
        role: "toolResult",
        toolCallId: "inspect",
        toolName: "read",
        content: [{ type: "text", text: "CHILD-VERIFICATION" }],
        isError: false,
        timestamp: 3,
      });
      child.appendMessage(fauxAssistantMessage(""));
      const rootCtx = contextFor(root);
      const { host: rootHost, activation } = yield* openRoot(rootCtx, directory);
      const backend = backendFixture(child);
      const layer = proxyServiceLayer({ proxyHandler: activation.proxyHandler }, backend, profiles);
      yield* Effect.gen(function* () {
        const service = yield* SubagentService;
        const parent = yield* service.start(
          request({ cwd: directory, model: "openai/child-model", effort: "medium" }),
        );
        const parentControl = backend.controls[0];
        if (!parentControl) return yield* Effect.die("Parent did not launch");
        let selectedModel: ReturnType<typeof modelFixture> | undefined = childModel;
        let effort: "medium" | "minimal" = "medium";
        let tokens = 10;
        const childCtx = contextFor(child, childModel);
        const liveCtx = extensionContextFixture({
          ...childCtx,
          get model() {
            return selectedModel;
          },
          getContextUsage: () => ({
            tokens,
            contextWindow: selectedModel?.contextWindow ?? 1_000,
            percent: 1,
          }),
        });
        const childTools = new Map<string, ToolDefinition>();
        const childHost = recordingExtensionHost(
          {},
          {
            getThinkingLevel: () => effort,
            getActiveTools: () => ["child-only-tool"],
            registerTool: (tool) => void childTools.set(tool.name, defineTool(tool)),
          },
        );
        // The root launches this child below its nesting limit, so it can start subagents.
        vi.stubEnv("PI_SUBAGENT_NESTING_LEVELS", "2");
        registerSubagentChildBridge(childHost.pi, {
          loadSettings: () => Promise.resolve(),
          openIpc: () => proxyIpcChannel(parentControl.offer),
        });
        vi.unstubAllEnvs();
        yield* Effect.addFinalizer(() =>
          Effect.tryPromise(() =>
            Promise.resolve(childHost.emit("session_shutdown", liveCtx)),
          ).pipe(Effect.ignore),
        );
        yield* Effect.tryPromise(() => Promise.resolve(childHost.emit("session_start", liveCtx)));
        const call = (input: SubagentToolInput) =>
          Effect.tryPromise(() => {
            const tool = childTools.get(input.tool);
            if (!tool) throw new Error(`Missing child tool ${input.tool}`);
            return tool.execute("nested-call", input.args, undefined, undefined, liveCtx);
          });
        yield* call({
          tool: "agent_start",
          args: { agents: [{ task: "Reconstruct decisions", profile: "oracle" }] },
        });
        const oracle = backend.launches[1];
        if (!oracle) return yield* Effect.die("Oracle did not launch");
        expect(oracle).toMatchObject({
          model: "openai/child-model",
          effort: "high",
          context: "fork",
          parentSessionId: child.getSessionId(),
          parentSessionFile: child.getSessionFile(),
          parentLeafId: findingsLeaf,
          activeTools: ["read", "bash"],
        });
        const fork = SessionManager.open(yield* createForkedSession(oracle, directory));
        const inherited = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
          fork.buildSessionContext().messages,
        );
        expect(inherited).toContain("CHILD-FINDINGS");
        expect(inherited).toContain("CHILD-VERIFICATION");
        expect(inherited).not.toContain("ROOT-ONLY-HISTORY");
        expect(
          findOrUndefined(yield* runViews(service), (run) => run.id === oracle.runId)?.parentRunId,
        ).toBe(parent.id);

        selectedModel = changedChildModel;
        effort = "minimal";
        yield* call({
          tool: "agent_start",
          args: { agents: [{ profile: "explorer", task: "Continue bounded analysis" }] },
        });
        expect(backend.launches[2]).toMatchObject({
          model: "openai/changed-child-model",
          effort: "low",
        });
        tokens = 900;
        const oversized = yield* call({
          tool: "agent_start",
          args: { agents: [{ task: "Too much context", profile: "oracle" }] },
        });
        expect(oversized.structuredContent).toMatchObject({
          outcome: "failed",
          launches: [{ failure: { code: "fork_context_too_large" } }],
        });
        expect(backend.launches).toHaveLength(3);
        tokens = 10;
        selectedModel = undefined;
        const missingModel = yield* call({
          tool: "agent_start",
          args: { agents: [{ profile: "explorer", task: "No selected parent model" }] },
        });
        expect(missingModel.structuredContent).toMatchObject({ outcome: "failed" });
        expect(backend.launches).toHaveLength(3);
        // This child is read-only, so admission refuses the writer it asks for.
        selectedModel = childModel;
        const writerArgs = { agents: [{ task: "Apply the fix", profile: "worker" as const }] };
        const writer = yield* call({ tool: "agent_start", args: writerArgs });
        expect(writer.structuredContent).toMatchObject({
          outcome: "failed",
          launches: [{ failure: { code: "read_only_parent_writer_not_supported" } }],
        });
        expect(backend.launches).toHaveLength(3);
        const summary = settledSummary(createSubagentCompactSummary("agent_start"), writerArgs, {
          details: writer.details,
          isError: true,
        });
        expect(summary?.issues?.length).toBeGreaterThan(0);
        expect(issueStyle(summary)).toEqual([]);
        yield* executeSubagentActionEffect(
          rootHost.pi,
          { cwd: directory, projectTrusted: true },
          {
            tool: "agent_start",
            args: {
              agents: [{ profile: "explorer", task: "Root still inherits its own context" }],
            },
          },
          undefined,
          rootCtx,
        );
        expect(backend.launches[3]).toMatchObject({
          model: "openai/root-model",
          effort: "low",
          parentSessionId: root.getSessionId(),
        });
        return undefined;
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live("never substitutes root fork context for an uncaptured parent", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory("pi-nested-no-root-");
      const root = SessionManager.create(directory, directory);
      root.appendMessage({ role: "user", content: "Root is persistable", timestamp: 1 });
      root.appendMessage(fauxAssistantMessage("Root answer"));
      const child = SessionManager.create(directory, directory);
      const rootCtx = contextFor(root);
      const { host, activation } = yield* openRoot(rootCtx, directory);
      const backend = backendFixture(child);
      const layer = proxyServiceLayer({ proxyHandler: activation.proxyHandler }, backend, profiles);
      yield* Effect.gen(function* () {
        const service = yield* SubagentService;
        const parent = yield* service.start(
          request({ cwd: directory, model: "openai/child-model" }),
        );
        const environment = yield* service.captureLaunchParent(parent.id);
        const failure = yield* resolveProfileStart(
          host.pi,
          { task: "Must not inherit root", profile: "oracle" },
          rootCtx,
          { ...environment, projectTrusted: true },
        ).pipe(Effect.flip);
        expect(failure).toMatchObject({ code: "fork_context_unavailable" });
        expect(environment.parentContext.sessionFile).toBeUndefined();
        const childContext = capturePiParentContext(host.pi, contextFor(child, childModel));
        for (const forged of [
          { ...childContext, sessionId: root.getSessionId() },
          { ...childContext, sessionFile: root.getSessionFile() },
        ]) {
          const mismatch = yield* service.captureLaunchParent(parent.id, forged).pipe(Effect.flip);
          expect(mismatch).toMatchObject({ code: "parent_context_mismatch" });
        }
        const ephemeral = yield* service.start(
          request({ cwd: directory, model: "openai/child-model" }),
        );
        const ephemeralParent = yield* service.captureLaunchParent(ephemeral.id);
        const unregisteredFile = yield* service
          .captureLaunchParent(ephemeral.id, {
            ...childContext,
            sessionId: ephemeralParent.parentContext.sessionId,
            sessionFile: root.getSessionFile(),
          })
          .pipe(Effect.flip);
        expect(unregisteredFile).toMatchObject({ code: "parent_context_mismatch" });
        // Authenticated requests without native facts also stay non-forkable at the public handler.
        const bare = yield* activation.proxyHandler(service, parent.id, {
          requestId: "no-parent-context",
          ...encodeSubagentProxyInput({
            tool: "agent_start",
            args: { agents: [{ task: "Missing context", profile: "oracle" }] },
          }),
        });
        expect(bare.structuredContent).toMatchObject({
          outcome: "failed",
          launches: [{ failure: { code: "fork_context_unavailable" } }],
        });
        // A nested launch that asks to fork is refused the same way, never started fresh.
        const requestedFork = yield* activation.proxyHandler(service, parent.id, {
          requestId: "requested-fork",
          ...encodeSubagentProxyInput({
            tool: "agent_start",
            args: { agents: [{ task: "Missing context", profile: "explorer", context: "fork" }] },
          }),
        });
        expect(requestedFork.structuredContent).toMatchObject({
          outcome: "failed",
          launches: [{ failure: { code: "fork_context_unavailable" } }],
        });
        const forged = yield* activation
          .proxyHandler(service, parent.id, {
            requestId: "foreign-session",
            ...withSubagentProxyParent(
              encodeSubagentProxyInput({ tool: "agent_profiles", args: {} }),
              { ...childContext, sessionId: root.getSessionId() },
            ),
          })
          .pipe(Effect.flip);
        expect(forged).toMatchObject({ code: "parent_context_mismatch" });
        expect(backend.launches).toHaveLength(2);
      }).pipe(Effect.provide(layer));
    }),
  );
});
