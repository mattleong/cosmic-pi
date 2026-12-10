import { describe, expect, it } from "vitest";
import type { StartSubagentRequest } from "../src/run/model.ts";
import { childSystemPrompt, taskPrompt } from "../src/run/tool-policy.ts";
import { request } from "./run/fixtures/service-harness.ts";
import * as Fn from "effect/Function";
import * as Str from "effect/String";

const workspace = (cwd: string) => ({
  workspaceId: `ws-${cwd}`,
  ownerId: "root",
  sourceCwd: "/repo",
  sourceRoot: "/repo",
  artifactRoot: cwd,
  cwd,
});

const writer = (task: string, cwd: string) =>
  request({
    task,
    profile: "worker",
    profileGuidance: "Act as a worker.",
    writeIntent: "writer",
    writerWorkspaceMode: "worktree",
    workspace: workspace(cwd),
  });

const offersWorktrees = (overrides: Partial<StartSubagentRequest>) =>
  Fn.pipe(childSystemPrompt(request(overrides), 2), Str.includes("agent_worktree"));

const offersWriterDelegation = (overrides: Partial<StartSubagentRequest>, nestingLevels = 2) =>
  Fn.pipe(childSystemPrompt(request(overrides), nestingLevels), Str.includes("Use profile=worker"));

const mentionsSubagents = (overrides: Partial<StartSubagentRequest>, nestingLevels: number) =>
  Fn.pipe(childSystemPrompt(request(overrides), nestingLevels), Str.includes("subagents"));

describe("child prompts", () => {
  it("offers writer delegation only to a writer child that can start subagents", () => {
    expect(offersWriterDelegation({ writeIntent: "read-only" })).toBe(false);
    expect(offersWriterDelegation({ writeIntent: "writer" })).toBe(true);
    expect(
      offersWriterDelegation({
        writeIntent: "writer",
        writerWorkspaceMode: "worktree",
        workspace: workspace("/private/ws-1"),
      }),
    ).toBe(true);
    expect(offersWriterDelegation({ writeIntent: "writer" }, 0)).toBe(false);
  });

  it("states how deep a child can nest only while it can start subagents", () => {
    for (const writeIntent of ["read-only", "writer"] as const) {
      expect(mentionsSubagents({ writeIntent }, 0)).toBe(false);
      expect(mentionsSubagents({ writeIntent }, 1)).toBe(true);
    }
    expect(childSystemPrompt(request(), 3)).toContain("3");
    expect(childSystemPrompt(request(), 1)).not.toBe(childSystemPrompt(request(), 2));
  });

  it("omits workspace coordination from a task prompt without a peer notice", () => {
    const reader = request({ task: "Inspect src/a.ts" });
    expect(taskPrompt(reader, undefined)).not.toContain("Workspace coordination");
    expect(taskPrompt(reader, "A writer shares this directory.")).toContain(
      "A writer shares this directory.",
    );
  });

  it("keeps per-run paths out of the system prompt so sibling writers share it", () => {
    const first = writer("Edit src/a.ts", "/private/ws-1");
    const second = writer("Edit src/b.ts", "/private/ws-2");
    expect(childSystemPrompt(first, 2)).toBe(childSystemPrompt(second, 2));
    expect(childSystemPrompt(first, 2)).not.toContain("src/a.ts");
    const task = taskPrompt(first, "No peers.");
    expect(task).toContain("src/a.ts");
    expect(task).toContain("/private/ws-1");
  });

  it("offers no child, not even a worktree writer, worktrees of its own", () => {
    const worktree = {
      writeIntent: "writer",
      writerWorkspaceMode: "worktree",
      workspace: workspace("/private/ws-1"),
    } as const;
    expect(offersWorktrees(worktree)).toBe(false);
    expect(offersWorktrees({})).toBe(false);
    expect(offersWorktrees({ writeIntent: "writer", writerWorkspaceMode: "shared-checkout" })).toBe(
      false,
    );
  });
});
