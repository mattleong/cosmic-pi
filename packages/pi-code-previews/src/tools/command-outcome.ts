import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { countLabel, formatCount } from "pi-cosmic-core/display";
import { stripTerminalControls } from "pi-cosmic-core/security";
import { diffCountLabel } from "./builtin-result-detail";
import { withoutShellStatus } from "./builtin-failure-shell";

// Match a single invocation, not an occurrence in a pipeline, script body or quoted argument.
function invocation(command: string): string | undefined {
  const simple = Str.trim(command);
  if (!/^[\w./@:= -]+$/u.test(simple)) return undefined;
  return Fn.pipe(simple, Str.replace(/ +/gu, " "), Str.replace(/^(?:(?:npm|pnpm|yarn|bun) (?:--filter [\w./@-]+ )?(?:(?:run|exec) )?|npx )/u, ""));
}

/** A repeated summary can belong to just one package, shard or watch iteration. */
function unique(lines: readonly string[], pattern: RegExp): RegExpExecArray | undefined {
  let result: RegExpExecArray | undefined;
  for (const line of lines) {
    const match = pattern.exec(line);
    if (!match) continue;
    if (result) return undefined;
    result = match;
  }
  return result;
}

function testCount(lines: readonly string[], failed: boolean): string | undefined {
  const summary = unique(lines, /^\s*Tests(?:\s+|:\s+)(.+)$/u)?.[1];
  if (!summary) return undefined;
  const match = /^(?:(\d{1,9}) failed(?: \| |, ))?(\d{1,9}) passed(?: \| (\d{1,9}) skipped)?(?: \((\d{1,9})\)|, (\d{1,9}) total)$/u.exec(summary);
  if (!match) return undefined;
  const failures = Number(match[1] ?? 0);
  const passed = Number(match[2]);
  const skipped = Number(match[3] ?? 0);
  if (passed + failures + skipped !== Number(match[4] ?? match[5])) return undefined;
  if (failed) return failures ? `${formatCount(failures)} failed` : undefined;
  if (!passed || failures || Arr.some(lines, (line) => /\b(?:FAIL(?:ED)?|error:|[1-9]\d* errors?\b)/iu.test(line))) return undefined;
  return `${formatCount(passed)} passed${skipped ? ` · ${formatCount(skipped)} skipped` : ""}`;
}

function lintCount(lines: readonly string[], failed: boolean): string | undefined {
  const summary = unique(lines, /^(?:Found (\d{1,9}) warnings? and (\d{1,9}) errors?\.|✖ (\d{1,9}) problems? \((\d{1,9}) errors?, (\d{1,9}) warnings?\))$/u);
  if (!summary) return undefined;
  const errors = Number(summary[2] ?? summary[4]);
  const warnings = Number(summary[1] ?? summary[5]);
  if (summary[3] && errors + warnings !== Number(summary[3])) return undefined;
  if (errors) return failed ? countLabel(errors, "error") : undefined;
  if (failed || Arr.some(lines, (line) => line !== summary[0] && /\b(?:errors?|warnings?|failed)\b/iu.test(line))) return undefined;
  return warnings ? countLabel(warnings, "warning") : "no issues";
}

function gitCount(command: string, lines: readonly string[]): string | undefined {
  if (/^git status (?:--short|-s|--porcelain(?:=v1)?)$/u.test(command) && Arr.every(lines, (line) => /^(?:\?\?|[ MADRCUT][ MADRCUT]) .+$/u.test(line))) {
    return countLabel(lines.length, "entry", "entries");
  }
  if (!/^git diff .*--(?:short)?stat(?: |$)/u.test(command)) return undefined;
  const stat = /^\s*(\d{1,9}) files? changed(?:, (\d{1,9}) insertions?\(\+\))?(?:, (\d{1,9}) deletions?\(-\))?$/u.exec(lines.at(-1) ?? "");
  if (!stat) return undefined;
  const files = countLabel(Number(stat[1]), "file");
  return stat[2] || stat[3] ? `${files} · ${diffCountLabel({ additions: Number(stat[2] ?? 0), removals: Number(stat[3] ?? 0) })}` : files;
}

/** Facts only: the shell result, not a report embedded in stdout, owns the outcome. */
export function commandOutcomeCounter(command: string, output: string, failed: boolean): string | undefined {
  const run = invocation(command);
  if (!run || !/^(?:test|vitest|jest|lint|eslint|oxlint|build|vite build|typecheck|tsc|git)(?: |$)/u.test(run)) return undefined;
  const raw = Str.split(Str.trimEnd(stripTerminalControls(output)), /\r?\n/u);
  if (failed && !/^Command exited with code [1-9]\d*$/u.test(raw.at(-1) ?? "")) return undefined;
  const lines = failed ? withoutShellStatus(raw) : raw;
  if (Arr.some(lines, (line) => /^(?:\[Showing .*output|Command (?:exited|timed out|aborted))/iu.test(line))) return undefined;
  if (/^(?:test|vitest|jest)(?: |$)/u.test(run)) return testCount(lines, failed);
  if (/^(?:lint|eslint|oxlint)(?: |$)/u.test(run)) return lintCount(lines, failed);
  if (failed && /^(?:typecheck|tsc|build)(?: |$)/u.test(run)) {
    const totals = Arr.filter(lines, (line) => /^Found \d+ errors?\b/u.test(line));
    if (totals.length > 1) return undefined;
    const total = /^Found (\d{1,9}) errors?(?: in .+)?\.$/u.exec(totals[0] ?? "")?.[1];
    if (totals.length && !total) return undefined;
    const diagnostics = Arr.filter(lines, (line) => /^(?:.+\(\d+,\d+\): )?error TS\d+: /u.test(line)).length;
    const errors = total === undefined ? diagnostics : Number(total);
    if (errors && (!diagnostics || diagnostics === errors)) return countLabel(errors, "error");
  }
  if (failed) return undefined;
  if (/^(?:build|vite build)(?: |$)/u.test(run) && /^✓ built in \d+(?:\.\d+)?m?s$/u.test(lines.at(-1) ?? "")) {
    const modules = unique(lines, /^✓ (\d{1,9}) modules? transformed\.$/u)?.[1];
    if (modules) return countLabel(Number(modules), "module");
  }
  return gitCount(run, lines);
}
