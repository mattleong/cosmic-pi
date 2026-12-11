import type { JsonObject } from "pi-cosmic-core";
import * as Arr from "effect/Array";
import { describe, expect } from "vitest";
import { effectTest, step } from "../support/effect-test.ts";
import type { StartSubagentRequest } from "../../src/run/model.ts";
import { createSubagentCompactSummary } from "../../src/tools/compact-summary.ts";
import type { SubagentStartDetails } from "../../src/tools/details-schema.ts";
import type { SubagentStartInput } from "../../src/tools/schema.ts";
import {
  context,
  decodeStartDetails,
  executeTool,
  invokeOptionalTool,
  issueStyle,
  profileServiceFor,
  settledSummary,
  startToolFor,
} from "./fixtures/tool-harness.ts";

const startFailureCodes = (details: SubagentStartDetails) =>
  Arr.map(details.startFailures ?? [], (failure) => failure.code);

const issueProblems = (args: SubagentStartInput, details: SubagentStartDetails) =>
  issueStyle(
    settledSummary(createSubagentCompactSummary("agent_start"), args, { details, isError: true }),
  );

// A session Pi hasn't saved yet has no branch a fork could copy.
const unsavedSession = {
  ...context,
  sessionManager: { ...context.sessionManager, getSessionFile: () => undefined },
};

// The parent model's window is 128k tokens, and a fork needs a fifth of it free.
const crowdedSession = {
  ...context,
  getContextUsage: () => ({ tokens: 120_000, contextWindow: 128_000, percent: 94 }),
};

describe("per-launch context", () => {
  effectTest("a launch can fork a fresh route or start a forking route fresh", function* () {
    const requests: StartSubagentRequest[] = [];
    yield* invokeOptionalTool(startToolFor(requests), {
      agents: [
        { task: "Review the decisions so far", profile: "reviewer", context: "fork" },
        { task: "Second opinion from a clean slate", profile: "oracle", context: "fresh" },
      ],
    });
    expect(Arr.map(requests, (request) => [request.profile, request.context])).toEqual([
      ["reviewer", "fork"],
      ["oracle", "fresh"],
    ]);
  });

  effectTest("an omitted, null, or blank context keeps the route's mode", function* () {
    const requests: StartSubagentRequest[] = [];
    const tool = startToolFor(requests)!;
    const prepared = tool.prepareArguments?.({
      agents: [
        { task: "Map auth", profile: "explorer" },
        { task: "Weigh the design", profile: "oracle", context: null },
        { task: "Review auth", profile: "reviewer", context: " " },
      ],
    });
    yield* invokeOptionalTool(tool, prepared);
    expect(Arr.map(requests, (request) => request.context)).toEqual(["fresh", "fork", "fresh"]);
  });

  effectTest("a launch's context wins over a custom agent's", function* () {
    const requests: StartSubagentRequest[] = [];
    const profiles = profileServiceFor({
      agents: {
        "auth-reviewer": {
          description: "Reviews auth changes.",
          instructions: "Review only authentication code.",
          profile: "reviewer",
          context: "fresh",
        },
      },
    });
    yield* invokeOptionalTool(startToolFor(requests, { profiles }), {
      agents: [
        { task: "Review what we decided", agent: "auth-reviewer", context: "fork" },
        { task: "Review the diff", agent: "auth-reviewer" },
      ],
    });
    expect(Arr.map(requests, (request) => request.context)).toEqual(["fork", "fresh"]);
  });

  effectTest("a model override launches in the context the launch chose", function* () {
    const requests: StartSubagentRequest[] = [];
    yield* invokeOptionalTool(startToolFor(requests), {
      agents: [
        {
          task: "Review the plan we settled on",
          profile: "reviewer",
          context: "fork",
          model: { model: "openai-codex/gpt-5.6-sol" },
        },
      ],
    });
    expect(requests[0]).toMatchObject({
      context: "fork",
      selection: { routeSource: "override" },
      routeContinuation: { candidates: [{ context: "fork" }] },
    });
  });

  effectTest("refuses a fork in a session that has nothing to copy", function* () {
    const requests: StartSubagentRequest[] = [];
    const args: SubagentStartInput = {
      agents: [
        { task: "Review with history", profile: "reviewer", context: "fork" },
        {
          task: "Review with history on a named model",
          profile: "reviewer",
          context: "fork",
          model: { model: "openai-codex/gpt-5.6-sol" },
        },
        { task: "Review from scratch", profile: "oracle", context: "fresh" },
      ],
    };
    const result = yield* invokeOptionalTool(startToolFor(requests), args, {
      context: unsavedSession,
    });
    expect(startFailureCodes(decodeStartDetails(result?.details))).toEqual([
      "fork_context_unavailable",
      "fork_context_unavailable",
    ]);
    // A fresh launch still starts; a refused fork never quietly starts fresh.
    expect(Arr.map(requests, (request) => [request.profile, request.context])).toEqual([
      ["oracle", "fresh"],
    ]);
    expect(issueProblems(args, decodeStartDetails(result?.details))).toEqual([]);
  });

  effectTest("refuses a fork too large for every candidate's window", function* () {
    const requests: StartSubagentRequest[] = [];
    const args: SubagentStartInput = {
      agents: [
        { task: "Review with history", profile: "reviewer", context: "fork" },
        { task: "Weigh the design", profile: "oracle" },
        { task: "Weigh the design afresh", profile: "oracle", context: "fresh" },
      ],
    };
    const result = yield* invokeOptionalTool(startToolFor(requests), args, {
      context: crowdedSession,
    });
    expect(startFailureCodes(decodeStartDetails(result?.details))).toEqual([
      "fork_context_too_large",
      "fork_context_too_large",
    ]);
    expect(Arr.map(requests, (request) => [request.profile, request.context])).toEqual([
      ["oracle", "fresh"],
    ]);
    expect(issueProblems(args, decodeStartDetails(result?.details))).toEqual([]);
  });

  effectTest("write intent and fast mode stay locked to the route", function* () {
    const requests: StartSubagentRequest[] = [];
    const tool = startToolFor(requests)!;
    const locked: ReadonlyArray<JsonObject> = [
      { writeIntent: "writer" },
      { openaiFastMode: true },
      { effort: "high" },
    ];
    for (const fields of locked) {
      const agents = [{ profile: "reviewer", task: "Review auth", context: "fork", ...fields }];
      yield* step(() =>
        expect(executeTool(tool, { agents })).rejects.toMatchObject({
          code: "launch_override_not_allowed",
        }),
      );
      expect(() => tool.prepareArguments?.({ agents })).toThrow(/launch_override_not_allowed/u);
    }
    expect(requests).toEqual([]);
  });
});
