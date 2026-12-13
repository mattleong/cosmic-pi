import { describe, expect, it } from "vitest";
import { projectBuiltinCompactSummary, type BuiltinCompactProjectionInput } from "../../src/tools/builtin-projection";
import { builtinProjectionPolicy } from "../support/render";

function project(command: string, text: string, options: Partial<BuiltinCompactProjectionInput> = {}) {
  return projectBuiltinCompactSummary("bash", {
    ...builtinProjectionPolicy,
    args: { command },
    result: { content: [{ type: "text", text }], details: {} },
    cwd: "/workspace",
    isError: false,
    ...options,
  });
}

const tests = " Test Files  42 passed (42)\n      Tests  \u001b[32m565 passed\u001b[39m (565)\n   Duration  8.2s\n";
const lint = "Found 0 warnings and 0 errors.\nFinished in 50ms on 10 files with 100 rules using 8 threads.";

describe("bash result evidence", () => {
  it.each([
    ["pnpm --filter pi-code-previews test", tests, /565 passed/u],
    ["npx jest", "Tests:       13 passed, 13 total", /13 passed/u],
    ["pnpm lint", lint, /no issues/u],
    ["oxlint .", "Found 2 warnings and 0 errors.", /2 warnings/u],
    ["npm run build", "✓ 512 modules transformed.\ndist/index.js   5.0 kB\n✓ built in 418ms", /512 modules/u],
    ["git diff --cached --stat", " a | 3 ++-\n 1 file changed, 2 insertions(+), 1 deletion(-)", /1 file.*\+2.*−1/u],
    ["git status --short", " M src/file.ts\n?? data/\n", /2 entries/u],
  ])("counts the report rather than raw output lines for %s", (command, output, evidence) => {
    const result = project(command, output);
    expect(result?.counters?.[0]).toMatch(evidence);
    expect(result?.showTiming).toBe(true);
  });

  it.each([
    ["pnpm typecheck", "a.ts(1,2): error TS2304: Cannot find name 'a'.\nFound 1 error in a.ts:1.", /1 error/u],
    ["tsc --noEmit", "a.ts(1,2): error TS2304: Cannot find name 'a'.\nb.ts(1,2): error TS2304: Cannot find name 'b'.", /2 errors/u],
    ["pnpm test", "Tests  3 failed | 4 passed (7)", /3 failed/u],
    ["eslint .", "✖ 4 problems (3 errors, 1 warning)", /3 errors/u],
  ])("keeps the exit issue alongside reported failures for %s", (command, output, evidence) => {
    const result = project(command, `${output}\n\nCommand exited with code 1`, { isError: true });
    expect(result).toMatchObject({ outcome: "error", issues: [{ code: "shell-exit" }] });
    expect(result?.counters?.[0]).toMatch(evidence);
  });

  it("does not conflate multiple typecheck summaries with a diagnostic count", () => {
    const output = "Found 1 error.\nb.ts(1,2): error TS2304: Cannot find name 'b'.\nFound 1 error.\nCommand exited with code 2";
    expect(project("pnpm typecheck", output, { isError: true })?.counters).toBeUndefined();
  });

  it("does not claim a complete result for partial output or unsuccessful commands", () => {
    expect(project("pnpm test", tests, { phase: "running" })?.counters).toBeUndefined();
    const result = { content: [{ type: "text" as const, text: tests }], details: { truncation: { truncated: true } } };
    expect(project("pnpm test", tests, { result })?.counters).toEqual([]);
    for (const suffix of ["Command aborted", "Command timed out after 8 seconds", "Command exited with code 2"]) {
      expect(project("pnpm test", `${tests}\n${suffix}`, { isError: true })?.counters).toBeUndefined();
      expect(project("pnpm lint", `${lint}\n${suffix}`, { isError: true })?.counters).toBeUndefined();
    }
  });

  it.each([
    ["cat test.log", tests],
    ["pnpm test || true", tests],
    ["vitest run", tests + tests],
    ["pnpm test", "Tests  5 passed (8)"],
    ["pnpm test", `${tests}1 failed`],
    ["pnpm lint", ""],
    ["pnpm lint", `error: prior step failed\n${lint}`],
    ["pnpm lint", `Found 1 warning and 0 errors.\n${lint}`],
    ["pnpm build", "✓ 512 modules transformed."],
    ["git status --short", " M src/file.ts\nwarning: incomplete"],
  ])("omits ambiguous or missing evidence for %s", (command, output) => {
    const result = project(command, output);
    expect(result?.counters).toEqual([]);
    expect(result?.showTiming).toBeUndefined();
  });
});
