import { it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { applyPresentationSettings, createToolPresentationHarness, issueMessageStyleProblems } from "pi-tool-presentation/testing";
import { stripAnsi } from "pi-cosmic-core";
import { beforeEach, expect } from "vitest";
import { codedFailure } from "../../src/tools/coded-failure.ts";
import { callerNotRegistered, runNotFound } from "../../src/run/errors.ts";
import { SUBAGENT_TOOL_NAME } from "../../src/run/tool-policy.ts";
import { createSubagentCompactSummary } from "../../src/tools/compact-summary.ts";
import { eventBackendServiceFixture } from "../run/fixtures/service-harness.ts";
import { executeTool, managedToolHost, settledSummary } from "./fixtures/tool-harness.ts";

beforeEach(() => applyPresentationSettings({ toolCallCollapsedStyle: "compact", toolCallTiming: false }));

const MISSING = "agent-0123456789";

const settledIssue = (args: { readonly runIds: ReadonlyArray<string> }, text: string) =>
  settledSummary(createSubagentCompactSummary(SUBAGENT_TOOL_NAME.await), args, { details: {}, isError: true, text })?.issues?.[0];

it.live("names an unknown awaited run without its ID until the call is expanded", () =>
  Effect.gen(function* () {
    const fixture = eventBackendServiceFixture();
    const { tools } = yield* managedToolHost(fixture);
    const tool = tools.get(SUBAGENT_TOOL_NAME.await)!;
    const args = { runIds: [MISSING] };
    // The thrown message is the text Pi shows the model and hands the renderer.
    const text = yield* Effect.tryPromise({
      try: () => executeTool(tool, args),
      catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
    }).pipe(Effect.flip);
    expect(text).toContain(MISSING);

    const issue = settledIssue(args, text);
    expect(issue).toMatchObject({ severity: "error", code: "agent:subagent_runs_not_found" });
    expect(issueMessageStyleProblems(issue?.message ?? "", { forbidden: [MISSING] })).toEqual([]);
    expect(issue?.detail).toContain(MISSING);
    expect(issue?.detail).toContain("agent_read");

    const [collapsed, expanded] = Arr.map(
      createToolPresentationHarness(tool, { width: 160 }).cycle(
        args,
        { content: [{ type: "text", text }], details: {} },
        { states: [false, true], overrides: () => ({ isError: true, isPartial: false }) },
      ),
      (frame) => stripAnsi(frame.text),
    );
    expect(collapsed).not.toContain(MISSING);
    expect(expanded).toContain(MISSING);
  }),
);

it("tells a caller that is no longer registered apart from a missing target", () => {
  const args = { runIds: [MISSING] };
  const caller = "agent-gonecaller";
  const missingTarget = settledIssue(args, codedFailure(runNotFound(MISSING)).message);
  const missingCaller = settledIssue(args, codedFailure(callerNotRegistered(caller)).message);
  expect(missingCaller).toMatchObject({ severity: "error", code: "agent:caller_not_registered" });
  expect(missingCaller?.message).not.toBe(missingTarget?.message);
  expect(issueMessageStyleProblems(missingCaller?.message ?? "", { forbidden: [caller] })).toEqual([]);
  expect(missingCaller?.detail).toContain(caller);
  expect(missingCaller?.detail).not.toContain("agent_read");
});
