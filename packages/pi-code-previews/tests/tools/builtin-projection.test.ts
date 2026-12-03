import { describe, expect, it } from "vitest";
import {
  projectBuiltinCompactSummary,
  type BuiltinCompactProjectionInput,
} from "../../src/tools/builtin-projection";
import type { BuiltinCompactTool } from "../../src/tools/builtin-subject";
import { issueMessageStyleProblems } from "../../src/testing/issue-messages";
import type { CompactIssue } from "../../src/tools/compact-issues";
import { builtinProjectionPolicy } from "../support/render";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import * as Option from "effect/Option";

const base: BuiltinCompactProjectionInput = {
  ...builtinProjectionPolicy,
  args: { path: "file.ts", content: "hello" },
  result: { content: [{ type: "text", text: "Written" }], details: {} },
  cwd: "/workspace",
  isError: false,
};
function failed(tool: BuiltinCompactTool, text: string, overrides: Partial<typeof base> = {}) {
  return projectBuiltinCompactSummary(tool, {
    ...base,
    ...overrides,
    isError: true,
    result: { content: [{ type: "text", text }], details: overrides.result?.details ?? {} },
  });
}
const firstShellIssueMessage = (text: string) => failed("bash", text)?.issues?.[0]?.message;
// Pi's status when the shell exited but processes it left running wrote until the timeout.
const DETACHED_TIMEOUT =
  "Command timed out after 3 seconds. The shell exited with code 2 after 0.1 seconds, but background processes it started kept writing output until the timeout.";

describe("builtin issue style", () => {
  it("writes every failure and argument warning in the shared style", () => {
    const summaries = [
      failed("bash", "output\nCommand exited with code 1"),
      failed("bash", "output\nCommand timed out after 30 seconds"),
      failed("bash", `output\n${DETACHED_TIMEOUT}`),
      failed("read", "ENOENT: no such file or directory, open '/workspace/a.ts'"),
      failed("read", "EACCES: permission denied, open '/workspace/a.ts'"),
      failed("read", "Offset 401 is beyond end of file (20 lines total)"),
      failed(
        "edit",
        "Could not find the exact text in /workspace/a.ts. The old text must match exactly including all whitespace and newlines.",
      ),
      failed(
        "edit",
        "Found 2 occurrences of the text in /workspace/a.ts. The text must be unique. Please provide more context to make it unique.",
      ),
      failed("write", "Error: Could not write file.\n  at stack"),
      projectBuiltinCompactSummary("bash", { ...base, args: { command: "rm -rf build" } }),
      projectBuiltinCompactSummary("write", {
        ...base,
        args: {
          path: "a.env",
          content: "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        },
      }),
    ];
    const issues = Arr.flatMap(summaries, (summary) => summary?.issues ?? []);
    expect(issues.length).toBeGreaterThanOrEqual(summaries.length);
    for (const { message } of issues)
      expect({ message, problems: issueMessageStyleProblems(message) }).toEqual({
        message,
        problems: [],
      });
  });
});

describe("builtin failure classification", () => {
  it("classifies only the terminal shell status and adds one bounded cause line", () => {
    const exit = failed(
      "bash",
      "SOURCE_SNIPPET\nError: diagnostic\n  at stack\nCommand exited with code 7",
    );
    expect(exit?.outcome).toBe("error");
    expect(exit?.issues).toMatchObject([{ severity: "error", code: "shell-exit" }]);
    expect(exit?.issues?.[0]?.message).toMatch(/7.*diagnostic/u);
    expect(exit?.issues?.[0]?.message).not.toMatch(/SOURCE_SNIPPET|stack/u);
    // Output that names no cause leaves the status as an exit with no output states it.
    const bare = firstShellIssueMessage("Command exited with code 1");
    for (const [output, cause] of [
      [" FAIL  tests/a.test.ts > adds\n Test Files  1 failed (1)", "FAIL tests/a.test.ts > adds"],
      ["Traceback (most recent call last):\nValueError: bad input", "bad input"],
      [
        "src/auth/token.ts(42,7): error TS2322: Type 'x' is not assignable",
        "token.ts:42 Type 'x' is not assignable",
      ],
      ["error[E0308]: mismatched types", "mismatched types"],
      ["npm ERR! code ELIFECYCLE\n ELIFECYCLE  Test failed.", undefined],
      ["Found 0 errors. Watching for file changes.", undefined],
      ["building…\ndone", undefined],
    ] as const) {
      const message = firstShellIssueMessage(`${output}\nCommand exited with code 1`);
      if (cause === undefined) expect(message).toBe(bare);
      else expect(message).toContain(cause);
    }
    expect(firstShellIssueMessage("Command exited with code 127")).toContain("command not found");
    for (const [diagnostic, subject] of [
      ["sh: foo: command not found", "foo"],
      ["zsh: command not found: foo", "foo"],
      ["cat: /tmp/build/does-not-exist.txt: No such file or directory", "does-not-exist.txt"],
      ["ls: cannot access 'missing-dir': No such file or directory", "missing-dir"],
      ["bash: ./deploy.sh: Permission denied", "deploy.sh"],
      ["python3: can't open file '/x/run.py': [Errno 2] No such file or directory", "run.py"],
    ] as const) {
      const message = firstShellIssueMessage(`${diagnostic}\nCommand exited with code 1`) ?? "";
      expect({ diagnostic, named: Fn.pipe(message, Str.includes(subject)) }).toEqual({
        diagnostic,
        named: true,
      });
      expect(issueMessageStyleProblems(message)).toEqual([]);
      expect(message).not.toContain(diagnostic);
    }
    expect(firstShellIssueMessage("Error: out of heap\nCommand exited with code 137")).toContain(
      "out of heap",
    );
    const secret = firstShellIssueMessage("error: token=hunter2secret\nCommand exited with code 1");
    expect(secret).not.toContain("hunter2secret");
    expect(secret).toContain("[REDACTED]");
    expect(
      firstShellIssueMessage(`error: ${Fn.pipe("x", Str.repeat(200))}\nCommand exited with code 1`)
        ?.length,
    ).toBeLessThanOrEqual(70);
    const timeout = failed("bash", "partial output\nCommand timed out after 30 seconds")?.issues;
    expect(timeout).toMatchObject([{ severity: "error", code: "shell-timeout" }]);
    expect(timeout?.[0]?.message).toContain("30 seconds");
    // The shell's own exit is detail: the row still reads as the timeout it was.
    const detached = failed("bash", `tick\ntick\n${DETACHED_TIMEOUT}`)?.issues;
    expect(detached).toMatchObject([{ severity: "error", code: "shell-timeout" }]);
    expect(detached?.[0]?.message).toContain("3 seconds");
    expect(detached?.[0]?.message).not.toMatch(/tick|code 2/u);
    expect(detached?.[0]?.detail).toContain("code 2");
    const unknown = failed("bash", "Command exited with code 7\nunknown tail");
    expect(unknown?.outcome).toBe("error");
    expect(
      Option.fromUndefinedOr(unknown?.issues).pipe(
        Option.map((issues) => Arr.map(issues, ({ code }) => code)),
        Option.getOrUndefined,
      ),
    ).toEqual(["failure"]);
    expect(JSON.stringify(unknown)).not.toContain("unknown tail");
    expect(failed("bash", "stdout\n\nCommand aborted")).toMatchObject({
      outcome: "cancelled",
      issues: [],
    });
  });
});

const saveFailures = (issues: readonly CompactIssue[] | undefined) =>
  Arr.filter(issues ?? [], ({ code }) => code === "output-save-failed");

describe("bash output that couldn't be saved", () => {
  const reason = "ENOSPC: no space left on device, write";
  const footer = `[Showing lines 3-4 of 4. Could not save the full output: ${reason}]`;
  const details = { truncation: { truncated: true }, fullOutputError: reason };
  const bash = { args: { command: "cat build.log" } };

  it("warns that the full output is lost and keeps Pi's reason for expansion", () => {
    const summary = projectBuiltinCompactSummary("bash", {
      ...base,
      ...bash,
      result: { content: [{ type: "text", text: `line 3\nline 4\n\n${footer}` }], details },
    });
    expect(summary?.outcome).toBe("warning");
    expect(summary?.issues).toMatchObject([
      { severity: "warning", code: "output-truncated" },
      { severity: "warning", code: "output-save-failed" },
    ]);
    const [failure] = saveFailures(summary?.issues);
    expect(failure?.detail).toContain("ENOSPC");
    for (const { message, severity } of summary?.issues ?? [])
      expect(issueMessageStyleProblems(message, { severity })).toEqual([]);
  });

  it("a saved file keeps clipping informational", () => {
    const summary = projectBuiltinCompactSummary("bash", {
      ...base,
      ...bash,
      result: {
        content: [{ type: "text", text: "line 4" }],
        details: { ...details, fullOutputError: "", fullOutputPath: "/tmp/pi-bash.log" },
      },
    });
    expect(summary?.outcome).toBe("success");
    expect(saveFailures(summary?.issues)).toEqual([]);
  });

  it("reports the save failure once for a failed command, from details or Pi's footer", () => {
    const exited = failed("bash", `line 3\nline 4\n\n${footer}\n\nCommand exited with code 1`, {
      ...bash,
      result: { content: [], details },
    });
    expect(exited?.issues?.[0]).toMatchObject({ code: "shell-exit" });
    expect(saveFailures(exited?.issues)).toHaveLength(1);
    // A timeout is thrown, so its result has no details; the footer is the only evidence.
    const timedOut = failed(
      "bash",
      `line 3\nline 4\n\n${footer}\n\nCommand timed out after 30 seconds`,
      bash,
    );
    expect(timedOut?.issues?.[0]).toMatchObject({ code: "shell-timeout" });
    const [failure, ...rest] = saveFailures(timedOut?.issues);
    expect(rest).toEqual([]);
    expect(failure).toMatchObject({ severity: "warning", detail: reason });
  });
});

describe("builtin projection policy", () => {
  it("uses explicit secret policy and does not mutate retained inputs", () => {
    const input = Object.freeze({
      ...base,
      args: Object.freeze({ path: "file.ts", content: "-----BEGIN PRIVATE KEY-----" }),
      beforeWrite: { kind: "new" as const },
    });
    const warned = projectBuiltinCompactSummary("write", input);
    expect(warned?.outcome).toBe("warning");
    expect(warned?.issues).toEqual([
      expect.objectContaining({ severity: "warning", code: "possible-secrets" }),
    ]);
    expect(
      projectBuiltinCompactSummary("write", { ...input, secretWarnings: false }),
    ).toMatchObject({ outcome: "success", issues: [] });
  });
});

describe("path listing counts", () => {
  const listed = (
    tool: "find" | "ls",
    text: string,
    details: { readonly resultLimitReached?: number } = {},
  ) =>
    projectBuiltinCompactSummary(tool, {
      ...base,
      args: { path: ".", pattern: "*.ts" },
      result: { content: [{ type: "text", text }], details },
    })?.counters;

  it("counts complete find and ls results", () => {
    expect(listed("find", "a.ts\nsrc/b.ts\n")?.[0]).toContain("2");
    expect(listed("ls", "src/\ntests/\npackage.json")?.[0]).toContain("3");
    expect(listed("find", "No files found matching pattern")?.[0]).toContain("0");
  });

  it("does not count a listing that stopped early", () => {
    const counters = listed("find", "a.ts\nb.ts", { resultLimitReached: 2 }) ?? [];
    expect(Arr.some(counters, Str.includes("2 "))).toBe(false);
  });
});
