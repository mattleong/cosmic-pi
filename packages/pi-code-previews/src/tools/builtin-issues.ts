import * as Predicate from "effect/Predicate";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { firstLineMessage } from "pi-cosmic-core/message-text";
import { sanitizeDiagnosticContent } from "pi-cosmic-core/security";
import { ownField, ownObject, type HostObject } from "../shared/untrusted-value";
import { escapeControlChars } from "../shared/terminal-text";
import { getBashWarnings } from "../warnings/bash";
import { getSecretWarnings } from "../warnings/secrets";
import { getWriteDiffGuard, getWriteDiffSkipReason, hasWriteDiffSizeEvidence } from "../write/diff";
import type { BuiltinCompactPolicy } from "./builtin-projection";
import { infoIssue, warningIssue, type CompactIssue } from "./compact-issues";
import { isTruncated, LIMIT_REACHED_FIELDS, oversizedReadNotice, splitReadContinuationNotice } from "./data/results";

const VOWEL_SOUND = new Set(["AWS secret key", "API key"]);
const withArticle = (label: string) => `${VOWEL_SOUND.has(label) ? "an" : "a"} ${label}`;

export function secretIssues(sources: readonly string[], enabled: boolean, limit: number): CompactIssue[] {
  if (!enabled) return [];
  const warnings = Arr.dedupe(Arr.flatMap(sources, (source) => getSecretWarnings(source, limit)));
  if (!warnings.length) return [];
  const list = Arr.join(Arr.map(warnings, withArticle), ", ");
  return [warningIssue("possible-secrets", `May contain ${list}`)];
}

export function bashCommandIssues(command: string, enabled: boolean): CompactIssue[] {
  if (!enabled) return [];
  if (command.length > 16 * 1024) return [warningIssue("command-unchecked", "Too long to check for risky operations")];
  return Arr.map(getBashWarnings(command), (label, index) => warningIssue(`command-risk-${index}`, label));
}

const READ_TRUNCATED = warningIssue("read-truncated", "Only part of the file was returned");

export function readIssues(details: HostObject | undefined, output: string, hasLimit: boolean): CompactIssue[] | undefined {
  // Pi keeps the image in the result but sends a placeholder to a model without image input.
  const model = ownField(details, "imageUnsupportedByModel");
  if (Predicate.isString(model) && model) {
    const name = firstLineMessage(model, "The model", 60);
    return [warningIssue("read-image-unseen", `${name} doesn't support images, so it saw a placeholder`)];
  }
  // Pi's oversized-line notice appears only as detail.
  const oversized = oversizedReadNotice(details, output);
  if (oversized !== undefined) {
    if (!oversized) return undefined;
    const message = "The first line is too large to display";
    return [warningIssue("oversized-first-line", message, escapeControlChars(oversized))];
  }
  const truncated = isTruncated(details);
  if (!truncated && !hasLimit) return [];
  const { notice } = splitReadContinuationNotice(output);
  if (!notice) return truncated ? [READ_TRUNCATED] : [];
  const truncation = ownObject(details, "truncation");
  const partial = ownField(truncation, "lastLinePartial");
  const by = truncated ? ownField(truncation, "truncatedBy") : undefined;
  // The continuation parser already checked the offset suffix. Only intact pages are routine.
  const [, page = notice, next] = /^(.*?)\.? (Use offset=\d+ to continue\.)$/u.exec(notice) ?? [];
  const paged = !truncated
    ? /^\d+ more lines in file$/u.test(page)
    : (by === "lines" && /^Showing lines \d+-\d+ of \d+$/u.test(page)) ||
      (by === "bytes" && partial === false && /^Showing lines \d+-\d+ of \d+ \(\d+(?:\.\d+)?(?:B|KB|MB) limit\)$/u.test(page));
  return paged && partial !== true
    ? [infoIssue("read-continuation", escapeControlChars(page), next)]
    : [{ ...READ_TRUNCATED, detail: escapeControlChars(notice) }];
}

export const OUTPUT_TRUNCATED = { severity: "warning", code: "output-truncated", message: "Output was cut off" } as const;

export const hasRetainedOutput = (issues: readonly CompactIssue[]) =>
  Arr.some(issues, ({ code, severity }) => code === OUTPUT_TRUNCATED.code && severity === "info");

/** Pi kept the truncated output but couldn't save the full output to a file, for `reason`. */
export function outputSaveFailedIssue(reason: string): CompactIssue {
  return warningIssue("output-save-failed", "Full output couldn't be saved", sanitizeDiagnosticContent(reason));
}

export const hasOutputSaveFailure = (issues: readonly CompactIssue[]) => Arr.some(issues, ({ code }) => code === "output-save-failed");

export function outputLimitProjection(tool: "bash" | "grep" | "find" | "ls", details: HostObject | undefined) {
  const issues: CompactIssue[] = [];
  const counters: string[] = [];
  const path = tool === "bash" ? ownField(details, "fullOutputPath") : undefined;
  // A saved full-output path makes clipping recoverable, so it is informational.
  if (Predicate.isString(path) && path)
    issues.push({ ...OUTPUT_TRUNCATED, severity: "info", detail: `Full output saved to ${sanitizeDiagnosticContent(path)}` });
  else if (isTruncated(details)) issues.push({ ...OUTPUT_TRUNCATED, detail: `Output truncated by ${tool}` });
  if (tool === "bash") {
    // Without a saved file, Pi states why the truncated output's full copy couldn't be written.
    const saveError = ownField(details, "fullOutputError");
    if (!(Predicate.isString(path) && path) && Predicate.isString(saveError) && Str.trim(saveError)) issues.push(outputSaveFailedIssue(saveError));
    return { issues, counters };
  }
  const limit = ownField(details, LIMIT_REACHED_FIELDS[tool]);
  if (Predicate.isNumber(limit) && Number.isSafeInteger(limit) && limit > 0) counters.push(`limit reached: ${limit}`);
  if (tool === "grep" && ownField(details, "linesTruncated") === true)
    issues.push(warningIssue("grep-partial-lines", "Some matching lines were cut off", "Some lines truncated. Use read tool to see full lines."));
  return { issues, counters };
}

export function writeDiffProjection(before: HostObject | undefined, content: string, policy: Omit<BuiltinCompactPolicy, "bashWarnings">) {
  const skipReason = getWriteDiffSkipReason(before, "", policy.maxWriteDiffBytes);
  if (skipReason !== undefined) {
    if (hasWriteDiffSizeEvidence(before))
      return { issues: secretIssues([skipReason], policy.secretWarnings, policy.secretScanChars), metadata: ["diff skipped: size"] };
    const detail = `Diff skipped: ${escapeControlChars(skipReason)}`;
    return { issues: [infoIssue("write-diff-skipped", "Diff unavailable", detail)], metadata: [] };
  }
  const beforeContent = ownField(before, "content");
  if (ownField(before, "kind") !== "content" || !Predicate.isString(beforeContent)) {
    const reason = "Diff unavailable: previous contents unknown";
    return { issues: [infoIssue("write-history-unavailable", reason)], metadata: [] };
  }
  const guard = getWriteDiffGuard(beforeContent, content, policy.maxWriteDiffBytes, policy.maxWriteDiffChangedLineCells);
  return { issues: [], metadata: guard ? [`diff skipped: ${guard}`] : [] };
}
