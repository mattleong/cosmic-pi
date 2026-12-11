import { fauxAssistantMessage, fauxToolCall, validateToolArguments } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fn from "effect/Function";
import { getTextContent } from "pi-code-previews";
import { captureRegistrations } from "pi-code-previews/testing";
import { temporaryDirectory, toolSchemaPortabilityProblems } from "pi-cosmic-core/testing";
import {
  fauxModels,
  quietLoader,
  quietSettings,
  scopedPrintSession,
} from "pi-cosmic-core/testing/sdk";
import { WRITER_WORKSPACE_MODES } from "../src/config/schema.ts";
import {
  agentArgumentPreparer,
  startToolParameters,
  subagentArgumentPreparer,
  SUBAGENT_FIELD_ALIASES,
  SUBAGENT_TOOL_SCHEMAS,
  workspaceOperationError,
} from "../src/tools/schema.ts";
import { replacementField } from "pi-cosmic-core/tool-arguments";
import { registerSubagentTools } from "../src/tools/subagent.ts";
import * as Str from "effect/String";
import * as Rec from "effect/Record";
import { findOrUndefined } from "pi-cosmic-core/array";

const registeredTools = (nested: boolean) =>
  captureRegistrations((pi) =>
    registerSubagentTools(pi, {
      environment: { cwd: "/project", projectTrusted: false },
      run: () => Promise.reject(new Error("schema-only fixture")),
      ...(nested && { proxyCall: () => Promise.reject(new Error("schema-only fixture")) }),
    }),
  ).tools;

// The shared start schema is the nested one; the root registers its own.
const prepareStart = subagentArgumentPreparer("agent_start");
const rootStartParameters = startToolParameters([]);
const prepareRootStart = subagentArgumentPreparer("agent_start", rootStartParameters);

describe("model-facing tool schemas", () => {
  it.each([false, true])(
    "declares only provider-portable parameter keywords (nested: %s)",
    (nested) => {
      const tools = registeredTools(nested);
      expect(tools.length).toBeGreaterThan(0);
      for (const tool of tools) {
        expect(tool.parameters).toMatchObject({ type: "object" });
        expect(toolSchemaPortabilityProblems(tool.parameters)).toEqual([]);
      }
    },
  );
});

describe("subagent argument preparation", () => {
  it("requires a profile unless the launch names a custom agent", () => {
    for (const prepare of [prepareRootStart, prepareStart]) {
      expect(() =>
        prepare({ agents: [{ task: "Inspect", profile: "explorer" }, { task: "Map" }] }),
      ).toThrow(/agents\[1\].*profile/u);
      for (const selector of [{}, { profile: null }, { profile: "  " }]) {
        expect(() => prepare({ agents: [{ task: "Map", ...selector }] })).toThrow(/profile/u);
      }
    }
    expect(() => prepareStart({ agents: [{ task: "Map", agent: " ", profile: "" }] })).toThrow(
      /profile/u,
    );
    expect(
      prepareStart({ agents: [{ task: "Check", profile: " ", agent: "auth-reviewer" }] }),
    ).toEqual({
      agents: [{ task: "Check", agent: "auth-reviewer" }],
    });
  });

  it("returns Pi's coerced arguments, which Pi's own validation accepts unchanged", () => {
    const prepared = prepareStart({ agents: [{ profile: "explorer", task: 42, name: null }] });
    expect(prepared).toEqual({ agents: [{ profile: "explorer", task: "42" }] });
    expect(
      validateToolArguments(
        {
          name: "agent_start",
          description: "",
          parameters: SUBAGENT_TOOL_SCHEMAS.agent_start.parameters,
        },
        { type: "toolCall", id: "call", name: "agent_start", arguments: prepared },
      ),
    ).toEqual(prepared);
  });

  it("accepts a display name longer than the bound runs keep, which launch cuts", () => {
    const name = Fn.pipe("n", Str.repeat(500));
    expect(prepareStart({ agents: [{ profile: "explorer", task: "Map", name }] })).toEqual({
      agents: [{ profile: "explorer", task: "Map", name }],
    });
  });

  it("drops blank optional text and still rejects blank required text", () => {
    expect(
      prepareStart({ agents: [{ profile: "explorer", task: "Map", name: "  ", agent: "" }] }),
    ).toEqual({ agents: [{ profile: "explorer", task: "Map" }] });
    expect(() =>
      prepareStart({ agents: [{ profile: "explorer", task: " ", name: "Map" }] }),
    ).toThrow(/\[invalid_arguments\][\s\S]*agents\[0\]\.task/u);
  });

  // Pi substitutes `{}` for malformed tool-call JSON before `prepareArguments` runs.
  it.live("rejects malformed tool-call JSON by its missing required fields without executing", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory("pi-tool-arguments-");
      const { fake, models } = yield* fauxModels("subagent-tool-arguments-test");
      const settings = quietSettings();
      const loader = yield* quietLoader({
        cwd: directory,
        agentDir: directory,
        settingsManager: settings,
        noExtensions: true,
        extensionFactories: [
          (pi) =>
            pi.registerTool({
              name: "agent_start",
              label: "agent_start",
              description: "agent_start",
              parameters: SUBAGENT_TOOL_SCHEMAS.agent_start.parameters,
              prepareArguments: prepareStart,
              execute: () => Promise.reject(new Error("malformed arguments must not execute")),
            }),
        ],
      });
      const session = yield* scopedPrintSession({
        cwd: directory,
        agentDir: directory,
        model: fake.getModel(),
        modelRuntime: models,
        settingsManager: settings,
        sessionManager: SessionManager.inMemory(directory),
        resourceLoader: loader,
        tools: ["agent_start"],
      });
      const parseError =
        'Unterminated string in JSON\n\nReceived arguments:\n{"agents":[{"task":"Map';
      fake.setResponses([
        fauxAssistantMessage(
          { ...fauxToolCall("agent_start", {}), argumentsError: parseError },
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("resent"),
      ]);
      yield* Effect.promise(() => session.prompt("start an explorer"));
      expect(fake.getPendingResponseCount()).toBe(0);
      const result = findOrUndefined(session.messages, (message) => message.role === "toolResult");
      expect(result).toMatchObject({ toolName: "agent_start", isError: true });
      const shown = getTextContent(result?.content);
      expect(shown).toMatch(/\[invalid_arguments\][\s\S]*\bagents is required/u);
      expect(shown).toContain("malformed or truncated");
      expect(shown).not.toContain("must not execute");
    }),
  );

  it("rejects an unknown isolation value and names the allowed modes", () => {
    const rejected = () =>
      prepareRootStart({ agents: [{ profile: "explorer", task: "Edit", isolation: "sandbox" }] });
    expect(rejected).toThrow(/\[invalid_arguments\]/u);
    expect(rejected).toThrow(/isolation/u);
    for (const mode of WRITER_WORKSPACE_MODES) expect(rejected).toThrow(mode);
  });

  it("rejects an unknown start-entry key and names it", () => {
    const rejected = () =>
      prepareStart({ agents: [{ task: "Edit", profile: "worker", writes: ["src/a.ts"] }] });
    expect(rejected).toThrow(/\[invalid_arguments\]/u);
    expect(rejected).toThrow(/writes/u);
  });

  it("suggests isolation for workspace-style start keys", () => {
    const accepted = Rec.keys<string, unknown>(
      rootStartParameters.properties.agents.items.properties,
    );
    for (const key of ["workspace", "worktree", "workspace_mode", "writerWorkspaceMode"])
      expect(replacementField(key, accepted, SUBAGENT_FIELD_ALIASES)).toBe("isolation");
  });

  it("rejects isolation from a nested child, which can't start worktree writers", () => {
    expect(() =>
      prepareStart({ agents: [{ task: "Edit", profile: "worker", isolation: "worktree" }] }),
    ).toThrow(/\[invalid_arguments\][\s\S]*isolation/u);
  });
});

describe("agent read arguments", () => {
  const prepareRead = agentArgumentPreparer("agent_read");

  it("lists every agent when agentIds is absent, null, blank, or empty", () => {
    expect(prepareRead({})).toEqual({});
    for (const agentIds of [null, "", "  ", [], ["", "  "]])
      expect(prepareRead({ agentIds, verbose: false })).toEqual({ verbose: false });
  });

  it("keeps named agents, dropping blank entries beside them", () => {
    expect(prepareRead({ agentIds: ["main", " ", "agent-1"], verbose: true })).toEqual({
      agentIds: ["main", "agent-1"],
      verbose: true,
    });
  });

  it("rejects verbose on a listing, which has no status cards to add details to", () => {
    expect(() => prepareRead({ verbose: true })).toThrow(/verbose_without_agents/u);
    expect(() => prepareRead({ agentIds: [], verbose: true })).toThrow(/verbose_without_agents/u);
  });
});

describe("workspace apply arguments", () => {
  const prepareWorkspace = subagentArgumentPreparer("agent_worktree");

  it("accepts a workspace with an optional revision pin", () => {
    for (const args of [
      { action: "apply", workspaceId: "ws-1" },
      { action: "apply", workspaceId: "ws-1", revisionId: "rev-1" },
    ] as const) {
      expect(prepareWorkspace(args)).toEqual(args);
      expect(workspaceOperationError(args)).toBeUndefined();
    }
  });

  it("rejects a missing workspace and real values in fields that belong to other actions", () => {
    expect(() => prepareWorkspace({ action: "apply", workspaceId: "ws-1", force: true })).toThrow(
      /\[invalid_arguments\]/u,
    );
    for (const args of [
      { action: "apply" },
      { action: "revise", workspaceId: "ws-1", message: " " },
      { action: "list", offset: 8 },
      { action: "apply", workspaceId: "ws-1", message: "Ship it." },
      { action: "discard", workspaceId: "ws-1", revisionId: "rev-1" },
      { action: "review", workspaceId: "ws-1", rebase: true },
    ] as const)
      expect(workspaceOperationError(args)).toEqual(expect.any(String));
  });

  it("ignores blank, false, and zero placeholders in fields an action doesn't use", () => {
    for (const args of [
      { action: "list", workspaceId: "ws-1" },
      { action: "list", rebase: false, offset: 0 },
      { action: "review", workspaceId: "ws-1", rebase: false },
      { action: "prepare", workspaceId: "ws-1", revisionId: "rev-1", offset: 0 },
      { action: "apply", workspaceId: "ws-1", rebase: false, offset: 0, message: "" },
      { action: "revise", workspaceId: "ws-1", message: "Fix the test.", offset: 0 },
    ] as const)
      expect(workspaceOperationError(args), args.action).toBeUndefined();
  });
});

describe("await arguments", () => {
  const prepareAwait = subagentArgumentPreparer("agent_await");

  it("accepts a wait without until and leaves an out-of-range timeout to the tool", () => {
    expect(prepareAwait({ runIds: ["agent-1"] })).toEqual({ runIds: ["agent-1"] });
    for (const timeoutSeconds of [0, 2.5, 86_400])
      expect(prepareAwait({ runIds: ["agent-1"], timeoutSeconds })).toEqual({
        runIds: ["agent-1"],
        timeoutSeconds,
      });
  });
});
