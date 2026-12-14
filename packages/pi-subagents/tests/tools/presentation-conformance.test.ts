import { beforeEach, expect, it } from "vitest";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { argumentFailureIssue, receivedArguments, withCodePreviewShell } from "pi-tool-presentation";
import {
  animationSchedulerProbe,
  applyPresentationSettings,
  captureRegistrations,
  createToolPresentationHarness,
  issueMessageStyleProblems,
  probeAnimationOwnership,
  withPresentationSettings,
} from "pi-tool-presentation/testing";
import { stripAnsi } from "pi-cosmic-core";
import { piArgumentRejection } from "pi-cosmic-core/testing/sdk";
import type { SubagentToolRuntime } from "../../src/tools/execute.ts";
import { registerSubagentTools } from "../../src/tools/subagent.ts";
import { compactToolDetails } from "../../src/tools/details.ts";
import { CONTACT_PARENT_LABEL, contactParentCompactSummary, contactParentExpandedContent, contactParentRenderers } from "../../src/tools/render-parent.ts";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";

beforeEach(() => applyPresentationSettings({ toolCallCollapsedStyle: "compact", toolCallTiming: false }));
function registered(panel = false, runtime: Partial<SubagentToolRuntime> = {}) {
  return captureRegistrations((pi) =>
    registerSubagentTools(pi, {
      environment: { cwd: "/project", projectTrusted: false },
      run: () => Promise.reject(new Error("render-only fixture")),
      toolPresentation: { beginStart: () => () => undefined, beginAwait: () => () => undefined, isLiveHierarchyAvailable: () => panel },
      ...runtime,
    }),
  ).tools;
}

const named = (name: string) => registered().find((entry) => entry.name === name)!;

it.each(["compact", "preview"] as const)("preserves complete launch tasks in %s expansion", (style) => {
  const tool = withPresentationSettings({ toolCallCollapsedStyle: style }, () => named("agent_start"));
  const task = `${Fn.pipe("Task context. ", Str.repeat(60))}\nTASK_TAIL\n\u009dCONTROL_ADJACENT_EVIDENCE`;
  const input = { agents: [{ name: "Worker", profile: "worker", task, isolation: "worktree" }] };
  const original = structuredClone(input);
  const harness = createToolPresentationHarness(tool, { width: 120 });
  for (const expanded of [false, true, false, true]) {
    harness.call(input, { expanded });
    const text = Arr.join(harness.render(), "\n");
    for (const evidence of ["TASK_TAIL", "CONTROL_ADJACENT_EVIDENCE"]) expect(Fn.pipe(text, Str.includes(evidence))).toBe(expanded);
    expect(text).not.toContain("\u009d");
  }
  expect(input).toEqual(original);
});

it("renders a launch whose optional fields arrive as null", () => {
  const tool = withPresentationSettings({ toolCallCollapsedStyle: "preview" }, () => named("agent_start"));
  const harness = createToolPresentationHarness(tool, { width: 120 });
  for (const expanded of [false, true]) {
    harness.call({ agents: [{ name: null, agent: null, profile: null, task: "NULL_FIELDS_TASK" }] }, { expanded });
    const text = Arr.join(harness.render(), "\n");
    expect(text).toContain("NULL_FIELDS_TASK");
  }
});

it("retains malformed and historical evidence through expansion for every root registration", () => {
  for (const tool of registered()) {
    const harness = createToolPresentationHarness(tool);
    for (const expanded of [false, true, false, true]) {
      harness.call({}, { expanded });
      harness.result({ content: [{ type: "text", text: "historical evidence sentinel" }], details: { version: -1 } }, { expanded });
      for (const width of [32, 100]) {
        const rows = harness.render(width);
        if (expanded) expect(Arr.join(rows, "\n")).toContain("historical evidence sentinel");
      }
    }
  }
});

it.each(["compact", "preview"] as const)("explains Pi's rejection of malformed arguments in %s style and keeps all of it expanded", (style) => {
  applyPresentationSettings({ toolCallCollapsedStyle: style });
  for (const tool of registered()) {
    // Malformed tool-call JSON reaches the renderers as `{}` with Pi's own rejection text.
    const rejection = piArgumentRejection(tool, '{"agents":[{"task":"Map the auth flow');
    const issue = argumentFailureIssue(rejection);
    expect(issueMessageStyleProblems(issue?.message ?? "")).toEqual([]);
    const [collapsed, expanded] = Arr.map(
      createToolPresentationHarness(tool, { width: 200 }).cycle(
        {},
        { content: [{ type: "text", text: rejection }], details: {} },
        { states: [false, true], overrides: () => ({ isError: true, isPartial: false }) },
      ),
      (frame) => stripAnsi(frame.text),
    );
    expect(collapsed, tool.name).toContain(issue?.message);
    expect(collapsed, tool.name).not.toContain(Str.split(rejection, "\n")[0]);
    // As for a rejected builtin, expansion keeps the issue's detail and the echoed arguments
    // without repeating Pi's own wording of them.
    for (const line of [...Str.split(issue?.detail ?? "", "\n"), ...Str.split(receivedArguments(rejection) ?? "", "\n")])
      expect(expanded, tool.name).toContain(line);
    expect(expanded, tool.name).not.toContain(Str.split(rejection, "\n")[0]);
  }
});

const contactParent = () =>
  withCodePreviewShell(
    defineTool({
      ...contactParentRenderers,
      name: "agent_contact_parent",
      label: CONTACT_PARENT_LABEL,
      description: CONTACT_PARENT_LABEL,
      parameters: Type.Object({}),
      execute: () => Promise.reject(new Error("render-only fixture")),
    }),
    { compactSummary: contactParentCompactSummary, expandedContent: contactParentExpandedContent },
  );

const heading = (rows: string) => Str.trimEnd(Str.split(rows, "\n")[0] ?? "");

it("names only the tool for a call Pi rejected as malformed JSON, not for one that ran", () => {
  applyPresentationSettings({ toolCallCollapsedStyle: "preview", pathIcons: "off" });
  for (const tool of [...registered(), contactParent()]) {
    const callRows = (overrides: { expanded: boolean; isError: boolean; durationMs?: number }) => {
      const component = createToolPresentationHarness(tool, { width: 120 }).call(
        {},
        { isPartial: false, executionStarted: true, durationMs: undefined, ...overrides },
      );
      return Str.trim(stripAnsi(component === undefined ? "" : Arr.join(component.render(120), "\n")));
    };
    for (const expanded of [false, true]) {
      // Pi parses malformed tool-call JSON as `{}` and records a duration only for calls that ran,
      // so defaults that `{}` implies describe only an executed call.
      expect(Str.toLowerCase(callRows({ expanded, isError: true })), tool.name).toBe(Str.toLowerCase(tool.label));
      // A call still running adds its status beneath the heading, so only the headings compare.
      expect(heading(callRows({ expanded, isError: true, durationMs: 12 })), tool.name).toBe(heading(callRows({ expanded, isError: false, durationMs: 12 })));
    }
  }
});

it("preserves host-flagged uncertainty and exact input through compact expansion", () => {
  const tool = named("agent_lifecycle");
  const details = compactToolDetails({
    action: "interrupt",
    runs: [],
    actionFailures: [
      {
        id: "exact-unique-target-input",
        code: "interrupt_outcome_uncertain",
        unconfirmed: true,
        message: "The pause request may already have applied. Do not resend.",
      },
    ],
  });
  const result = { content: [{ type: "text" as const, text: "full output beyond bounded projection; middleware evidence" }], details };
  const original = structuredClone(result);
  const harness = createToolPresentationHarness(tool, { width: 160 });
  for (const { expanded, text } of harness.cycle({ action: "interrupt", runIds: ["exact-unique-target-input"] }, result, {
    overrides: () => ({ isError: true }),
  })) {
    expect(text).toMatch(/confirm/i);
    expect(text).not.toMatch(/\bfail(?:ed|ure)?\b|\bsent\b/i);
    expect(Fn.pipe(text, Str.includes("interrupt_outcome_uncertain"))).toBe(expanded);
    expect(Fn.pipe(text, Str.includes("Do not resend"))).toBe(expanded);
    expect(Fn.pipe(text, Str.includes("exact-unique-target-input"))).toBe(expanded);
    // A decoded receipt's issues carry each failure; the agent's own text isn't drawn.
    expect(text).not.toContain("full output beyond bounded projection; middleware evidence");
  }
  expect(result).toEqual(original);
});
it("animates with the registering owner and releases the ticker on settlement", () => {
  const scheduler = animationSchedulerProbe();
  const tools = registered(false, { scheduleAnimation: scheduler.schedule });
  const [report] = probeAnimationOwnership(tools, scheduler, {
    filter: (tool) => tool.name === "agent_lifecycle",
    args: () => ({ action: "stop", runIds: ["agent-1"] }),
    result: () => ({ content: [], details: compactToolDetails({ action: "stop", runs: [] }) }),
  });
  expect(report?.scheduled).toBeGreaterThan(0);
  expect(report).toMatchObject({ invalidated: true, stops: 1 });
});

it("uses the session scheduler for an expanded partial await even when timing is off", () => {
  const scheduler = animationSchedulerProbe();
  const tool = registered(false, { scheduleAnimation: scheduler.schedule }).find((entry) => entry.name === "agent_await")!;
  const row = createToolPresentationHarness(tool);
  const args = { runIds: ["agent-1"] };
  const output = { content: [], details: undefined };
  row.call(args, { executionStarted: true, isPartial: true, expanded: true });
  row.result(output, { isPartial: true, expanded: true });
  row.render();
  expect(scheduler.scheduled).toBe(1);
  row.result(output, { isPartial: false });
  expect(scheduler.stops).toBe(1);
});

it("shows every call argument once a call is expanded", () => {
  const agentIds = ["agent-0000000001", "agent-0000000002", "agent-0000000003", "agent-0000000004"];
  type Result = Parameters<ReturnType<typeof createToolPresentationHarness>["result"]>[0];
  const cases: ReadonlyArray<readonly [name: string, args: object, evidence: ReadonlyArray<string>, result?: Result, isError?: boolean]> = [
    ["agent_lifecycle", { action: "stop", runIds: ["RUN_ID_SENTINEL"] }, ["RUN_ID_SENTINEL"]],
    ["agent_await", { runIds: ["AWAITED_SENTINEL"], until: "any_finished", timeoutSeconds: 90 }, ["AWAITED_SENTINEL", "90"]],
    [
      "agent_worktree",
      { action: "apply", workspaceId: "WORKSPACE_SENTINEL", revisionId: "REVISION_SENTINEL", preparationId: "PREPARATION_SENTINEL" },
      ["WORKSPACE_SENTINEL", "REVISION_SENTINEL", "PREPARATION_SENTINEL"],
    ],
    ["agent_worktree", { action: "review", workspaceId: "ws-1", offset: 16000, limit: 4000 }, ["16000", "4000"]],
    [
      "agent_read",
      { agentIds },
      agentIds,
      { content: [{ type: "text", text: "Read four agents." }], details: { version: 1, action: "agent_read", view: "read", agents: [], missingIds: [] } },
    ],
    // A failed send keeps its recipient and its words.
    [
      "agent_send",
      { to: "agent-0000000009", message: "Ship it." },
      ["agent-0000000009", "Ship it."],
      { content: [{ type: "text", text: "[agent_unavailable] The agent is stopping." }], details: {} },
      true,
    ],
  ];
  for (const [name, args, evidence, result, isError = false] of cases) {
    const harness = createToolPresentationHarness(named(name), { width: 160 });
    harness.call(args, { expanded: true, isError });
    if (result) harness.result(result, { expanded: true, isError });
    const text = Arr.join(harness.render(), "\n");
    for (const value of evidence) expect(text, `${name} ${value}`).toContain(value);
  }
});
