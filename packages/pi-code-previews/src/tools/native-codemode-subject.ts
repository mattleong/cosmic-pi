import * as Predicate from "effect/Predicate";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import * as Rec from "effect/Record";
import type { CompactChild } from "pi-tool-presentation";
import { builtinSubjectIsPath, describeBuiltinCompactSubject, type BuiltinCompactTool } from "./builtin-subject";
import { getReadLineRange, numericArg } from "./data/args";
import type { NativeArgumentPreview } from "./native-codemode-args";
import { nativeMcpResourceAction, nativeMcpResourceSubject } from "./native-mcp-identity";
import { shellCommandAlternatives } from "./shell-command";
import { isCorePreviewName } from "./preview-admission";
import { formatDisplayPath } from "pi-cosmic-core/platform/paths";

type CallSubject = Pick<CompactChild, "subject" | "action" | "pathSubject" | "subjectAlternatives"> & { readonly label?: string };
type FieldText = (key: string) => string;

const mcpToolName = /^mcp__([A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*)__([A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*)$/;

/** An MCP tool name the heading can state as `server / tool`, from which the name follows. */
export function nativeMcpCall(name: string): CallSubject | undefined {
  if (name.length > 64 || (name.length === 64 && /_[0-9a-f]{8}$/.test(name))) return undefined;
  const match = mcpToolName.exec(name);
  const server = match?.[1];
  const tool = match?.[2];
  return server !== undefined && tool !== undefined ? { label: "mcp", action: "call", subject: `${server} / ${tool}` } : undefined;
}

function fieldText(preview: NativeArgumentPreview): FieldText {
  return (key) => {
    const value = preview.values[key];
    return Predicate.isString(value) && value ? `${value}${preview.partialFields.has(key) ? "…" : ""}` : "";
  };
}

function searchSubject(text: FieldText, path: string): string {
  const pattern = text("pattern");
  return pattern && path ? `${pattern} in ${path}` : pattern || path;
}

function coreSubject(name: BuiltinCompactTool, preview: NativeArgumentPreview, text: FieldText, cwd: string): string {
  if (preview.complete) return describeBuiltinCompactSubject(name, preview.values, cwd);
  if (name === "bash") return text("command");
  const rawPath = text("path") || text("file_path");
  const path = rawPath ? formatDisplayPath(rawPath, cwd) : "";
  if (name === "find" || name === "grep") return searchSubject(text, path);
  if (name !== "read" || !path) return path;
  const settled = Rec.fromEntries(Arr.filter(Rec.toEntries(preview.values), ([key]) => !preview.partialFields.has(key)));
  const offset = numericArg(settled, "offset");
  const ranged = offset !== undefined && Number.isSafeInteger(offset) && offset > 0;
  return ranged ? path + getReadLineRange(settled) : path;
}

function waitSubject(text: FieldText): string {
  const until = text("until");
  if (until === "exit") return "for exit";
  return until === "output" && text("contains") ? `for "${text("contains")}"` : "";
}

function backgroundTaskSubject(action: string, text: FieldText): string {
  if (action === "start") return text("name") || text("command");
  if (action === "wait") return waitSubject(text);
  return action === "list" && ["active", "completed"].includes(text("state")) ? text("state") : "";
}

function backgroundTaskCall(preview: NativeArgumentPreview, text: FieldText): CallSubject {
  const action = preview.partialFields.has("action") ? "" : text("action");
  const subject = backgroundTaskSubject(action, text);
  return action ? { subject, action: Fn.pipe(action, Str.replaceAll("_", " ")) } : { subject };
}

export function nativeCodemodeCallSubject(name: string, preview: NativeArgumentPreview | undefined, cwd: string): CallSubject {
  const mcpCall = nativeMcpCall(name);
  if (mcpCall) return mcpCall;
  const resourceAction = nativeMcpResourceAction(name);
  if (!preview) return resourceAction ? { label: "mcp", action: resourceAction, subject: "" } : { subject: "" };
  const text = fieldText(preview);
  if (resourceAction)
    return {
      label: "mcp",
      action: resourceAction,
      subject: nativeMcpResourceSubject(name, text("server"), text("uri")),
      ...(name === "read_mcp_resource" && text("uri") !== "" && { pathSubject: true }),
    };
  // The one-line argument projection flattens shell newlines. Decline JSON escapes before treating it as one invocation.
  if (name === "bash" && preview.complete && !Fn.pipe(preview.text, Str.includes("\\")))
    return { subject: coreSubject(name, preview, text, cwd), ...shellCommandAlternatives(text("command")) };
  if (isCorePreviewName(name)) return { subject: coreSubject(name, preview, text, cwd), ...(builtinSubjectIsPath(name) && { pathSubject: true }) };
  if (name === "background_task") return backgroundTaskCall(preview, text);
  return { subject: "" };
}
