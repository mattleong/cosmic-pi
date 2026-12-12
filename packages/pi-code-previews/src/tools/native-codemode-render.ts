import type { AgentToolResult, Theme } from "@earendil-works/pi-coding-agent";
import { Container, Text, type Component } from "@earendil-works/pi-tui";
import * as Predicate from "effect/Predicate";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { renderToolHeader, toolRunningLine } from "pi-cosmic-ui/tool";
import { clipToWidth } from "pi-cosmic-ui/manager";
import { hostContainer, type HostContainer } from "../shared/untrusted-value";
import { codePreviewSettings } from "../config/state";
import { expandedSection } from "../preview/expanded-section";
import { expandedText } from "../preview/expanded-body";
import { previewHeadingText } from "../preview/heading-wrap";
import { renderCompactChildren } from "../preview/compact-children";
import { previewIssuesSlot } from "../preview/preview-issues";
import { lastDraw } from "../preview/last-draw";
import { getCodePreviewAnimationFrame } from "../preview/tool-timing";
import {
  hiddenPreviewExpandHintForShell,
  renderHiddenPreviewExpandHint,
} from "../preview/bordered-tool-call";
import { renderNativeCodemodeProgram } from "./native-codemode-source";
import { escapeControlChars } from "../shared/terminal-text";
import type { CodePreviewRendererAppearance } from "../application/renderer-contract";
import type { CompactSummary } from "./compact-summary";
import { previewBodiesShowContent } from "../preview/expand-affordance";
import { withCodePreviewRenderers } from "./cooperative-tools";
import { getFallbackResultText, getTextContent } from "./data/results";
import type {
  CodePreviewRenderers,
  PreviewContext,
  PreviewRenderers,
  RendererState,
} from "./renderers/shared/types";
import {
  nativeCodemodeChildren,
  nativeCodemodeHeader,
  nativeCodemodeSummary,
} from "./native-codemode-summary";
import {
  nativeCodemodeEvidence,
  nativeEvidenceComplete,
  nativeEvidenceCoverage,
  type NativeCallEvidence,
} from "./native-codemode-evidence";
import { ownString, runningLine, safeContent } from "./native-safe-content";
import { parseNativeTruncatedOutput } from "./native-truncation";
import {
  renderScriptOutput,
  splitScriptError,
  withoutCallSummary,
  withoutRestatedError,
} from "./native-codemode-output";
import { sanitizeDiagnosticContent } from "pi-cosmic-core/security";
import { argumentsStreaming } from "./renderers/shared/preview-text";
import {
  createNativeDiscoveryProjector,
  nativeDiscoveryLabel,
  nativeDiscoveryNote,
} from "./native-codemode-discovery";

const programSource = (args: HostContainer | undefined): string => ownString(args, "code") ?? "";

/** Rows cached until the width, the animation frame, or the timing setting changes. */
function frameCachedRows(
  state: RendererState,
  animated: boolean,
  draw: (width: number, animationFrame: number, timingEnabled: boolean) => string[],
): Component {
  const cache = lastDraw(draw);
  return {
    render: (width) =>
      cache.render(
        width,
        animated ? getCodePreviewAnimationFrame({ state }) : 0,
        codePreviewSettings.toolCallTiming,
      ),
    invalidate: cache.invalidate,
  };
}

function renderCallList(
  children: NonNullable<CompactSummary["children"]>,
  evidence: NativeCallEvidence,
  theme: Theme,
  state: RendererState,
): Component {
  const animated = Arr.some(
    children.entries,
    (child) => child.status === "pending" || child.status === "running",
  );
  const coverage = nativeEvidenceComplete(evidence) ? undefined : nativeEvidenceCoverage(evidence);
  return frameCachedRows(state, animated, (width, animationFrame, timingEnabled) => {
    const rows = renderCompactChildren(children, theme, width, {
      all: true,
      layout: "flat",
      animationFrame,
      timingEnabled,
    });
    if (coverage) rows.push(...new Text(theme.fg("muted", coverage), 0, 0).render(width));
    return rows;
  });
}

// Built outside the render call, so the heading holds only its text, never the call's arguments.
const fixedHeading = (text: string): Component => previewHeadingText(() => text);

const rawText = (theme: Theme, text: string) =>
  Arr.join(
    Arr.map(Str.split(text, "\n"), (line) => theme.fg("toolOutput", escapeControlChars(line))),
    "\n",
  );

function unexplainedError(scriptError: string, evidence: NativeCallEvidence): string {
  const calls = evidence.kind === "available" ? evidence.calls : [];
  const errors = Arr.flatMap(calls, (call) =>
    call.status === "error" && call.error !== undefined ? [call.error] : [],
  );
  const rest = withoutRestatedError(scriptError, errors);
  return Str.trim(nativeEvidenceComplete(evidence) ? withoutCallSummary(rest) : rest);
}

export function createNativeCodemodeRenderers(
  cwd: string,
  appearance: CodePreviewRendererAppearance,
): CodePreviewRenderers<unknown, unknown, RendererState> {
  const discovery = createNativeDiscoveryProjector();
  const summary = nativeCodemodeSummary(cwd, discovery);
  const previewStyle =
    (appearance.collapsedStyle ?? codePreviewSettings.toolCallCollapsedStyle) === "preview";

  const program = (
    input: HostContainer | undefined,
    theme: Theme,
    context: PreviewContext,
    expanded: boolean,
  ) => {
    const label = nativeDiscoveryLabel(discovery(input));
    const body = renderNativeCodemodeProgram(
      programSource(input),
      theme,
      {
        expanded,
        argumentsStreaming: argumentsStreaming(context),
        invalidate: context.invalidate,
      },
      label ? nativeDiscoveryNote : undefined,
    );
    return { label, body };
  };

  const project = (
    phase: "running" | "settled",
    result: AgentToolResult<unknown>,
    context: PreviewContext,
  ) => {
    const args = Predicate.isObject(context.args) ? context.args : {};
    return summary({ phase, args, result, context: { ...context, args } });
  };

  // The shared expanded composition states that the script is still running under its heading,
  // so only the tool's own expanded body, drawn without that composition, says so here.
  const outputRenderer =
    (statesRunning: boolean): PreviewRenderers["renderResult"] =>
    (result, _options, theme, context) => {
      const raw = getFallbackResultText(result.content, context.showImages);
      return safeContent(() => {
        const body = new Container();
        const evidence = nativeCodemodeEvidence(hostContainer(result.details));
        const children = nativeCodemodeChildren(
          evidence,
          context.isPartial ? "running" : "settled",
          cwd,
        );
        if (children.entries.length || !nativeEvidenceComplete(evidence))
          body.addChild(
            expandedSection(
              theme,
              "Calls",
              renderCallList(children, evidence, theme, context.state),
            ),
          );
        // The program's own state: running children don't say the program still runs.
        if (statesRunning && previewStyle && context.isPartial)
          body.addChild(runningLine(theme, context.state));
        const add = (label: string, value: string) =>
          body.addChild(expandedSection(theme, label, new Text(value, 0, 0)));
        if (!nativeCodemodeHeader(result)) {
          if (evidence.fullOutputPath)
            body.addChild(
              expandedText(
                theme,
                "Saved output",
                [sanitizeDiagnosticContent(evidence.fullOutputPath)],
                "muted",
              ),
            );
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
        if (
          evidence.fullOutputPath !== undefined ||
          (first?.type === "text" && parseNativeTruncatedOutput(first.text) !== undefined)
        ) {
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
    };
  const renderOutput = outputRenderer(true);

  return withCodePreviewRenderers<unknown, unknown, RendererState>(
    { name: "codemode" },
    {
      renderCall(args, theme, context) {
        const { label, body: source } = program(
          hostContainer(args),
          theme,
          context,
          context.expanded,
        );
        const fallback = new Container();
        fallback.addChild(new Text(label ? `codemode ${label}` : "codemode", 0, 0));
        fallback.addChild(source);
        return safeContent(() => {
          const body = new Container();
          body.addChild(
            fixedHeading(
              renderToolHeader({ title: "codemode", ...(label && { subtitle: label }) }, theme),
            ),
          );
          body.addChild(previewIssuesSlot(context));
          body.addChild(source);
          return body;
        }, fallback);
      },
      renderResult(result, options, theme, context) {
        if (options.expanded) return renderOutput(result, options, theme, context);
        const { state, isError } = context;
        const projected = project(options.isPartial ? "running" : "settled", result, context);
        if (!projected)
          return safeContent(
            () => renderHiddenPreviewExpandHint({ state }, theme, "details"),
            "▸ details",
          );
        // The output the calls produced stays hidden collapsed; the row's tag names it.
        const hiddenOutput =
          !options.isPartial && result.content.length
            ? hiddenPreviewExpandHintForShell(
                context,
                theme,
                isError || projected.outcome === "error" ? "error" : "output",
              )
            : "";
        return safeContent(
          () =>
            frameCachedRows(state, true, (width, animationFrame, timingEnabled) => {
              const rows = renderCompactChildren(projected.children, theme, width, {
                animationFrame,
                timingEnabled,
              });
              const counter = projected.action ? projected.counters?.[0] : undefined;
              if (counter) rows.unshift(clipToWidth(theme.fg("muted", counter), width));
              // The program's own state: running children don't say the program still runs.
              if (options.isPartial)
                rows.push(...new Text(toolRunningLine(theme, animationFrame), 0, 0).render(width));
              if (hiddenOutput) rows.push(clipToWidth(hiddenOutput, width, ""));
              return rows;
            }),
          "▸ details",
        );
      },
    },
    {
      ...appearance,
      compactSummary: previewBodiesShowContent(summary, previewStyle ? "preview" : "compact"),
      animateProgress: true,
      showShortTiming: true,
      expandedContent: {
        renderCall(args, theme, context) {
          const { body } = program(hostContainer(args), theme, context, true);
          return safeContent(() => expandedSection(theme, "Program", body), body);
        },
        renderResult: outputRenderer(false),
      },
    },
  );
}
