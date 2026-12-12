import * as Predicate from "effect/Predicate";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import * as Rec from "effect/Record";
import { receivedArguments } from "../../argument-failure";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { Text, type Component } from "@earendil-works/pi-tui";
import { cachedComponent } from "pi-cosmic-ui/tool";
import { shellCommandSubject, type BuiltinCompactTool } from "../../builtin-subject";
import { hostObject, ownField, type HostObject } from "../../../shared/untrusted-value";
import { escapeControlChars } from "../../../shared/terminal-text";
import { editOperationInputs, getEditOperations, getPathArg, numericArg, stringArg } from "../../data/args";
import { getEditDiff, getTextContent } from "../../data/results";
import { codePreviewSettings } from "../../../config/state";
import { renderHighlightedText, shouldSkipHighlight } from "../../../syntax/render";
import { limitReachedLine, splitListingNotice, splitShellNotice, withAgentNotes } from "./output-notice";
import { renderGrepOutputLines } from "../../grep-render";
import { createPathListRenderer } from "../../path-list-render";
import { lastDraw } from "../../../preview/last-draw";
import { expandedSection } from "../../../preview/expanded-section";
import { expandedFields } from "../../../preview/expanded-body";
import { headingCounter, headingIsOwnCall, headingShowedSubject, headingWrapped } from "../../../preview/heading-coverage";
import { wrapCommandLine } from "../../../preview/heading-wrap";
import { resultDiffPreview } from "./result-diff";
import { argumentsStreaming, pathPreviewLanguage, renderContentPreview } from "./preview-text";
import { readBody } from "../read";
import { hiddenWhen, stack } from "./components";
import { cachedDeferredPreview } from "./cache";
import { captureCodePreviewSessionCapability } from "../../../application/capability";
import type { PreviewRenderers, RendererState } from "./types";
import { writeDiffPlan } from "./write-result";
import { withoutReportedShellStatus } from "../../builtin-failure-shell";
import { PATH_LIST_EMPTY_OUTPUT } from "../../builtin-result-detail";

const plain = (value: string) => new Text(escapeControlChars(value), 0, 0);

export function builtinExpandedContent(tool: BuiltinCompactTool, cwd: string): PreviewRenderers {
  // A retained row can first expand after its session was replaced.
  const grepOwner = tool === "grep" ? captureCodePreviewSessionCapability() : undefined;
  return {
    renderCall(args, theme, context) {
      const input = hostObject(args);
      const { state, invalidate } = context;
      const path = getPathArg(input);
      // Expansion shows every requested replacement, even one that would change nothing.
      const operations = tool === "edit" ? getEditOperations(input) : [];
      const complete = tool === "edit" && operations.length === editOperationInputs(input).length;
      const body = stack(optionFields(tool, input, complete, theme, state));
      const command = ownField(input, "command");
      if (tool === "bash" && Predicate.isString(command)) body.addChild(commandBody(command, theme, state, invalidate));
      const highlight = !argumentsStreaming(context);
      const requested = stack();
      const add = (content: string, label?: string) => {
        const preview =
          label && !content
            ? new Text(theme.fg("muted", "empty"), 0, 0)
            : renderContentPreview({ content, lang: highlight ? pathPreviewLanguage(path, content) : undefined, theme, invalidate });
        requested.addChild(expandedSection(theme, label, preview));
      };
      const content = ownField(input, "content");
      if (tool === "write" && Predicate.isString(content)) add(content);
      for (const { oldText, newText } of operations) {
        add(oldText, "Old text");
        add(newText, "New text");
      }
      if (requested.children.length) body.addChild(hiddenWhen(requested, () => state.codePreviewCallShownByResult === true));
      return body;
    },
    renderResult(result, _options, theme, context) {
      const { state, invalidate } = context;
      state.codePreviewCallShownByResult = false;
      const input = hostObject(context.args);
      const text = getTextContent(result.content);
      const muted = (value: string) => new Text(theme.fg("muted", value), 0, 0);
      if (context.isError) {
        // Rejections and shell exits are already issues. Keep unshown arguments and output.
        const received = receivedArguments(text);
        if (received !== undefined && input && !Rec.isEmptyRecord(input)) return stack();
        const label = received !== undefined ? "Received arguments" : tool === "bash" ? "Output" : "Error";
        const shown = received ?? (tool === "bash" ? Str.trimEnd(Arr.join(withoutReportedShellStatus(Str.split(text, "\n")), "\n")) : text);
        return shown ? expandedSection(theme, label, new Text(theme.fg("error", escapeControlChars(shown)), 0, 0)) : stack();
      }
      if (tool === "read") return expandedSection(theme, undefined, readBody(result, theme, context, "content"));
      const details = hostObject(result.details);
      if (tool === "edit" || tool === "write") {
        const change = tool === "edit" ? getEditDiff(details) : writeDiffPlan(context, details);
        let body: Component = stack();
        if (change && (Predicate.isString(change) || change.kind === "diff")) body = resultDiffPreview(context, theme, change, "content");
        else if (change && !Predicate.isString(change) && change.kind === "skipped" && change.measured) body = muted(escapeControlChars(change.reason));
        // Pi's confirmations restate the success the heading shows; retain any other text.
        const raw = text && !(tool === "edit" ? EDIT_SUCCESS : WRITE_SUCCESS).test(text);
        return stack(expandedSection(theme, raw ? "Diff" : undefined, body), raw ? expandedSection(theme, "Raw result", plain(text)) : undefined);
      }
      const split = tool === "bash" ? splitShellNotice : splitListingNotice;
      const { lines, notice } = split(Str.split(text, "\n"));
      const output = Arr.join(lines, "\n");
      // Once the body has a second kind of content, each kind is labeled.
      if (tool === "bash") {
        const body = plain(Str.trimEnd(output));
        const section = notice === undefined ? commandResult(theme, body, state) : expandedSection(theme, "Output", body);
        return withAgentNotes(section, theme, notice);
      }
      let body: Component;
      if (tool === "grep") {
        const highlight = !shouldSkipHighlight(output);
        body = cachedDeferredPreview(
          state,
          "grepExpandedContent",
          [output, input, theme],
          output.length,
          "Rendering…",
          theme,
          (active) => {
            const matches = renderGrepOutputLines(output, theme, input, invalidate, active && highlight);
            return new Text(Arr.join(matches, "\n"), 0, 0);
          },
          invalidate,
          grepOwner,
        );
      } else if (Str.trim(output) === PATH_LIST_EMPTY_OUTPUT[tool]) {
        // An empty listing's note is not a path, so it gets no path marker.
        body = muted(PATH_LIST_EMPTY_OUTPUT[tool]);
      } else {
        const list = createPathListRenderer(Str.split(output, "\n"), cwd, theme, codePreviewSettings.pathIcons);
        body = new Text(Arr.join(list.renderChunk(list.lines), "\n"), 0, 0);
      }
      // Only a preview heading needs the limit line; the compact counter states it.
      const stated = limitReachedLine(tool, details, input);
      const limit = stated === undefined ? undefined : hiddenWhen(muted(stated), () => !headingIsOwnCall(state));
      const label = notice === undefined ? undefined : RESULT_LABELS[tool];
      return withAgentNotes(expandedSection(theme, label, stack(body, limit)), theme, notice);
    },
  };
}

const EDIT_SUCCESS = /^Successfully replaced (?:\d+ block\(s\)|text) in [^\n]+\.$/u;
const WRITE_SUCCESS = /^Successfully wrote (?:\d+ bytes )?to [^\n]+$/u;
const RESULT_LABELS = { grep: "Matches", find: "Paths", ls: "Entries" };

/** An argument's name as a field label: `file_path` and `ignoreCase` read `File path`, `Ignore case`. */
function fieldLabel(key: string): string {
  const words = Fn.pipe(key, Str.replace(/(?<=\p{Ll})(?=\p{Lu})/gu, " "), Str.replace(/[_\s]+/gu, " "), Str.trim, Str.toLowerCase);
  return `${Str.toUpperCase(Fn.pipe(words, Str.slice(0, 1)))}${Fn.pipe(words, Str.slice(1))}`;
}

/**
 * Labeled argument fields, without the target once the heading has shown the whole subject, and without options the tool's own preview heading or the compact
 * heading's counter states.
 */
function optionFields(
  tool: BuiltinCompactTool,
  args: HostObject | undefined,
  completeEdits: boolean,
  theme: Theme,
  state: RendererState,
): Component | undefined {
  const shown = new Set<string>();
  if (tool === "bash") shown.add("command");
  if (tool === "write") shown.add("content");
  if (tool === "read") shown.add("offset").add("limit");
  if (tool === "edit" && completeEdits) shown.add("edits").add("oldText").add("newText");
  const listing = tool === "grep" || tool === "find" || tool === "ls";
  const fields = Arr.flatMap(Rec.toEntries(args ?? {}), ([key, value]) => {
    if (shown.has(key) || value === undefined || value === false || value === null) return [];
    const target = key === "path" || key === "file_path" || (key === "pattern" && (tool === "grep" || tool === "find"));
    const limit = listing && key === "limit";
    const glob = tool === "grep" && key === "glob" && stringArg(args, "glob") !== "";
    const text = value === true ? "yes" : Predicate.isString(value) || Predicate.isNumber(value) ? String(value) : (JSON.stringify(value) ?? "");
    return [
      {
        label: fieldLabel(key),
        lines: [text],
        target: target && Predicate.isString(value),
        previewHeading: glob || (limit && Boolean(numericArg(args, "limit"))),
        counter: limit && Predicate.isNumber(value) ? `limit reached: ${value}` : undefined,
      },
    ];
  });
  if (!fields.length) return undefined;
  const cache = lastDraw((targets: boolean, own: boolean, counter: string | undefined) =>
    expandedFields(
      theme,
      Arr.filter(fields, (field) => (targets || !field.target) && !(own && field.previewHeading) && (field.counter === undefined || field.counter !== counter)),
    ),
  );
  return {
    render(width) {
      const own = headingIsOwnCall(state);
      return cache.render(!headingShowedSubject(state), own, own ? undefined : headingCounter(state)).render(width);
    },
    invalidate: cache.invalidate,
  };
}

/**
 * A shell call's command beneath a heading that doesn't show it exactly, labeled `Command` so it reads apart from the `Output` after it. The tool's own preview
 * heading draws the exact command, every line of it; a compact heading shows it only when it is one line it showed whole.
 */
function commandBody(command: string, theme: Theme, state: RendererState, invalidate?: () => void): Component {
  // The heading's subject is this command exactly unless display normalization changed it.
  const headingSubject = shellCommandSubject(command) === command;
  let section: Component | undefined;
  return {
    render(width) {
      const shown = !headingShowedSubject(state) || !(headingIsOwnCall(state) || headingSubject);
      state.codePreviewCommandShown = shown;
      if (!shown) return [];
      section ??= expandedSection(theme, "Command", commandLines(renderHighlightedText(command, "bash", theme, invalidate)));
      return section.render(width);
    },
    invalidate: () => {
      section = undefined;
    },
  };
}

/**
 * A command's lines, each wrapped as the preview heading wraps it, so a wrapped line's continuation hangs two columns and reads apart from the command's next
 * line.
 */
function commandLines(lines: readonly string[]): Component {
  return cachedComponent((width) => Arr.flatMap(lines, (line) => wrapCommandLine(line, width)));
}

/** Label the output under a visible command or a heading whose command wraps to the body's column. */
function commandResult(theme: Theme, body: Component, state: RendererState): Component {
  const unlabeled = expandedSection(theme, undefined, body);
  const labeled = expandedSection(theme, "Output", body);
  return {
    render: (width) => (state.codePreviewCommandShown === true || headingWrapped(state) ? labeled : unlabeled).render(width),
    invalidate: () => {
      unlabeled.invalidate();
      labeled.invalidate();
    },
  };
}
