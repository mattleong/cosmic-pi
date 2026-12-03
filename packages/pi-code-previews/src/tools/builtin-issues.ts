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
import type { CompactIssue } from "./compact-issues";
import {
  isTruncated,
  LIMIT_REACHED_FIELDS,
  oversizedReadNotice,
  splitReadContinuationNotice,
} from "./data/results";

const VOWEL_SOUND = new Set(["AWS secret key", "API key"]);
const withArticle = (label: string) => `${VOWEL_SOUND.has(label) ? "an" : "a"} ${label}`;

export function secretIssues(
  sources: readonly string[],
  enabled: boolean,
  limit: number,
): CompactIssue[] {
  const warnings = new Set(
    enabled ? Arr.flatMap(sources, (source) => getSecretWarnings(source, limit)) : [],
  );
  return warnings.size > 0
    ? [
        {
          severity: "warning",
          code: "possible-secrets",
          message: `May contain ${Arr.join(Arr.map([...warnings], withArticle), ", ")}`,
        },
      ]
    : [];
}

export function bashCommandIssues(command: string, enabled: boolean): CompactIssue[] {
  if (!enabled) return [];
  if (command.length > 16 * 1024)
    return [
      {
        severity: "warning",
        code: "command-unchecked",
        message: "Too long to check for risky operations",
      },
    ];
  return Arr.map(getBashWarnings(command), (label, index) => ({
    severity: "warning",
    code: `command-risk-${index}`,
    message: label,
  }));
}

const READ_TRUNCATED: CompactIssue = {
  severity: "warning",
  code: "read-truncated",
  message: "Only part of the file was returned",
};

/** The issue for a first line too large to return; its detail is Pi's notice, shown only there. */
function oversizedFirstLineIssues(notice: string): CompactIssue[] | undefined {
  return notice
    ? [
        {
          severity: "warning",
          code: "oversized-first-line",
          message: "The first line is too large to display",
          detail: escapeControlChars(notice),
        },
      ]
    : undefined;
}

function isPagedNotice(
  notice: string,
  truncated: boolean,
  byLines: boolean,
  byWholeLineBytes: boolean,
): boolean {
  const requestedRange =
    !truncated && /^\d+ more lines in file\. Use offset=\d+ to continue\.$/u.test(notice);
  const linePage =
    truncated &&
    byLines &&
    /^Showing lines \d+-\d+ of \d+\. Use offset=\d+ to continue\.$/u.test(notice);
  const bytePage =
    truncated &&
    byWholeLineBytes &&
    /^Showing lines \d+-\d+ of \d+ \(\d+(?:\.\d+)?(?:B|KB|MB) limit\)\. Use offset=\d+ to continue\.$/u.test(
      notice,
    );
  return requestedRange || linePage || bytePage;
}

function continuationIssue(notice: string): CompactIssue {
  const [, page = notice, next] = /^(.*?)\.? (Use offset=\d+ to continue\.)$/u.exec(notice) ?? [];
  return {
    severity: "info",
    code: "read-continuation",
    message: escapeControlChars(page),
    ...(next && { detail: next }),
  };
}

/** Pi keeps a read image in the result, but a model without image input is sent a placeholder. */
function unseenImageIssue(details: HostObject | undefined): CompactIssue | undefined {
  const model = ownField(details, "imageUnsupportedByModel");
  if (!Predicate.isString(model) || model === "") return undefined;
  return {
    severity: "warning",
    code: "read-image-unseen",
    message: `${firstLineMessage(model, "The model", 60)} doesn't support images, so it saw a placeholder`,
  };
}

export function readIssues(
  details: HostObject | undefined,
  output: string,
  hasLimit: boolean,
): CompactIssue[] | undefined {
  const unseenImage = unseenImageIssue(details);
  if (unseenImage) return [unseenImage];
  const oversized = oversizedReadNotice(details, output);
  if (oversized !== undefined) return oversizedFirstLineIssues(oversized);
  const truncation = ownObject(details, "truncation");
  const truncated = isTruncated(details);
  if (!truncated && !hasLimit) return [];
  const { notice } = splitReadContinuationNotice(output);
  if (notice) {
    const lastLinePartial = ownField(truncation, "lastLinePartial");
    const truncatedBy = truncated ? ownField(truncation, "truncatedBy") : undefined;
    const paged = isPagedNotice(
      notice,
      truncated,
      truncatedBy === "lines",
      truncatedBy === "bytes" && lastLinePartial === false,
    );
    if (lastLinePartial !== true && paged) return [continuationIssue(notice)];
    return [{ ...READ_TRUNCATED, detail: escapeControlChars(notice) }];
  }
  return truncated ? [READ_TRUNCATED] : [];
}

export const OUTPUT_TRUNCATED = {
  severity: "warning",
  code: "output-truncated",
  message: "Output was cut off",
} as const;

export const hasRetainedOutput = (issues: readonly CompactIssue[]) =>
  Arr.some(issues, ({ code, severity }) => code === OUTPUT_TRUNCATED.code && severity === "info");

/** Pi kept the truncated output but couldn't save the full output to a file, for `reason`. */
export function outputSaveFailedIssue(reason: string): CompactIssue {
  return {
    severity: "warning",
    code: "output-save-failed",
    message: "Full output couldn't be saved",
    detail: sanitizeDiagnosticContent(reason),
  };
}

export const hasOutputSaveFailure = (issues: readonly CompactIssue[]) =>
  Arr.some(issues, ({ code }) => code === "output-save-failed");

export function outputLimitProjection(
  tool: "bash" | "grep" | "find" | "ls",
  details: HostObject | undefined,
) {
  const issues: CompactIssue[] = [];
  const counters: string[] = [];
  const path = tool === "bash" ? ownField(details, "fullOutputPath") : undefined;
  // A saved full-output path makes clipping recoverable, so it is informational.
  if (Predicate.isString(path) && path)
    issues.push({
      ...OUTPUT_TRUNCATED,
      severity: "info",
      detail: `Full output saved to ${sanitizeDiagnosticContent(path)}`,
    });
  else if (isTruncated(details))
    issues.push({ ...OUTPUT_TRUNCATED, detail: `Output truncated by ${tool}` });
  if (tool === "bash") {
    // Without a saved file, Pi states why the truncated output's full copy couldn't be written.
    const saveError = ownField(details, "fullOutputError");
    if (!(Predicate.isString(path) && path) && Predicate.isString(saveError) && Str.trim(saveError))
      issues.push(outputSaveFailedIssue(saveError));
    return { issues, counters };
  }
  const limit = ownField(details, LIMIT_REACHED_FIELDS[tool]);
  if (Predicate.isNumber(limit) && Number.isSafeInteger(limit) && limit > 0)
    counters.push(`limit reached: ${limit}`);
  if (tool === "grep" && ownField(details, "linesTruncated") === true)
    issues.push({
      severity: "warning",
      code: "grep-partial-lines",
      message: "Some matching lines were cut off",
      detail: "Some lines truncated. Use read tool to see full lines.",
    });
  return { issues, counters };
}

export function writeDiffProjection(
  before: HostObject | undefined,
  content: string,
  policy: Omit<BuiltinCompactPolicy, "bashWarnings">,
) {
  const skipReason = getWriteDiffSkipReason(before, "", policy.maxWriteDiffBytes);
  if (skipReason !== undefined) {
    if (hasWriteDiffSizeEvidence(before))
      return {
        issues: secretIssues([skipReason], policy.secretWarnings, policy.secretScanChars),
        metadata: ["diff skipped: size"],
      };
    const skipped = {
      severity: "info",
      code: "write-diff-skipped",
      message: "Diff unavailable",
      detail: `Diff skipped: ${escapeControlChars(skipReason)}`,
    } satisfies CompactIssue;
    return { issues: [skipped], metadata: [] };
  }
  const beforeContent = ownField(before, "content");
  if (ownField(before, "kind") !== "content" || !Predicate.isString(beforeContent)) {
    const unavailable = {
      severity: "info",
      code: "write-history-unavailable",
      message: "Diff unavailable: previous contents unknown",
    } satisfies CompactIssue;
    return { issues: [unavailable], metadata: [] };
  }
  const guard = getWriteDiffGuard(
    beforeContent,
    content,
    policy.maxWriteDiffBytes,
    policy.maxWriteDiffChangedLineCells,
  );
  return { issues: [], metadata: guard ? [`diff skipped: ${guard}`] : [] };
}
