import type { AgentToolResult, Theme, ToolInfo, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import * as Predicate from "effect/Predicate";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import * as Rec from "effect/Record";
import { countLabel } from "pi-cosmic-core/display";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import { sanitizeDiagnosticContent } from "pi-cosmic-core/security";
import { clipToWidth } from "pi-cosmic-ui/manager";
import { renderExpansionAffordance, renderToolHeader } from "pi-cosmic-ui/tool";
import type { CodePreviewRendererAppearance } from "../application/renderer-contract";
import { compactPlainText } from "../preview/compact-row";
import { expandedLines, expandedSection } from "../preview/expanded-section";
import { expandedText } from "../preview/expanded-body";
import { repeatsIssueMessage } from "../preview/compact-issues";
import { previewHeadingText } from "../preview/heading-wrap";
import { previewIssuesSlot } from "../preview/preview-issues";
import { lastDraw } from "../preview/last-draw";
import { hostContainer, hostObject, type HostContainer } from "../shared/untrusted-value";
import { escapeControlChars } from "../shared/terminal-text";
import { toolTitle } from "./presentation";
import { structuredOutput } from "./structured-output";
import { nativeRenderers } from "./native-renderers";
import { stack } from "./renderers/shared/components";
import { getFallbackResultText } from "./data/results";
import { receivedArguments } from "./argument-failure";
import type { PreviewContext, RendererState } from "./renderers/shared/types";
import { nativeMcpEvidence, nativeMcpProgress, nativeMcpErrorIssue, nativeMcpReceipt, nativeMcpSummary, type NativeMcpEvidence } from "./native-mcp-summary";
import { nativeMcpHeading } from "./native-mcp-subject";
import { nativeMcpIdentity } from "./native-mcp-identity";
import { hiddenResult, plainRows, plainText, runningLine, safeContent } from "./native-safe-content";
import { parseNativeTruncatedOutput } from "./native-truncation";

const PREVIEW_LINES = 5;
const ARGUMENT_PREVIEW_CHARS = 1000;

const unstyled: Pick<Theme, "fg"> = { fg: (_color, text) => text };

function argumentsJson(args: HostContainer | undefined, space?: number): string {
  return invokeHostCallback(() => {
    if (!Predicate.isObject(args) || Rec.keys(args).length === 0) return "";
    return JSON.stringify(args, null, space) ?? "";
  }, "");
}

function textBlock(theme: Theme, text: string, color: "toolOutput" | "error"): Component {
  return expandedLines(Arr.map(Str.split(compactPlainText(text), "\n"), (line) => theme.fg(color, line)));
}

function renderArguments(args: HostContainer | undefined, theme: Theme): Component {
  const json = argumentsJson(args, 2);
  if (!json) return stack();
  // A single short field doesn't need two more rows for braces.
  const field = /^\{\n  ("[^\n]+)\n\}$/u.exec(json)?.[1];
  return safeContent(() => expandedSection(theme, "Arguments", textBlock(theme, field ?? json, "toolOutput")), `Arguments\n${json}`);
}

function outputBlock(theme: Theme, raw: string, context: PreviewContext): Component {
  const rows = context.isError || context.isPartial ? undefined : structuredOutput(raw, theme);
  return rows ? expandedLines(rows) : textBlock(theme, raw, context.isError ? "error" : "toolOutput");
}

function renderOutput(result: AgentToolResult<unknown>, theme: Theme, context: PreviewContext, issue?: string): Component {
  const text = getFallbackResultText(result.content, context.showImages);
  // Pi's argument rejection is stated by the issue; only arguments the call doesn't show remain.
  const received = issue === undefined ? undefined : receivedArguments(text);
  const shownArguments = Rec.keys(hostObject(context.args) ?? {}).length > 0;
  const raw = received === undefined ? withoutRestatedIssue(text, issue) : shownArguments ? "" : received;
  const path = nativeMcpEvidence(hostContainer(result.details))?.fullOutputPath;
  const saved = path && !Fn.pipe(raw, Str.includes(path)) ? sanitizeDiagnosticContent(path) : undefined;
  const recovery = saved === undefined ? "" : `Saved output\n${saved}`;
  const label = received !== undefined ? "Received arguments" : context.isPartial ? "Progress" : context.isError ? "Error" : "Output";
  return safeContent(
    () =>
      stack(
        saved === undefined ? undefined : expandedText(theme, "Saved output", [saved], "muted"),
        raw ? expandedSection(theme, label, outputBlock(theme, raw, context)) : undefined,
      ),
    Arr.join(Arr.filter([recovery, raw], Str.isNonEmpty), "\n"),
  );
}

/** Error text without a first line that only restates the issue shown above it. */
function withoutRestatedIssue(text: string, issue: string | undefined): string {
  if (issue === undefined) return text;
  const [first, ...rest] = Str.split(Str.trimStart(text), "\n");
  return repeatsIssueMessage(first, [{ message: issue }]) ? Str.trim(Arr.join(rest, "\n")) : text;
}

function renderOutputPreview(raw: string, theme: Theme): Component {
  if (!raw) return stack();
  const lines = Str.split(compactPlainText(raw), "\n");
  const preview = (style: Pick<Theme, "fg">): Component => {
    const cache = lastDraw((width: number) => Arr.flatMap(lines, (line) => wrapTextWithAnsi(line, width)));
    return {
      render(width) {
        if (width <= 0) return [];
        const wrapped = cache.render(width);
        const rows = Arr.map(wrapped.slice(0, PREVIEW_LINES), (row) => style.fg("toolOutput", row));
        const hidden = wrapped.length - rows.length;
        if (hidden > 0) rows.push(clipToWidth(renderExpansionAffordance(countLabel(hidden, "more line"), false, style), width, ""));
        return rows;
      },
      invalidate: cache.invalidate,
    };
  };
  return safeContent(() => preview(theme), preview(unstyled));
}

/** The truncation envelope of a result whose first part is its only text. */
function soleTextEnvelope(result: AgentToolResult<unknown>) {
  const [first, ...rest] = result.content;
  if (first?.type !== "text" || Arr.some(rest, (part) => part.type === "text")) return undefined;
  return parseNativeTruncatedOutput(first.text);
}

export function createNativeMcpRenderers(
  name: string,
  tool: Pick<ToolInfo, "namespace"> | undefined,
  downstream: ToolRenderers | undefined,
  appearance: CodePreviewRendererAppearance,
): ToolRenderers {
  const DISPLAY_NAME = toolTitle("mcp");
  const identity = nativeMcpIdentity(name, tool);
  const nativeCall = identity.kind === "tool" ? downstream?.renderCall : undefined;
  const nativeComponents = new WeakSet<Component>();
  const receipts = new WeakMap<object, NativeMcpEvidence>();
  const subtitle = (state: RendererState, args: HostContainer | undefined): string => {
    const receipt = Predicate.isObject(state) ? receipts.get(state) : undefined;
    const { action, subject } = nativeMcpHeading(identity, args, receipt);
    return Arr.join(Arr.filter([action, subject], Str.isNonEmpty), " ");
  };
  const heading = (theme: Theme, state: RendererState, args: HostContainer | undefined): Component =>
    previewHeadingText(() => {
      const current = subtitle(state, args);
      return invokeHostCallback(() => renderToolHeader({ title: DISPLAY_NAME, subtitle: current }, theme), escapeControlChars(`${DISPLAY_NAME} ${current}`));
    });
  return nativeRenderers(name, appearance, {
    displayName: DISPLAY_NAME,
    compactSummary: nativeMcpSummary(identity),
    renderCall(args, theme, context, view) {
      if (view === "content") return renderArguments(hostContainer(args), theme);
      if (nativeCall && view === "collapsed") {
        const lastComponent = context.lastComponent && nativeComponents.has(context.lastComponent) ? context.lastComponent : undefined;
        const body = nativeCall(args, theme, { ...context, lastComponent });
        nativeComponents.add(body);
        return body;
      }
      const input = hostContainer(args);
      const contextArgs = hostContainer(context.args);
      const json = identity.kind === "tool" && view === "collapsed" ? argumentsJson(input) : "";
      const preview = json.length > ARGUMENT_PREVIEW_CHARS ? `${Fn.pipe(json, Str.slice(0, ARGUMENT_PREVIEW_CHARS))}…` : json;
      const title = `${DISPLAY_NAME} ${subtitle(context.state, contextArgs)}`;
      const raw = (body: string) => Arr.join(Arr.filter([title, body], Str.isNonEmpty), "\n");
      return safeContent(
        () => {
          const previewLine = preview ? theme.fg("muted", compactPlainText(preview)) : "";
          const body = stack(heading(theme, context.state, contextArgs), previewIssuesSlot(context));
          if (view === "expanded") body.addChild(renderArguments(input, theme));
          else if (preview) body.addChild({ render: (width) => [clipToWidth(previewLine, width)], invalidate() {} });
          return body;
        },
        view === "expanded" ? plainText(() => raw(argumentsJson(input, 2))) : plainRows(raw(preview), 2),
      );
    },

    renderResult(result, options, theme, context, view) {
      const receipt = nativeMcpReceipt(identity, result, hostContainer(context.args));
      if (receipt && Predicate.isObject(context.state)) receipts.set(context.state, receipt);
      if (view !== "collapsed") {
        // The expanded row shows the failure's issue above its error text.
        const issue = context.isError ? nativeMcpErrorIssue(identity, result).message : undefined;
        return renderOutput(result, theme, context, issue);
      }
      if (options.isPartial) {
        const { state } = context;
        const progress = nativeMcpProgress(result);
        return safeContent(() => runningLine(theme, state, progress), plainRows(progress || "Running…", 1));
      }
      // The heading's issue states a failure; its full text and any recovery stay in expansion.
      if (context.isError) return hiddenResult("error", theme, context);
      const envelope = receipt ? soleTextEnvelope(result) : undefined;
      if (envelope?.footer === "saved" && receipt?.fullOutputPath) return hiddenResult("output", theme, context);
      // Truncation issues explain a recognized, owned envelope, so its preview shows only the output.
      const raw = envelope && envelope.footer !== "unknown" ? envelope.body : getFallbackResultText(result.content, context.showImages);
      return renderOutputPreview(Str.trim(raw), theme);
    },
  });
}
