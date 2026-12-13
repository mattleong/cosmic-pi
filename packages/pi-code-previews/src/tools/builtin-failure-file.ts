import { findOrUndefined } from "pi-cosmic-core/array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import type { BuiltinCompactTool } from "./builtin-subject";
import { errorIssue, errnoMessage } from "pi-tool-presentation/rendering";
import type { CompactIssue } from "pi-tool-presentation";
import { firstLineMessage } from "pi-cosmic-core/message-text";

// Pi's own filesystem messages; Node errno messages are worded by `errnoMessage`.
const filesystemFailures = [
  ["Path not found: ", "Path not found"],
  ["Not a directory: ", "The target is not a folder"],
] as const;
const EDIT_ACCESS = /^Could not edit file: .+\. Error code: (E[A-Z]+)\.$/u;

const oldText = (index: string | undefined) => (index === undefined ? "oldText" : `edits[${index}].oldText`);

function editFailure(details: string): CompactIssue | undefined {
  const ambiguous =
    /^Found (\d+) occurrences of (?:edits\[(\d+)\]|the text) in .+\. (?:Each oldText|The text) must be unique\. Please provide more context to make it unique\.$/u.exec(
      details,
    );
  if (ambiguous?.[1])
    return errorIssue(
      "edit-ambiguous",
      "The replacement text matches more than one location",
      `${oldText(ambiguous[2])} matched ${ambiguous[1]} places.\nAdd context to make it unique.`,
    );
  const missing =
    /^Could not find (?:edits\[(\d+)\]|the exact text) in .+\. The (?:oldText|old text) must match exactly including all whitespace and newlines\.$/u.exec(
      details,
    );
  if (missing)
    return errorIssue(
      "edit-no-match",
      "The text to replace was not found",
      `${oldText(missing[1])} was not found.\nMatch the original text, including whitespace.`,
    );
  const overlap = /^edits\[(\d+)\] and edits\[(\d+)\] overlap in .+\. Merge them into one edit or target disjoint regions\.$/u.exec(details);
  if (overlap?.[1] && overlap[2])
    return errorIssue(
      "edit-overlap",
      "The requested edits overlap",
      `edits[${overlap[1]}] and edits[${overlap[2]}] overlap.\nMerge them or target disjoint regions.`,
    );
  const empty = /^(?:edits\[(\d+)\]\.)?oldText must not be empty in .+\.$/u.exec(details);
  if (empty) return errorIssue("edit-empty", "The text to replace is empty", `${oldText(empty[1])} is empty.\nProvide the exact text to replace.`);
  if (/^No changes made to .+\. The replacements? produced identical content\.(?: This might indicate .+)?$/u.test(details))
    return errorIssue("edit-unchanged", "The replacement would not change the file");
  return undefined;
}

export function fileFailure(tool: BuiltinCompactTool, details: string, lines: string[]) {
  const first = lines[0] ?? details;
  const editErrno = tool === "edit" ? EDIT_ACCESS.exec(first)?.[1] : undefined;
  const filesystem =
    errnoMessage(editErrno === undefined ? first : `${editErrno}: `) ??
    findOrUndefined(filesystemFailures, ([prefix]) => Fn.pipe(first, Str.startsWith(prefix)))?.[1];
  const issue = filesystem
    ? errorIssue("filesystem", filesystem)
    : ((tool === "edit" ? editFailure(details) : undefined) ?? errorIssue("failure", firstLineMessage(details, `${tool} failed`)));
  return { outcome: "error" as const, issues: [issue] };
}
