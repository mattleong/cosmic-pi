import type {
  AgentToolResult,
  Theme,
  ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Container, Text, visibleWidth, type Component } from "@earendil-works/pi-tui";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import {
  compactPlainText,
  expandedBody,
  expandedDetails,
  expandedFields,
  expandedSection,
  expandedText,
  getTextContent,
  headingShowedSubject,
  middleElide,
  previewHeadingText,
  previewIssuesSlot,
  type ExpandedField,
  type ToolCallCollapsedStyle,
} from "pi-code-previews";
import { findOrUndefined } from "pi-cosmic-core/array";
import { formatBytes } from "pi-cosmic-core/display";
import { formatDisplayPath } from "pi-cosmic-core/platform/paths";
import { sanitizeTerminalLine } from "pi-cosmic-core/security";
import { clipToWidth, joinInline, wrapFacts } from "pi-cosmic-ui/manager";
import {
  composeToolComponent,
  renderToolHeader,
  toolRunningLine,
  toolStatusLine,
} from "pi-cosmic-ui/tool";
import {
  imageHeadingPrompt,
  imageHeadingsShowPrompt,
  imageRecord,
  restatesImageFailure,
} from "./compact-summary.ts";
import { imageResultText } from "./result-text.ts";
import { imageStageText, isImageStage, type CodexImageDetails, type ToolParams } from "./types.ts";

const IMAGE_TITLE = "OpenAI image";

export interface ImageView {
  readonly record: CodexImageDetails | undefined;
  readonly text: string;
  readonly imageBytes: number | undefined;
  readonly cwd: string;
}

interface ImageBodyOptions {
  readonly expanded: boolean;
  readonly isError: boolean;
  readonly nested: boolean;
}

interface ImageResultContext {
  readonly cwd: string;
  readonly isError: boolean;
}

export const base64ByteLength = (data: string): number => {
  const padding = Fn.pipe(data, Str.endsWith("==")) ? 2 : Fn.pipe(data, Str.endsWith("=")) ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
};

const imageViewOf = <Details>(result: AgentToolResult<Details>, cwd: string): ImageView => {
  const image = findOrUndefined(result.content, (part) => part.type === "image");
  return {
    record: imageRecord(result.details),
    text: getTextContent(result.content),
    imageBytes: image?.type === "image" ? base64ByteLength(image.data) : undefined,
    cwd,
  };
};

const OPTION_LABELS: ReadonlyMap<string, string> = new Map([
  ["action", "Action"],
  ["images", "Input image"],
  ["model", "Model"],
  ["imageModel", "Image model"],
  ["outputFormat", "Output format"],
  ["save", "Save"],
  ["saveDir", "Save directory"],
]);

interface ImageRequestOptions {
  readonly prompt: boolean;
  readonly action: boolean;
  /** The session directory input and save paths read against. */
  readonly cwd: string;
  /**
   * The row's renderer state when its heading names the prompt; the Prompt section then draws
   * unless that heading showed the prompt exactly.
   */
  readonly headingState?: WeakKey | undefined;
}

const PATH_OPTIONS: ReadonlySet<string> = new Set(["images", "saveDir"]);

const optionFields = (args: Partial<ToolParams>, shown: ImageRequestOptions): ExpandedField[] =>
  Arr.flatMap(Rec.toEntries<string, unknown>(args), ([key, value]) => {
    if (key === "prompt" || (key === "action" && shown.action) || value === undefined) return [];
    const entries: readonly unknown[] = Arr.isArray(value) ? value : [value];
    return [
      {
        label: OPTION_LABELS.get(key) ?? key,
        lines: Arr.map(entries, (entry) => {
          const encoded: string | undefined = Predicate.isString(entry)
            ? PATH_OPTIONS.has(key)
              ? formatDisplayPath(entry, shown.cwd)
              : entry
            : JSON.stringify(entry);
          return compactPlainText(encoded ?? "undefined");
        }),
      },
    ];
  });

export function renderImageRequest(
  args: Partial<ToolParams>,
  theme: Theme,
  shown: ImageRequestOptions,
): Component {
  return expandedBody(
    !shown.prompt && Predicate.isString(args.prompt)
      ? promptSection(theme, args.prompt, shown.headingState)
      : undefined,
    expandedFields(theme, optionFields(args, shown)),
  );
}

function promptSection(theme: Theme, prompt: string, headingState: WeakKey | undefined): Component {
  const section = expandedText(theme, "Prompt", [compactPlainText(prompt)]);
  if (headingState === undefined || !imageHeadingsShowPrompt(prompt)) return section;
  return {
    render: (width) => (headingShowedSubject(headingState) ? [] : section.render(width)),
    invalidate: () => section.invalidate(),
  };
}

export function renderImageCall(
  args: Partial<ToolParams>,
  theme: Theme,
  context: { readonly expanded: boolean; readonly state: object; readonly cwd: string },
): Component {
  const prompt = Predicate.isString(args.prompt) ? args.prompt : "";
  // Built with the call so a collapsed row's heading keeps room for the row's tag when it wraps.
  const heading = previewHeadingText(() =>
    renderToolHeader({ title: IMAGE_TITLE, subtitle: imageHeadingPrompt(prompt) }, theme),
  );
  const issues = previewIssuesSlot(context);
  const { expanded, cwd } = context;
  return composeToolComponent((width) => {
    if (width <= 0) return [];
    const lines = [...heading.render(width), ...issues.render(width)];
    if (expanded)
      lines.push(
        ...renderImageRequest(args, theme, {
          prompt: imageHeadingsShowPrompt(prompt),
          action: false,
          cwd,
        }).render(width),
      );
    return lines;
  });
}

const rawText = (view: ImageView): string =>
  Str.trim(view.text) && (!view.record || view.text !== imageResultText(view.record))
    ? view.text
    : "";

const imageModels = (record: CodexImageDetails, expanded: boolean): string =>
  expanded
    ? Arr.join(
        Arr.filter(
          [record.imageModel, `via ${record.model}`],
          (part): part is string => Predicate.isString(part) && Str.isNonEmpty(part),
        ),
        " ",
      )
    : (record.imageModel ?? "");

const imageFormat = (record: CodexImageDetails, view: ImageView): string =>
  joinInline([
    Str.toUpperCase(record.outputFormat),
    view.imageBytes === undefined ? undefined : formatBytes(view.imageBytes),
  ]);

const savedPath = (record: CodexImageDetails, view: ImageView): string =>
  record.savedPath ? compactPlainText(formatDisplayPath(record.savedPath, view.cwd)) : "";

const SAVED_TO = "Saved to";

/**
 * Collapsed, the saved file stays on one line: its path when that fits, otherwise its file name,
 * shortened in the middle if even that is too wide. Expanded Details shows the whole path.
 */
const fittedSavedPath = (saved: string, room: number): string => {
  if (visibleWidth(saved) <= room) return saved;
  const name = Option.getOrElse(Arr.last(Str.split(saved, "/")), () => saved);
  return middleElide(name || saved, room);
};

/** A collapsed preview's facts: one muted summary line and where the image was saved. */
const collapsedFacts = (record: CodexImageDetails, view: ImageView, theme: Theme): Component[] => {
  const summary = joinInline([imageFormat(record, view), imageModels(record, false)]);
  const saved = sanitizeTerminalLine(savedPath(record, view));
  return [
    // Facts wrap between whole facts, so no row ends with a separator.
    composeToolComponent((width) =>
      Number.isFinite(width) && width >= 1
        ? Arr.map(wrapFacts(sanitizeTerminalLine(summary), width), (line) =>
            theme.fg("muted", line),
          )
        : [],
    ),
    ...(saved
      ? [
          composeToolComponent((width) => [
            clipToWidth(
              `${theme.fg("muted", SAVED_TO)} ${theme.fg(
                "toolOutput",
                fittedSavedPath(saved, Math.max(1, width - visibleWidth(SAVED_TO) - 1)),
              )}`,
              width,
            ),
          ]),
        ]
      : []),
  ];
};

/** Expanded, the image's facts share one label column beneath the heading. */
const factField = (label: string, value: string): ExpandedField[] =>
  Str.isNonEmpty(value) ? [{ label, lines: [sanitizeTerminalLine(value)] }] : [];

const expandedFacts = (record: CodexImageDetails, view: ImageView, theme: Theme): Component =>
  expandedFields(theme, factField("Image", imageFormat(record, view)));

/** The model route and the saved file are technical facts, so they close the body in Details. */
const technicalDetails = (record: CodexImageDetails, view: ImageView, theme: Theme): Component => {
  const saved = savedPath(record, view);
  return expandedDetails(theme, [
    sanitizeTerminalLine(imageModels(record, true)),
    saved ? `${SAVED_TO} ${sanitizeTerminalLine(saved)}` : "",
  ]);
};

// An error that only restates its issue adds nothing; the issue above already shows it.
const restatesIssue = (raw: string, error: boolean): boolean => error && restatesImageFailure(raw);

const expandedExtras = (
  record: CodexImageDetails | undefined,
  raw: string,
  error: boolean,
  theme: Theme,
): Component =>
  expandedBody(
    record?.revisedPrompt
      ? expandedText(theme, "Revised prompt", [compactPlainText(record.revisedPrompt)])
      : undefined,
    raw && !restatesIssue(raw, error)
      ? expandedText(
          theme,
          error ? "Error" : "Raw result",
          Str.split(Str.trimEnd(compactPlainText(raw)), "\n"),
          error ? "error" : "toolOutput",
        )
      : undefined,
  );

/**
 * Whether expanding a delivered image's message reveals more than its collapsed frame: the prompt
 * and the image's facts whenever there is a record, or the result's own text.
 */
export const imageMessageRevealsMore = (view: ImageView): boolean =>
  view.record !== undefined || rawText(view) !== "";

export function renderImageBody(
  view: ImageView,
  options: ImageBodyOptions,
  theme: Theme,
): Component {
  const { record } = view;
  const raw = rawText(view);
  const error = options.isError && !record;
  const cancelled =
    record?.status === "cancelled" && !options.nested && !options.isError
      ? new Text(toolStatusLine(theme, "stopped", "Cancelled"), 0, 0)
      : undefined;
  if (options.expanded || options.nested)
    return expandedBody(
      cancelled,
      record && expandedFacts(record, view, theme),
      options.expanded ? expandedExtras(record, raw, error, theme) : undefined,
      record && technicalDetails(record, view, theme),
    );
  const container = new Container();
  if (cancelled) container.addChild(cancelled);
  // The shell draws the expansion affordance the row or message declares.
  if (record) for (const fact of collapsedFacts(record, view, theme)) container.addChild(fact);
  return container;
}

const imageResultRenderer =
  (expandedStyle?: ToolCallCollapsedStyle) =>
  <Details>(
    result: AgentToolResult<Details>,
    options: ToolRenderResultOptions,
    theme: Theme,
    context: ImageResultContext,
  ): Component => {
    const nested = expandedStyle !== undefined;
    if (options.isPartial) {
      // The compact heading already shows the stage alongside the prompt.
      if (expandedStyle === "compact") return new Container();
      const line = isImageStage(result.details)
        ? toolStatusLine(theme, "running", imageStageText(result.details))
        : toolRunningLine(theme);
      const status = new Text(line, 0, 0);
      return nested ? expandedSection(theme, undefined, status) : status;
    }
    return renderImageBody(
      imageViewOf(result, context.cwd),
      { expanded: nested || options.expanded, isError: context.isError, nested },
      theme,
    );
  };

export const renderImageResult = imageResultRenderer();

export const renderImageContent = imageResultRenderer;
