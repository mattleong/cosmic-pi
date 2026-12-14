import {
  initTheme,
  type ExtensionAPI,
  type SourceInfo,
  type ToolDefinition,
  type ToolInfo,
  type ToolRenderers,
  type ToolRendererResolver,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { beforeAll, expect, it } from "vitest";
import { extensionApiFixture } from "pi-cosmic-core/testing";
import { lookupToolRenderers, registerCodePreviewReplay } from "../../index";
import { animationSchedulerProbe, createToolPresentationHarness, drawToolRow, hostToolRow, withPresentationSettings } from "../../testing";
import { resultText } from "../support/render";
import { executeDescriptor } from "../support/tool-identity";
import * as Arr from "effect/Array";

beforeAll(() => initTheme("dark", false));
const source: SourceInfo = { source: "local", path: "/extensions/owned.ts", scope: "user", origin: "top-level" };
const args = { value: "COMPLETE_INPUT" };
const result = {
  content: [
    { type: "text" as const, text: "COMPLETE_OUTPUT recovery /tmp/evidence.txt" },
    { type: "image" as const, data: "image-preserved", mimeType: "image/png" },
  ],
  details: undefined,
  isError: false,
};
const fixture = () => {
  let resolver: ToolRendererResolver | undefined;
  let tools: ToolInfo[] = [];
  const commands: ReturnType<ExtensionAPI["getCommands"]> = [{ name: "owner", description: "fixture", source: "extension", sourceInfo: source }];
  let broken = false;
  let observed: typeof result.content | undefined;
  const pi = extensionApiFixture({
    registerToolRenderer: (value: ToolRendererResolver) => {
      resolver = value;
    },
    getAllTools: () => {
      if (broken) throw new Error("metadata unavailable");
      return tools;
    },
    getCommands: () => commands,
  });
  const replay = registerCodePreviewReplay(pi, { command: "owner", tools: ["owned"] });
  const tool: ToolDefinition = {
    name: "owned",
    label: "Owned",
    description: "fixture",
    parameters: { type: "object" },
    execute: () => {
      throw new Error("Replay must never execute");
    },
    renderCall: (input) => new Text(`OWNED_CALL ${JSON.stringify(input)}`, 0, 0),
    renderResult: (value) => {
      observed = value.content;
      return new Text(resultText(value.content), 0, 0);
    },
  };
  const stage = (shell = replay.shell, subject = "OWNED_SUMMARY", scheduler = animationSchedulerProbe()) => {
    const wrapped = shell(tool, { scheduleAnimation: scheduler.schedule, compactSummary: () => ({ subject, outcome: "returned" }) });
    tools = [{ name: tool.name, description: tool.description, parameters: tool.parameters, exposure: "direct", sourceInfo: source }];
    return wrapped;
  };
  return {
    replay,
    stage,
    lookup: (name = "owned") => lookupToolRenderers(pi.events, name),
    resolve: (downstream?: ToolRenderers) => resolver!("owned", () => downstream),
    tool,
    get observed() {
      return observed;
    },
    foreign() {
      for (const entry of tools) entry.sourceInfo = { ...source, path: "/foreign.ts" };
    },
    duplicateAnchor() {
      commands.push(...commands);
    },
    brokenMetadata() {
      broken = true;
    },
  };
};

it("the same cold row adopts complete owned presentation (compact/off)", () => {
  withPresentationSettings({ toolCallCollapsedStyle: "compact", toolCallBackground: "off", toolCallTiming: false }, () => {
    const h = fixture();
    const row = hostToolRow("owned", args, h.resolve(), { result });
    expect(Arr.join(row.render(160), "\n")).not.toContain("OWNED_CALL");
    const wrapped = h.stage();
    expect(executeDescriptor(wrapped)).toEqual(executeDescriptor(h.tool));
    h.replay.publish();
    h.replay.finishStartup();
    const frames = Arr.map([true, false, true], (expanded) => ({ expanded, text: drawToolRow(row, expanded, 160) }));
    for (const { text } of Arr.filter(frames, (frame) => frame.expanded)) {
      expect(text).toContain("OWNED_CALL");
      expect(text).toContain("COMPLETE_INPUT");
      expect(text).toContain("COMPLETE_OUTPUT recovery /tmp/evidence.txt");
    }
    for (const { text } of Arr.filter(frames, (frame) => !frame.expanded)) expect(text).toContain("OWNED_SUMMARY");
    expect(h.observed).toBe(result.content);
    h.replay.retire();
    row.setExpanded(true);
    expect(Arr.join(row.render(160), "\n")).toContain("OWNED_CALL");
  });
});

for (const failure of ["foreign", "duplicateAnchor", "brokenMetadata"] as const)
  it(`does not adopt unverified ${failure} ownership`, () => {
    const h = fixture();
    const row = createToolPresentationHarness(h.resolve()!);
    row.call(args);
    row.result(result);
    h.stage();
    h[failure]();
    h.replay.publish();
    row.call(args, { expanded: true });
    expect(Arr.join(row.render(), "\n")).not.toContain("OWNED_CALL");
    expect(Arr.join(row.render(), "\n")).toContain("COMPLETE_OUTPUT");
    h.replay.retire();
  });

it("cold rows show raw arguments without live terminal controls", () => {
  const h = fixture();
  const row = createToolPresentationHarness(h.resolve()!);
  row.call({ value: "VISIBLE\u009b2JREST" });
  const text = Arr.join(row.render(), "\n");
  expect(text).not.toContain("\u009b");
  expect(text).toContain("REST");
  h.replay.retire();
});

it("never replaces downstream renderers and falls through after the first startup", () => {
  const h = fixture();
  const downstream: ToolRenderers = { renderCall: () => new Text("FOREIGN", 0, 0) };
  expect(h.resolve(downstream)?.renderCall).toBe(downstream.renderCall);
  const wrapped = h.stage();
  h.replay.publish();
  expect(h.resolve(wrapped)?.renderCall).toBe(wrapped.renderCall);
  expect(h.resolve()).toBeUndefined();
  h.replay.retire();
});

it("a published facade can first draw after startup finishes without borrowing later settings", () => {
  withPresentationSettings({ toolCallCollapsedStyle: "compact", toolCallTiming: false }, () => {
    const h = fixture();
    const cold = h.resolve()!;
    h.stage();
    h.replay.publish();
    h.replay.finishStartup();
    withPresentationSettings({ toolCallCollapsedStyle: "preview" }, () => {
      h.stage();
      h.replay.publish();
      const row = createToolPresentationHarness(cold);
      row.call(args);
      row.result(result);
      expect(Arr.join(row.render(), "\n")).toContain("OWNED_SUMMARY");
    });
    h.replay.retire();
  });
});

it("finishStartup before publication permanently leaves raw history", () => {
  const h = fixture();
  const row = createToolPresentationHarness(h.resolve()!);
  row.call(args);
  row.result(result);
  h.stage();
  h.replay.finishStartup();
  h.replay.publish();
  row.call(args, { expanded: true });
  expect(Arr.join(row.render(), "\n")).not.toContain("OWNED_CALL");
  expect(Arr.join(row.render(), "\n")).toContain("COMPLETE_OUTPUT");
  expect(h.resolve()).toBeUndefined();
});

it("answers a renderer lookup only for a tool it owns, from publication until it retires", () => {
  const h = fixture();
  h.stage();
  expect(h.lookup()).toBeUndefined();
  h.replay.publish();
  const row = hostToolRow("owned", args, h.lookup(), { result });
  expect(drawToolRow(row, true, 160)).toContain("COMPLETE_OUTPUT recovery /tmp/evidence.txt");
  expect(h.lookup("other")).toBeUndefined();
  h.replay.retire();
  expect(h.lookup()).toBeUndefined();
});

it("replaces live lookup on tree activation without changing history or lending history an animation lease", () => {
  withPresentationSettings({ toolCallCollapsedStyle: "compact", toolCallTiming: false }, () => {
    const h = fixture();
    const cold = h.resolve()!;
    const first = h.replay.beginActivation(() => true);
    const scheduler = animationSchedulerProbe();
    h.stage(first.shell, "ORIGINAL", scheduler);
    first.publish();
    h.replay.finishStartup();
    const previous = h.lookup()!;
    const old = createToolPresentationHarness(previous);
    let invalidations = 0;
    old.call(args, { executionStarted: true, isPartial: true, invalidate: () => invalidations++ });
    scheduler.tick();
    expect(invalidations).toBe(1);
    h.replay.revokeLive();
    expect(h.lookup()).toBeUndefined();
    const replacement = h.replay.beginActivation(() => true, false);
    h.stage(replacement.shell, "REPLACEMENT");
    replacement.publish();
    scheduler.tick();
    expect(invalidations).toBe(1);
    const current = hostToolRow("owned", args, h.lookup(), { result });
    expect(drawToolRow(current, false, 160)).toContain("REPLACEMENT");
    const historical = createToolPresentationHarness(cold);
    historical.call(args, { executionStarted: true, isPartial: true });
    expect(Arr.join(historical.render(), " ")).toContain("ORIGINAL");
    expect(scheduler.scheduled).toBe(1);
    h.replay.retire();
    expect(h.lookup()).toBeUndefined();
  });
});

it("failed startup keeps history raw while a later tree can publish only its own live rows", () => {
  const h = fixture();
  const cold = h.resolve()!;
  const failed = h.replay.beginActivation(() => true);
  h.stage(failed.shell);
  h.replay.finishStartup();
  h.replay.revokeLive();
  const replacement = h.replay.beginActivation(() => true, false);
  failed.publish();
  expect(h.lookup()).toBeUndefined();
  h.stage(replacement.shell);
  replacement.publish();
  expect(h.lookup()?.renderCall).toBeDefined();
  expect(drawToolRow(hostToolRow("owned", args, cold, { result }), true, 160)).not.toContain("OWNED_CALL");
  h.replay.retire();
});

for (const change of ["foreign", "duplicateAnchor", "brokenMetadata"] as const)
  it(`rechecks ${change} metadata after publication`, () => {
    const h = fixture();
    h.stage();
    h.replay.publish();
    expect(h.lookup()).toBeDefined();
    h[change]();
    expect(h.lookup()).toBeUndefined();
    h.replay.retire();
  });

it("answers no renderer lookup for a tool another extension registered under its name", () => {
  const h = fixture();
  h.stage();
  h.foreign();
  h.replay.publish();
  expect(h.lookup()).toBeUndefined();
});
