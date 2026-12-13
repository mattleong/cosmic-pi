import type { AgentToolResult, Theme } from "@earendil-works/pi-coding-agent";
import { Text, type Component } from "@earendil-works/pi-tui";
import * as Predicate from "effect/Predicate";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { renderToolHeader, toolRunningLine } from "pi-cosmic-ui/tool";
import { clipToWidth } from "pi-cosmic-ui/manager";
import { hostContainer } from "../shared/untrusted-value";
import { codePreviewSettings } from "../config/state";
import { expandedLines, expandedSection } from "../preview/expanded-section";
import { expandedText } from "../preview/expanded-body";
import { previewHeadingText } from "../preview/heading-wrap";
import { renderCompactChildren } from "../preview/compact-children";
import { previewIssuesSlot } from "../preview/preview-issues";
import { lastDraw } from "../preview/last-draw";
import { getCodePreviewAnimationFrame } from "../preview/tool-timing";
import { hiddenPreviewExpandHintForShell, renderHiddenPreviewExpandHint } from "../preview/bordered-tool-call";
import { renderNativeCodemodeProgram } from "./native-codemode-source";
import { escapeControlChars } from "../shared/terminal-text";
import type { CodePreviewRendererAppearance } from "../application/renderer-contract";
import { previewBodiesShowContent } from "../preview/expand-affordance";
import { toolTitle } from "./presentation";
import { nativeRenderers } from "./native-renderers";
import { stack } from "./renderers/shared/components";
import { getFallbackResultText, getTextContent } from "./data/results";
import type { PreviewContext, RendererState } from "./renderers/shared/types";
import { nativeCodemodeChildren, nativeCodemodeHeader, nativeCodemodeSummary } from "./native-codemode-summary";
import { nativeCodemodeEvidence, nativeEvidenceComplete, nativeEvidenceCoverage, type NativeCallEvidence } from "./native-codemode-evidence";
import { ownString, runningLine, safeContent } from "./native-safe-content";
import { parseNativeTruncatedOutput } from "./native-truncation";
import { renderScriptOutput, splitScriptError, withoutCallSummary, withoutRestatedError } from "./native-codemode-output";
import { sanitizeDiagnosticContent } from "pi-cosmic-core/security";
import { argumentsStreaming } from "./renderers/shared/preview-text";
import { createNativeDiscoveryProjector, nativeDiscoveryLabel, nativeDiscoveryNote } from "./native-codemode-discovery";

/** Rows cached until the width, the animation frame, or the timing setting changes. */
function frameCachedRows(
  state: RendererState,
  animated: boolean,
  draw: (width: number, animationFrame: number, timingEnabled: boolean) => string[],
): Component {
  const cache = lastDraw(draw);
  return {
    render: (width) => cache.render(width, animated ? getCodePreviewAnimationFrame({ state }) : 0, codePreviewSettings.toolCallTiming),
    invalidate: cache.invalidate,
  };
}

// A heading holds only its text, never the call's arguments.
const fixedHeading = (text: string): Component => previewHeadingText(() => text);

const rawText = (theme: Theme, text: string) =>
  Arr.join(
    Arr.map(Str.split(text, "\n"), (line) => theme.fg("toolOutput", escapeControlChars(line))),
    "\n",
  );

function unexplainedError(scriptError: string, evidence: NativeCallEvidence): string {
  const calls = evidence.kind === "available" ? evidence.calls : [];
  const errors = Arr.flatMap(calls, (call) => (call.status === "error" && call.error !== undefined ? [call.error] : []));
  const rest = withoutRestatedError(scriptError, errors);
  return Str.trim(nativeEvidenceComplete(evidence) ? withoutCallSummary(rest) : rest);
}

export function createNativeCodemodeRenderers(cwd: string, appearance: CodePreviewRendererAppearance) {
  const discovery = createNativeDiscoveryProjector();
  const summary = nativeCodemodeSummary(cwd, discovery);
  const style = appearance.collapsedStyle ?? codePreviewSettings.toolCallCollapsedStyle;
  const project = (phase: "running" | "settled", result: AgentToolResult<unknown>, context: PreviewContext) => {
    const args = Predicate.isObject(context.args) ? context.args : {};
    return summary({ phase, args, result, context: { ...context, args } });
  };

  return nativeRenderers("codemode", appearance, {
    compactSummary: previewBodiesShowContent(summary, style),
    showShortTiming: true,
    renderCall(args, theme, context, view) {
      const input = hostContainer(args);
      const label = nativeDiscoveryLabel(discovery(input));
      const program = renderNativeCodemodeProgram(
        ownString(input, "code") ?? "",
        theme,
        { expanded: view !== "collapsed", argumentsStreaming: argumentsStreaming(context), invalidate: context.invalidate },
        label ? nativeDiscoveryNote : undefined,
      );
      if (view === "content") return safeContent(() => expandedSection(theme, "Program", program), program);
      const title = toolTitle("codemode");
      const fallback = new Text(label ? `${title} ${label}` : title, 0, 0);
      return safeContent(
        () => {
          const heading = renderToolHeader({ title, ...(label && { subtitle: label }) }, theme);
          return stack(fixedHeading(heading), previewIssuesSlot(context), program);
        },
        stack(fallback, program),
      );
    },
    renderResult(result, options, theme, context, view) {
      const { state, isError } = context;
      if (view === "collapsed") {
        const projected = project(options.isPartial ? "running" : "settled", result, context);
        if (!projected) return safeContent(() => renderHiddenPreviewExpandHint({ state }, theme, "details"), "▸ details");
        // The output the calls produced stays hidden collapsed; the row's tag names it.
        const hiddenOutput =
          !options.isPartial && result.content.length
            ? hiddenPreviewExpandHintForShell(context, theme, isError || projected.outcome === "error" ? "error" : "output")
            : "";
        return safeContent(
          () =>
            frameCachedRows(state, true, (width, animationFrame, timingEnabled) => {
              const rows = renderCompactChildren(projected.children, theme, width, { animationFrame, timingEnabled });
              const counter = projected.action ? projected.counters?.[0] : undefined;
              if (counter) rows.unshift(clipToWidth(theme.fg("muted", counter), width));
              // The program's own state: running children don't say the program still runs.
              if (options.isPartial) rows.push(...new Text(toolRunningLine(theme, animationFrame), 0, 0).render(width));
              if (hiddenOutput) rows.push(clipToWidth(hiddenOutput, width, ""));
              return rows;
            }),
          "▸ details",
        );
      }
      const raw = getFallbackResultText(result.content, context.showImages);
      return safeContent(() => {
        const body = stack();
        const evidence = nativeCodemodeEvidence(hostContainer(result.details));
        const phase = context.isPartial ? "running" : "settled";
        const children = nativeCodemodeChildren(evidence, phase, cwd);
        const coverage = nativeEvidenceComplete(evidence) ? undefined : nativeEvidenceCoverage(evidence);
        if (children.entries.length || coverage) {
          const animated = Arr.some(children.entries, ({ status }) => status === "pending" || status === "running");
          const list = frameCachedRows(state, animated, (width, animationFrame, timingEnabled) => {
            const rows = renderCompactChildren(children, theme, width, { all: true, layout: "expanded", animationFrame, timingEnabled });
            if (coverage) rows.push(...new Text(theme.fg("muted", coverage), 0, 0).render(width));
            return rows;
          });
          body.addChild(expandedSection(theme, undefined, list));
        }
        // Running children don't say the program still runs. The shared expansion states this itself.
        if (view === "expanded" && style === "preview" && context.isPartial) body.addChild(runningLine(theme, state));
        const add = (label: string, value: string) => body.addChild(expandedSection(theme, label, expandedLines(Str.split(value, "\n"))));
        if (!nativeCodemodeHeader(result)) {
          if (evidence.fullOutputPath) body.addChild(expandedText(theme, "Saved output", [sanitizeDiagnosticContent(evidence.fullOutputPath)], "muted"));
          if (raw) add("Output", rawText(theme, raw));
          return body;
        }
        // Pi's header restates the outcome and timing. Truncation envelopes stay intact.
        const parts = result.content.slice(1);
        const text = getTextContent(parts);
        const images = getFallbackResultText(
          Arr.filter(parts, (part) => part.type === "image"),
          context.showImages,
        );
        const first = parts[0];
        if (evidence.fullOutputPath !== undefined || (first?.type === "text" && parseNativeTruncatedOutput(first.text) !== undefined)) {
          const full = Arr.join(Arr.filter([text, images], Str.isNonEmpty), "\n");
          if (Str.trim(full)) add("Output", rawText(theme, full));
          return body;
        }
        const { output, scriptError } = splitScriptError(text);
        const rendered: string[] = [];
        if (Str.trim(output)) rendered.push(renderScriptOutput(Str.trimEnd(output), theme));
        if (images) rendered.push(rawText(theme, images));
        if (rendered.length) add("Output", Arr.join(rendered, "\n"));
        if (scriptError !== undefined) {
          const issues = project("settled", result, context)?.issues ?? [];
          if (!Arr.some(issues, (issue) => issue.code === "native-script-error")) {
            const remaining = unexplainedError(scriptError, evidence);
            if (remaining) add("Script error", rawText(theme, remaining));
          }
        }
        return body;
      }, raw);
    },
  });
}
