import { diffLines } from "diff";
import * as Predicate from "effect/Predicate";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { ownField, type HostObject } from "pi-tool-presentation/rendering";
import { getWriteDiffGuard } from "../write/diff";
import { codePreviewPerformanceConfig } from "pi-tool-presentation/settings";
import { getEditPreviewOperations } from "./data/args";
import { isTruncated, LIMIT_REACHED_FIELDS } from "./data/results";
import { countLabel } from "pi-cosmic-core/display";

const writeCounts = new WeakMap<object, { content: string; previous: unknown; policy: typeof codePreviewPerformanceConfig; detail: string | undefined }>();

export function editResultDetail(args: HostObject | undefined): string | undefined {
  const edits = ownField(args, "edits");
  const count = Arr.isArray(edits) ? edits.length : 1;
  if (!count || count > 64) return undefined;
  const operations = getEditPreviewOperations(args);
  if (operations.length !== count || Arr.some(operations, (operation) => !operation.oldText)) return undefined;
  return countLabel(count, "edit");
}

function grepResultDetail(output: string): string | undefined {
  if (Str.trim(output) === "No matches found") return "0 matching lines";
  const lines = Str.split(Fn.pipe(output, Str.replace(/\n$/u, "")), "\n");
  let count = 0;
  for (const line of lines) {
    if (line === "--") continue;
    const match = /^.+:[1-9]\d*: .*/u.test(line);
    const context = /^.+-[1-9]\d*- .*/u.test(line);
    if (match && context) return undefined;
    if (match) count++;
    else if (!context) return undefined;
  }
  return count ? countLabel(count, "matching line") : undefined;
}

/** What Pi's find and ls return when nothing matched or the directory is empty. */
export const PATH_LIST_EMPTY_OUTPUT = { find: "No files found matching pattern", ls: "(empty directory)" } as const;

/** How many paths or matches a complete listing returned; clipped listings state their limit. */
export function listingResultDetail(tool: "find" | "ls" | "grep", output: string, details: HostObject | undefined): string | undefined {
  if (isTruncated(details) || ownField(details, LIMIT_REACHED_FIELDS[tool]) !== undefined) return undefined;
  if (tool === "grep") return ownField(details, "linesTruncated") === true ? undefined : grepResultDetail(output);
  if (Str.trim(output) === PATH_LIST_EMPTY_OUTPUT[tool]) return tool === "ls" ? "empty" : "0 matches";
  const lines = Arr.filter(Str.split(output, "\n"), (line) => Str.trim(line) !== "");
  // A trailing bracketed notice means the listing is incomplete, so its count would mislead.
  if (lines.length === 0 || /^\[[^\]]*\]$/u.test(Str.trim(lines.at(-1) ?? ""))) return undefined;
  return tool === "ls" ? countLabel(lines.length, "entry", "entries") : countLabel(lines.length, "match", "matches");
}

export function writeResultDetail(before: HostObject | undefined, content: string): string | undefined {
  if (!before) return undefined;
  const cached = writeCounts.get(before);
  const previous = ownField(before, "content");
  const policy = codePreviewPerformanceConfig;
  if (cached?.content === content && cached.previous === previous && cached.policy === policy) return cached.detail;
  const detail = projectWriteResultDetail(before, content, policy);
  writeCounts.set(before, { content, previous, policy, detail });
  return detail;
}

export function projectWriteResultDetail(
  before: HostObject | undefined,
  content: string,
  policy: { maxWriteDiffBytes: number; maxWriteDiffChangedLineCells: number },
): string | undefined {
  if (ownField(before, "kind") !== "content") return undefined;
  const previous = ownField(before, "content");
  if (
    !Predicate.isString(previous) ||
    previous.length > 64_000 ||
    content.length > 64_000 ||
    getWriteDiffGuard(previous, content, policy.maxWriteDiffBytes, policy.maxWriteDiffChangedLineCells) !== undefined
  )
    return undefined;
  const changes = diffLines(previous, content, { maxEditLength: 256 });
  if (!changes) return undefined;
  const count = (side: "added" | "removed") => Arr.reduce(changes, 0, (total, change) => total + (change[side] ? (change.count ?? 0) : 0));
  const counts = { additions: count("added"), removals: count("removed") };
  // The collapsed preview says the same when a write leaves the file as it was.
  return counts.additions === 0 && counts.removals === 0 ? "no changes" : diffCountLabel(counts);
}

/** Added and removed line counts as `+4 −2`, with the Unicode minus. */
export function diffCountLabel(counts: { additions: number; removals: number }): string {
  return `+${counts.additions} −${counts.removals}`;
}
