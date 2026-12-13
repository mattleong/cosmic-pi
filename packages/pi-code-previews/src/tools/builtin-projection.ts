import * as Predicate from "effect/Predicate";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import * as Rec from "effect/Record";
import { diffCountLabel, editResultDetail, listingResultDetail, projectWriteResultDetail } from "./builtin-result-detail";
import { hostObject, ownField, type HostObject } from "pi-tool-presentation/rendering";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import {
  type CompactSummary,
  type CompactPhase,
  argumentFailureIssue,
  compactIssueSeverity,
  mergeCompactIssues,
  type CompactIssue,
} from "pi-tool-presentation";
import { summarizeDiff } from "../diff/summary";
import { fileFailure } from "./builtin-failure-file";
import { shellFailure } from "./builtin-failure-shell";
import { shellCommandAlternatives } from "./shell-command";
import { commandOutcomeCounter } from "./command-outcome";
import { bashCommandIssues, outputLimitProjection, readIssues, secretIssues, writeDiffProjection } from "./builtin-issues";
import { editOperationInputs, getPathArg, getReadLineRange, hasReadLimit, stringArg } from "./data/args";
import { countLabel } from "pi-cosmic-core/display";
import { countContentLines } from "../preview/line-counts";
import { getBoundedTextContent, getEditDiff, isTruncated } from "./data/results";
import { builtinSubjectIsPath, describeBuiltinCompactSubject, type BuiltinCompactTool } from "./builtin-subject";
import { codePreviewPerformanceConfig, codePreviewSettings } from "pi-tool-presentation/settings";

export interface BuiltinCompactPolicy {
  secretWarnings: boolean;
  bashWarnings: boolean;
  secretScanChars: number;
  maxWriteDiffBytes: number;
  maxWriteDiffChangedLineCells: number;
}

export function captureBuiltinCompactPolicy(): BuiltinCompactPolicy {
  return {
    secretWarnings: codePreviewSettings.secretWarnings,
    bashWarnings: codePreviewSettings.bashWarnings,
    secretScanChars: codePreviewPerformanceConfig.secretScanChars,
    maxWriteDiffBytes: codePreviewPerformanceConfig.maxWriteDiffBytes,
    maxWriteDiffChangedLineCells: codePreviewPerformanceConfig.maxWriteDiffChangedLineCells,
  };
}

export type BuiltinBeforeWrite = { kind: "unknown" } | { kind: "new" } | { kind: "snapshot"; value: unknown; counts?: { detail: string | undefined } };

export interface BuiltinCompactProjectionInput extends BuiltinCompactPolicy {
  phase: CompactPhase;
  args: unknown;
  result: AgentToolResult<unknown> | undefined;
  cwd: string;
  isError: boolean;
  beforeWrite: BuiltinBeforeWrite;
}

export function projectBuiltinCompactSummary(tool: BuiltinCompactTool, input: BuiltinCompactProjectionInput): CompactSummary | undefined {
  const { phase, result, cwd, isError, beforeWrite } = input;
  const args = hostObject(input.args);
  const details = hostObject(result?.details);
  const output = getBoundedTextContent(result?.content);
  if (output === undefined) return undefined;
  const sources = secretInputSources(tool, args, input.secretWarnings);
  if (!sources) return undefined;
  const secrets = (...texts: string[]) => secretIssues(texts, input.secretWarnings, input.secretScanChars);
  const issues = secrets(...sources, output);
  const counters: string[] = [];
  let metadata: string[] = [];
  if (tool === "bash") issues.push(...bashCommandIssues(stringArg(args, "command"), input.bashWarnings));
  let subject = describeBuiltinCompactSubject(tool, args, cwd);
  const heading = builtinSubjectIsPath(tool) ? { pathSubject: true as const } : { commandSubject: true as const };
  const finish = (summary: CompactSummary): CompactSummary => {
    const expandLabel = builtinExpandLabel(tool, summary);
    const commandCounter =
      tool === "bash" &&
      phase === "settled" &&
      result?.content.length === 1 &&
      result.content[0]?.type === "text" &&
      !isTruncated(details) &&
      !ownField(details, "fullOutputPath") &&
      !ownField(details, "fullOutputError")
        ? commandOutcomeCounter(stringArg(args, "command"), output, isError)
        : undefined;
    return {
      ...summary,
      ...heading,
      ...(tool === "bash" && shellCommandAlternatives(stringArg(args, "command"))),
      ...(tool === "bash" && phase === "running" && { showTiming: true as const }),
      ...(expandLabel !== undefined && { expandLabel }),
      ...(commandCounter && { counters: [commandCounter], showTiming: true as const }),
    };
  };
  // Running rows already carry warnings; counters and diff facts require a settled result.
  if (result && tool === "read" && !isError) {
    const read = readIssues(details, output, hasReadLimit(args));
    if (!read) return undefined;
    issues.push(...read);
  }
  const listing = tool === "grep" || tool === "find" || tool === "ls";
  if (result && (tool === "bash" || listing)) {
    const limit = outputLimitProjection(tool, details);
    issues.push(...limit.issues);
    counters.push(...limit.counters);
  }
  if (isError) {
    if (Arr.some(result?.content ?? [], (part) => part.type !== "text")) return undefined;
    const invalid = argumentFailureIssue(output);
    // Malformed JSON reaches renderers as `{}`, where defaults would invent a target.
    if (invalid && (!args || Rec.isEmptyRecord(args))) subject = "";
    const failure = invalid ? { outcome: "error" as const, issues: [invalid] } : builtinFailure(tool, output, issues);
    return finish({ subject, outcome: failure.outcome, issues: mergeCompactIssues(failure.issues, issues) });
  }
  if (phase !== "settled") return finish({ subject, issues });
  if (!result) return undefined;

  let detail: string | undefined;
  if (tool === "read" && !getReadLineRange(args) && !isTruncated(details) && result.content.length === 1 && result.content[0]?.type === "text") {
    detail = countLabel(countContentLines(output), "line");
  } else if (tool === "write") {
    const content = ownField(args, "content");
    if (!Predicate.isString(content)) return undefined;
    // New files need no fact; only a proven overwrite can show line counts.
    if (beforeWrite.kind !== "new") {
      const before = beforeWrite.kind === "snapshot" ? hostObject(beforeWrite.value) : undefined;
      const previous = ownField(before, "content");
      if (Predicate.isString(previous)) issues.push(...secrets(previous));
      const projection = writeDiffProjection(before, content, input);
      metadata = projection.metadata;
      issues.push(...projection.issues);
      if (!metadata.length && !projection.issues.length)
        detail = beforeWrite.kind === "snapshot" && beforeWrite.counts ? beforeWrite.counts.detail : projectWriteResultDetail(before, content, input);
    }
  } else if (tool === "edit") {
    const diff = getEditDiff(details);
    // An edit count stands in when Pi sent no diff.
    detail = diff ? diffCountLabel(summarizeDiff(diff)) : editResultDetail(args);
    if (diff) issues.push(...secrets(diff));
    else issues.push({ severity: "info", code: "edit-diff-unavailable", message: "Diff unavailable" });
  } else if (listing && !counters.length) detail = listingResultDetail(tool, output, details);
  if (detail) counters.push(detail);
  const merged = mergeCompactIssues(issues);
  return finish({ subject, counters, metadata, outcome: compactIssueSeverity(merged) === "warning" ? "warning" : "success", issues: merged });
}

/** What a builtin row's expansion shows when it isn't the tool's plain output. */
function builtinExpandLabel(tool: BuiltinCompactTool, summary: CompactSummary): string | undefined {
  // A failed shell command's expansion shows its output; other failures show their error.
  if (summary.outcome === "error") return tool === "bash" ? "output" : undefined;
  // An oversized first line returns no content; expanding shows only the issue's detail.
  if (tool === "read") return Arr.some(summary.issues ?? [], (issue) => issue.code === "oversized-first-line") ? "details" : "content";
  if (tool === "edit") return "diff";
  if (tool !== "write") return undefined;
  const [counter] = summary.counters ?? [];
  return counter !== undefined && Fn.pipe(counter, Str.startsWith("+")) ? "diff" : "content";
}

function builtinFailure(tool: BuiltinCompactTool, output: string, issues: readonly CompactIssue[]) {
  const details = output || `${tool} failed`;
  if (Str.trim(details) === "Operation aborted") return { outcome: "cancelled" as const, issues: [] };
  const lines = Str.split(Str.trimEnd(details), /\r?\n/u);
  if (tool !== "bash") return fileFailure(tool, details, lines);
  return shellFailure(details, lines, issues);
}

function secretInputSources(tool: BuiltinCompactTool, args: HostObject | undefined, enabled: boolean): string[] | undefined {
  if (!enabled) return [];
  const sources = [getPathArg(args), stringArg(args, "command"), stringArg(args, "pattern")];
  if (tool === "write") sources.push(stringArg(args, "content"));
  if (tool === "edit") {
    const operations = editOperationInputs(args);
    if (operations.length > 64) return undefined;
    for (const edit of operations) {
      sources.push(stringArg(edit, "oldText") || stringArg(edit, "old_text"), stringArg(edit, "newText") || stringArg(edit, "new_text"));
    }
  }
  return sources;
}
