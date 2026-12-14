import * as Arr from "effect/Array";
import { TIMING_VISIBLE_MS, errorIssue, warningIssue, infoIssue, hostContainer, errnoMessage } from "pi-tool-presentation/rendering";
import {
  toolTitle,
  type CompactChild,
  type CompactDetail,
  type CompactPhase,
  type CompactSummary,
  type CompactSummaryProvider,
  type CompactIssue,
  argumentFailureIssue,
} from "pi-tool-presentation";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import * as Predicate from "effect/Predicate";
import * as Rec from "effect/Record";
import { countLabel, formatCost, formatCount } from "pi-cosmic-core/display";
import { nodePath } from "pi-cosmic-core/platform/node-builtins";
import { formatDisplayPath } from "pi-cosmic-core/platform/paths";
import { failureMessage } from "pi-cosmic-core/message-text";
import { sanitizeDiagnosticContent, sanitizeDiagnosticError } from "pi-cosmic-core/security";
import type { RendererState } from "./renderers/shared/types";
import { nativeCodemodeEvidence, nativeEvidenceComplete, type NativeCallEvidence, type NativeCodemodeCall } from "./native-codemode-evidence";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { nativeArgumentPreview, safeNativeArgumentText, type NativeArgumentPreview } from "./native-codemode-args";
import { nativeCodemodeCallSubject, nativeMcpCall } from "./native-codemode-subject";
import { nativeMcpResourceAction } from "./native-mcp-identity";
import { visibleDiagnosticLine } from "./native-safe-content";
import { nativeTruncationIssues, parseNativeTruncatedOutput } from "./native-truncation";
import { splitScriptError } from "./native-codemode-output";
import { createNativeDiscoveryProjector, nativeDiscoveryLabel, type NativeDiscoveryIntent, type NativeDiscoveryProjector } from "./native-codemode-discovery";
import { normalizeShellCommandWhitespace } from "./shell-command";
import { shellFailure } from "./builtin-failure-shell";

const nativeModelCalls: ReadonlySet<string> = new Set(["models.classify", "models.generateImages"]);
const SCRIPT_STOPPED = /^\s*Script aborted(?:: stopped)?\s*$/u;

function issue(code: string, text: string): CompactIssue {
  const detail = sanitizeDiagnosticContent(text);
  const message = argumentFailureIssue(text)?.message ?? errnoMessage(detail) ?? failureMessage(detail, "The nested call failed");
  return errorIssue(code, message, detail === message ? undefined : detail);
}

// Builtin argument fields that a child heading already shows in full.
const HEADING_FIELDS = new Map<string, ReadonlySet<string>>([
  ["bash", new Set(["command"])],
  ["read", new Set(["path", "file_path", "offset", "limit"])],
  ["grep", new Set(["pattern", "path"])],
  ["find", new Set(["pattern", "path"])],
  ["ls", new Set(["path"])],
]);

/** Whether the child's heading already states every argument, so a preview would repeat it. */
function headingShowsArguments(name: string, preview: NativeArgumentPreview | undefined): boolean {
  const fields = HEADING_FIELDS.get(name);
  // Only scalar fields are projected, so the text must be exactly those fields.
  if (!fields || !preview?.complete || Fn.pipe(preview.text, Str.includes("[REDACTED]")) || JSON.stringify(preview.values) !== preview.text) return false;
  return Arr.every(Rec.toEntries(preview.values), ([key, value]) => {
    if (!fields.has(key)) return false;
    if (!Predicate.isString(value)) return Predicate.isNumber(value);
    return value.length <= 200 && normalizeShellCommandWhitespace(value) === value;
  });
}

function childIssues(call: NativeCodemodeCall): CompactIssue[] {
  if (call.status !== "error") return [];
  const text = call.error ?? "The nested call failed";
  // As on a bash row, prefer an exit or timeout to the first line of output.
  if (call.name === "bash") {
    const [first] = shellFailure(text, Str.split(Str.trimEnd(text), /\r?\n/u), []).issues;
    if (first?.code === "shell-exit" || first?.code === "shell-timeout")
      return [errorIssue("native-child-error", first.message, sanitizeDiagnosticContent(text))];
  }
  return [issue("native-child-error", text)];
}

/**
 * Facts the child's heading can't show: its registered name when the heading abbreviates or rewrites it, and arguments the heading doesn't state. Empty
 * arguments say nothing.
 */
function childDetails(call: NativeCodemodeCall, preview: NativeArgumentPreview | undefined, heading: string): CompactDetail[] {
  const details: CompactDetail[] = [];
  if (heading !== call.name && !nativeMcpCall(call.name) && !nativeMcpResourceAction(call.name))
    details.push({ label: "Tool", text: sanitizeDiagnosticContent(call.name) });
  if (call.args && !headingShowsArguments(call.name, preview)) {
    const text = preview?.text ?? (nativeModelCalls.has(call.name) ? safeNativeArgumentText(call.args) : "unavailable");
    if (!EMPTY_ARGUMENTS.has(Str.trim(text))) details.push({ label: "Arguments", text, verbatim: true });
  }
  return details;
}

const EMPTY_ARGUMENTS: ReadonlySet<string> = new Set(["{}", "[]", ""]);

function childStatus(call: NativeCodemodeCall, phase: CompactPhase): CompactChild["status"] {
  if (call.status === "ok") return "returned";
  return phase === "settled" && call.status === "running" ? "uncertain" : call.status;
}

const callPreview = Fn.memoize((call: NativeCodemodeCall) => nativeArgumentPreview(call.args) ?? null);

function child(call: NativeCodemodeCall, phase: CompactPhase, cwd: string): CompactChild {
  const preview = callPreview(call) ?? undefined;
  const target = nativeCodemodeCallSubject(call.name, preview, cwd);
  const label = sanitizeDiagnosticError(target.label ?? call.name, { maximumLength: 100 });
  const details = childDetails(call, preview, label);
  const entry: CompactChild = {
    ...target,
    label: toolTitle(label),
    showTiming: true,
    subject: visibleDiagnosticLine(target.subject ?? "", 200),
    status: childStatus(call, phase),
    issues: childIssues(call),
    ...(details.length > 0 && { details }),
  };
  if (call.durationMs !== undefined) entry.durationMs = call.durationMs;
  if (call.cost !== undefined) entry.counters = [formatCost(call.cost)];
  return entry;
}

type NativeChildren = NonNullable<CompactSummary["children"]>;
const childrenByEvidence = Fn.memoize(() => new Map<string, NativeChildren>());

export function nativeCodemodeChildren(evidence: NativeCallEvidence, phase: CompactPhase, cwd: string): NativeChildren {
  const projected = childrenByEvidence(evidence);
  const key = `${phase}\0${cwd}`;
  const cached = projected.get(key);
  if (cached) return cached;
  const calls = evidence.kind === "available" ? evidence.calls : [];
  const children = { entries: Arr.map(calls, (call) => child(call, phase, cwd)), total: calls.length, showAll: true as const };
  projected.set(key, children);
  return children;
}

const inspectionNouns = new Map([
  ["read", "read"],
  ["grep", "search"],
  ["find", "search"],
  ["ls", "listing"],
]);

// Compare explicit targets, never a rendered heading (which can include a range, query or ellipsis).
function inspectionScope(call: NativeCodemodeCall, cwd: string): string | undefined {
  if (call.name === "ls") return undefined;
  const preview = callPreview(call);
  if (!preview?.complete) return undefined;
  const { path, file_path } = preview.values;
  if (path !== undefined && file_path !== undefined && path !== file_path) return undefined;
  const raw = call.name === "read" ? (path ?? file_path) : path;
  if (!Predicate.isString(raw) || raw !== Str.trim(raw) || /\[REDACTED\]|:\/\/|(?:^|\/)\.\.(?:\/|$)/u.test(raw)) return undefined;
  const target = nodePath.normalize(formatDisplayPath(raw, cwd));
  const scope = call.name === "read" ? nodePath.dirname(target) : Fn.pipe(target, Str.replace(/\/$/u, ""));
  return scope && scope !== "." && scope !== "/" && scope !== "~" ? scope : undefined;
}

// Use the projected status: a "running" receipt left at settlement is uncertain, not live.
const routine = (call: NativeCodemodeCall, entry: CompactChild) =>
  (entry.status === "returned" || entry.status === "running") &&
  call.error === undefined &&
  call.cost === undefined &&
  (call.durationMs ?? 0) < TIMING_VISIBLE_MS;

/**
 * Fold adjacent inspections only on complete ledgers. Keep slow, charged and failed calls separate. The parent counts actual calls; expansion reads the
 * original entries.
 */
function foldInspections(evidence: NativeCallEvidence, children: NativeChildren, cwd: string): NativeChildren {
  if (evidence.kind !== "available" || !evidence.complete || evidence.calls.length < 2) return children;
  const pairs = Arr.zip(evidence.calls, children.entries);
  if (!Arr.isArrayNonEmpty(pairs)) return children;
  const groups = Arr.groupWith(pairs, ([a, left], [b, right]) => a.name === b.name && inspectionNouns.has(a.name) && routine(a, left) && routine(b, right));
  if (groups.length === pairs.length) return children;
  const entries = Arr.map(groups, (group): CompactChild => {
    const [first, original] = group[0];
    const noun = inspectionNouns.get(first.name);
    if (group.length === 1 || !noun) return original;
    const count = countLabel(group.length, noun, noun === "search" ? "searches" : undefined);
    const scope = inspectionScope(first, cwd);
    const shared = scope && Arr.every(group, ([call]) => inspectionScope(call, cwd) === scope);
    const status = Arr.some(group, ([, entry]) => entry.status === "running") ? "running" : "returned";
    return { label: toolTitle(first.name, count), status, ...(shared && { subject: `in ${scope}`, pathSubject: true }) };
  });
  return { entries, total: entries.length, showAll: true };
}

export function nativeCodemodeHeader(result: Pick<AgentToolResult<unknown>, "content">): "completed" | "failed" | undefined {
  const first = result.content[0];
  if (first?.type !== "text") return undefined;
  const header = /^(Script completed|Script failed)\nWall time \d+(?:\.\d+)? seconds\nOutput:\n$/.exec(first.text);
  return header ? (header[1] === "Script failed" ? "failed" : "completed") : undefined;
}

/** How many calls the program made, with how many failed, as one combined counter whose shorter alternative keeps the failures. */
function callCounters(evidence: NativeCallEvidence, intent: NativeDiscoveryIntent | undefined): string[] {
  if (evidence.kind === "unavailable") return [];
  const { calls, complete } = evidence;
  if (complete && calls.length === 0 && intent?.discoveryOnly) return [];
  const total = countLabel(calls.length, "call") + (complete ? "" : " listed");
  const failed = Arr.filter(calls, (call) => call.status === "error").length;
  if (failed === 0) return [total];
  const failures = `${formatCount(failed)} failed`;
  return [`${total} · ${failures}`, failures];
}

// Pi appends its error trailer after all script output and may join it with the preceding text,
// so only the last trailer at a line start is Pi's; earlier ones are guest-printed text.
function scriptErrorText(content: AgentToolResult<unknown>["content"]): string {
  for (const part of Arr.reverse(content)) {
    const scriptError = part.type === "text" ? splitScriptError(part.text).scriptError : undefined;
    if (scriptError !== undefined) return scriptError;
  }
  return "";
}

function failureOutcome(text: string, children: NativeChildren, issues: CompactIssue[]) {
  // A stop someone asked for is not a failure; its raw trailer stays in expansion.
  if (SCRIPT_STOPPED.test(text)) {
    issues.unshift(infoIssue("native-script-stopped", "Script was stopped"));
    return "cancelled";
  }
  const failure = issue("native-script-error", text || "The script failed");
  const explained = Arr.some(
    children.entries,
    (entry) => entry.status === "error" && Arr.some(entry.issues ?? [], (cause) => cause.code === "native-child-error" && cause.message === failure.message),
  );
  if (!explained) issues.unshift(failure);
  return "error";
}

export const nativeCodemodeSummary =
  (cwd: string, discovery: NativeDiscoveryProjector = createNativeDiscoveryProjector()): CompactSummaryProvider<unknown, unknown, RendererState> =>
  ({ phase, args, result, context }) => {
    const intent = discovery(hostContainer(args));
    const label = nativeDiscoveryLabel(intent);
    const heading = {
      subject: "",
      ...(label && { action: label }),
      showTiming: true as const,
      showShortTiming: true as const,
      // Until it settles, expansion reveals the program the collapsed row hides.
      expandLabel: "program",
    };
    if (!result) return phase === "settled" ? undefined : heading;
    const evidence = nativeCodemodeEvidence(hostContainer(result.details));
    const calls = evidence.kind === "available" ? evidence.calls : [];
    const complete = nativeEvidenceComplete(evidence);
    const header = nativeCodemodeHeader(result);
    const output = result.content[1];
    const truncatedEnvelope = header && output?.type === "text" ? parseNativeTruncatedOutput(output.text) : undefined;
    const children = nativeCodemodeChildren(evidence, phase, cwd);
    const issues = nativeTruncationIssues(truncatedEnvelope, evidence.fullOutputPath, { code: "native", subject: "Script output" });
    if (!complete) {
      const missing = evidence.kind === "available" ? "incomplete" : "unavailable";
      issues.unshift(warningIssue("native-call-evidence-incomplete", `Call details are ${missing}`));
    }
    const summary: CompactSummary = { ...heading, counters: callCounters(evidence, intent), children: foldInspections(evidence, children, cwd), issues };
    if (phase !== "settled") return summary;
    if (!header) return undefined;
    if (header === "failed") {
      const text = evidence.fullOutputPath || truncatedEnvelope ? "" : scriptErrorText(result.content);
      summary.outcome = failureOutcome(text, children, issues);
    } else if (context.isError || result.isError === true) {
      issues.unshift(warningIssue("native-outcome-uncertain", "Script completion could not be confirmed"));
      summary.outcome = "uncertain";
    } else if (!complete) summary.outcome = "uncertain";
    else if (Arr.some(calls, ({ status }) => status === "running" || status === "cancelled")) {
      issues.unshift(warningIssue("native-call-outcome-uncertain", "Some call outcomes are unconfirmed"));
      summary.outcome = "uncertain";
    } else summary.outcome = Arr.some(calls, ({ status }) => status === "error") ? "warning" : "success";
    // Expansion always reveals the program, plus any output behind its call tree.
    if (Arr.some(result.content.slice(1), (part) => part.type === "image" || Str.isNonEmpty(Str.trim(part.text))))
      summary.expandLabel = summary.outcome === "error" ? "error" : "output";
    return summary;
  };
