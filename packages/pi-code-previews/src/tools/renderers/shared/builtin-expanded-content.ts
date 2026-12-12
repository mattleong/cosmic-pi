import * as Predicate from "effect/Predicate";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import * as Rec from "effect/Record";
import { receivedArguments } from "../../argument-failure";
import type { AgentToolResult, Theme } from "@earendil-works/pi-coding-agent";
import { Container, Text, type Component } from "@earendil-works/pi-tui";
import { cachedComponent } from "pi-cosmic-ui/tool";
import { shellCommandSubject, type BuiltinCompactTool } from "../../builtin-subject";
import { hostObject, ownField, type HostObject } from "../../../shared/untrusted-value";
import { escapeControlChars } from "../../../shared/terminal-text";
import {
  editOperationInputs,
  getEditOperations,
  getEditPreviewOperations,
  getPathArg,
  numericArg,
  stringArg,
} from "../../data/args";
import { getEditDiff, getTextContent, oversizedReadNotice } from "../../data/results";
import { codePreviewSettings } from "../../../config/state";
import { renderHighlightedText, shouldSkipHighlight } from "../../../syntax/render";
import {
  limitReachedLine,
  splitListingNotice,
  splitShellNotice,
  withAgentNotes,
} from "./output-notice";
import { renderGrepOutputLines } from "../../grep-render";
import { createPathListRenderer } from "../../path-list-render";
import { lastDraw } from "../../../preview/last-draw";
import { expandedSection } from "../../../preview/expanded-section";
import { expandedFields, type ExpandedField } from "../../../preview/expanded-body";
import {
  headingCounter,
  headingIsOwnCall,
  headingShowedSubject,
  headingWrapped,
} from "../../../preview/heading-coverage";
import { wrapCommandLine } from "../../../preview/heading-wrap";
import { resultDiffPreview } from "./result-diff";
import { argumentsStreaming, pathPreviewLanguage, renderContentPreview } from "./preview-text";
import { readResultBody } from "./read-result";
import { cachedDeferredPreview } from "./cache";
import {
  captureCodePreviewSessionCapability,
  type CodePreviewSessionCapability,
} from "../../../application/capability";
import type { PreviewContext, PreviewRenderers, RendererState } from "./types";
import { writeDiffPlan } from "./write-result";
import { editDiffShowsOperations, writeDiffShowsContent } from "./edit-diff-coverage";
import { withoutReportedShellStatus } from "../../builtin-failure-shell";
import { PATH_LIST_EMPTY_OUTPUT } from "../../builtin-result-detail";

export function builtinExpandedContent(tool: BuiltinCompactTool, cwd: string): PreviewRenderers {
  // A retained row can first expand after its session was replaced.
  const grepOwner = tool === "grep" ? captureCodePreviewSessionCapability() : undefined;
  return {
    renderCall(args, theme, context) {
      const input = hostObject(args);
      const path = getPathArg(input);
      const container = new Container();
      // Expansion shows every requested replacement, even one that would change nothing.
      const operations = tool === "edit" ? getEditOperations(input) : [];
      const completeEdits =
        tool === "edit" && operations.length === editOperationInputs(input).length;
      const options = builtinOptionFields(tool, input, completeEdits);
      if (options.length) container.addChild(optionFields(theme, options, context.state));
      const command = ownField(input, "command");
      if (tool === "bash" && Predicate.isString(command))
        container.addChild(commandBody(command, theme, context.state, context.invalidate));
      const highlight = !argumentsStreaming(context);
      const requested = new Container();
      const add = (text: string, label?: string) => {
        const body =
          label && text === ""
            ? new Text(theme.fg("muted", "empty"), 0, 0)
            : source(text, path, theme, context.invalidate, { highlight });
        requested.addChild(expandedSection(theme, label, body));
      };
      const content = ownField(input, "content");
      if (tool === "write" && Predicate.isString(content)) add(content);
      for (const { oldText, newText } of operations) {
        add(oldText, "Old text");
        add(newText, "New text");
      }
      if (requested.children.length)
        container.addChild(unlessCallShownByResult(context.state, requested));
      return container;
    },
    renderResult(result, _options, theme, context) {
      context.state[CALL_SHOWN_BY_RESULT] = false;
      if (context.isError) {
        const text = getTextContent(result.content);
        // Rejections and shell exits are already issues. Keep unshown arguments and output.
        const received = receivedArguments(text);
        if (received !== undefined && hasArguments(hostObject(context.args)))
          return new Container();
        const label =
          received !== undefined ? "Received arguments" : tool === "bash" ? "Output" : "Error";
        const shown =
          received ??
          (tool === "bash"
            ? Str.trimEnd(Arr.join(withoutReportedShellStatus(Str.split(text, "\n")), "\n"))
            : text);
        return shown
          ? expandedSection(
              theme,
              label,
              new Text(theme.fg("error", escapeControlChars(shown)), 0, 0),
            )
          : new Container();
      }
      const { output, notice } = splitAgentNotice(tool, result);
      const body = builtinResultBody(tool, cwd, result, output, theme, context, grepOwner);
      const raw = unconfirmedResultText(tool, output);
      // Once the body has a second kind of content, each kind is labeled.
      const label =
        (notice !== undefined || raw !== undefined) && (tool !== "read" || output !== "")
          ? RESULT_LABELS[tool]
          : undefined;
      const container = new Container();
      container.addChild(
        resultSection(
          theme,
          tool,
          label,
          withPreviewLimit(tool, body, result, theme, context),
          context.state,
        ),
      );
      if (raw !== undefined)
        container.addChild(
          expandedSection(theme, "Raw result", new Text(escapeControlChars(raw), 0, 0)),
        );
      return withAgentNotes(container, theme, notice);
    },
  };
}

/**
 * A listing body, then the `Limit reached` line its collapsed preview row states, where the
 * heading is the tool's own preview call. A compact heading states the limit as its counter.
 */
function withPreviewLimit(
  tool: BuiltinCompactTool,
  body: Component,
  result: AgentToolResult<unknown>,
  theme: Theme,
  context: PreviewContext,
): Component {
  if (tool !== "grep" && tool !== "find" && tool !== "ls") return body;
  const stated = limitReachedLine(tool, hostObject(result.details), hostObject(context.args));
  if (stated === undefined) return body;
  const line = new Text(theme.fg("muted", stated), 0, 0);
  const { state } = context;
  return {
    render: (width) => [
      ...body.render(width),
      ...(headingIsOwnCall(state) ? line.render(width) : []),
    ],
    handleMouse: (event) => body.handleMouse?.(event),
    invalidate: () => {
      body.invalidate();
      line.invalidate();
    },
  };
}

function splitAgentNotice(tool: BuiltinCompactTool, result: AgentToolResult<unknown>) {
  const output = getTextContent(result.content);
  // An oversized first line's notice is its issue's detail, so it isn't repeated as notes.
  if (tool === "read") {
    const notice = oversizedReadNotice(hostObject(result.details), output);
    return { output: notice === undefined ? output : "", notice: undefined };
  }
  if (tool === "edit" || tool === "write") return { output, notice: undefined };
  const split = (tool === "bash" ? splitShellNotice : splitListingNotice)(Str.split(output, "\n"));
  return { output: Arr.join(split.lines, "\n"), notice: split.notice };
}

function builtinResultBody(
  tool: BuiltinCompactTool,
  cwd: string,
  result: AgentToolResult<unknown>,
  output: string,
  theme: Theme,
  context: PreviewContext,
  grepOwner: CodePreviewSessionCapability | undefined,
): Component {
  const { invalidate } = context;
  const input = hostObject(context.args);
  const path = getPathArg(input);
  if (tool === "read") {
    const body = readResultBody(result, input);
    if (body.kind === "image") return new Text(escapeControlChars(body.text), 0, 0);
    if (body.kind === "oversized") return new Container();
    const { content, firstLine } = body;
    // A full file can be large, so it draws after deferred work, as the preview style's does.
    return deferredBody(
      context,
      captureCodePreviewSessionCapability(),
      "readExpandedContent",
      [content, path, firstLine],
      theme,
      (active) => source(content, path, theme, invalidate, { firstLine, highlight: active }),
    );
  }
  if (tool === "edit") {
    const diff = getEditDiff(hostObject(result.details));
    context.state[CALL_SHOWN_BY_RESULT] =
      diff !== undefined && editDiffShowsOperations(diff, getEditPreviewOperations(input));
    return diff ? resultDiffPreview(context, path, theme, diff, "content") : new Container();
  }
  if (tool === "write") {
    const plan = writeDiffPlan(context, hostObject(result.details));
    if (plan.kind === "skipped" && plan.measured)
      return new Text(theme.fg("muted", escapeControlChars(plan.reason)), 0, 0);
    if (plan.kind !== "diff") return new Container();
    context.state[CALL_SHOWN_BY_RESULT] = writeDiffShowsContent(plan.previous, plan.content);
    return resultDiffPreview(context, path, theme, plan, "content");
  }
  if (tool === "grep") {
    const highlight = !shouldSkipHighlight(output);
    return deferredBody(
      context,
      grepOwner,
      "grepExpandedContent",
      [output, input],
      theme,
      (active) => {
        const lines = renderGrepOutputLines(output, theme, input, invalidate, active && highlight);
        return new Text(Arr.join(lines, "\n"), 0, 0);
      },
    );
  }
  if (tool === "find" || tool === "ls") {
    // An empty listing's note is not a path, so it gets no path marker.
    if (Str.trim(output) === PATH_LIST_EMPTY_OUTPUT[tool])
      return new Text(theme.fg("muted", PATH_LIST_EMPTY_OUTPUT[tool]), 0, 0);
    const pathList = createPathListRenderer(
      Str.split(output, "\n"),
      cwd,
      theme,
      codePreviewSettings.pathIcons,
    );
    return new Text(Arr.join(pathList.renderChunk(pathList.lines), "\n"), 0, 0);
  }
  // A command's final newline would otherwise draw an empty row at the end of its output.
  return new Text(escapeControlChars(Str.trimEnd(output)), 0, 0);
}

function deferredBody(
  context: PreviewContext,
  owner: CodePreviewSessionCapability | undefined,
  slot: string,
  dependencies: readonly unknown[],
  theme: Theme,
  render: (active: boolean) => Component,
): Component {
  const characters = Arr.reduce(dependencies, 0, (total, value) =>
    Predicate.isString(value) ? total + value.length : total,
  );
  return cachedDeferredPreview(
    context.state,
    slot,
    [...dependencies, theme],
    characters,
    "Rendering…",
    theme,
    render,
    context.invalidate,
    owner,
  );
}

// Pi's confirmations restate the success the heading shows; any other result text stays visible.
const EDIT_SUCCESS = /^Successfully replaced (?:\d+ block\(s\)|text) in [^\n]+\.$/u;
const WRITE_SUCCESS = /^Successfully wrote (?:\d+ bytes )?to [^\n]+$/u;

// Set by the result slot when its diff shows every line of the call's content.
const CALL_SHOWN_BY_RESULT = "codePreviewCallShownByResult";

/** Call content, unless the result's diff already shows every line of it. */
function unlessCallShownByResult(state: RendererState, content: Component): Component {
  return {
    render: (width) => (state[CALL_SHOWN_BY_RESULT] === true ? [] : content.render(width)),
    invalidate: () => content.invalidate(),
  };
}

const hasArguments = (input: HostObject | undefined): boolean =>
  input !== undefined && Rec.keys(input).length > 0;

/** An argument's name as a field label: `file_path` and `ignoreCase` read `File path`, `Ignore case`. */
function fieldLabel(key: string): string {
  const words = Fn.pipe(
    key,
    Str.replace(/(?<=\p{Ll})(?=\p{Lu})/gu, " "),
    Str.replace(/[_\s]+/gu, " "),
    Str.trim,
    Str.toLowerCase,
  );
  return `${Str.toUpperCase(Fn.pipe(words, Str.slice(0, 1)))}${Fn.pipe(words, Str.slice(1))}`;
}

interface OptionField extends ExpandedField {
  /** The call's target, which a heading that shows its whole subject already states. */
  readonly target: boolean;
  /** An option the tool's own preview heading states exactly, such as grep's glob and limit. */
  readonly previewHeading: boolean;
  /** The heading counter that states this option, such as `limit reached: 2` for a limit. */
  readonly counter?: string | undefined;
}

/**
 * Labeled argument fields, without the target once the heading has shown the whole subject, and
 * without options the tool's own preview heading or the compact heading's counter states.
 */
function optionFields(
  theme: Theme,
  fields: readonly OptionField[],
  state: RendererState,
): Component {
  const cache = lastDraw((targets: boolean, own: boolean, counter: string | undefined) =>
    expandedFields(
      theme,
      Arr.filter(
        fields,
        (field) =>
          (targets || !field.target) &&
          !(own && field.previewHeading) &&
          (field.counter === undefined || field.counter !== counter),
      ),
    ),
  );
  return {
    render(width) {
      const own = headingIsOwnCall(state);
      return cache
        .render(!headingShowedSubject(state), own, own ? undefined : headingCounter(state))
        .render(width);
    },
    invalidate: cache.invalidate,
  };
}

/** Arguments the heading and bodies don't show, as labeled fields. */
function builtinOptionFields(
  tool: BuiltinCompactTool,
  args: HostObject | undefined,
  completeEdits: boolean,
): OptionField[] {
  const shown = new Set<string>();
  if (tool === "bash") shown.add("command");
  if (tool === "write") shown.add("content");
  if (tool === "read") shown.add("offset").add("limit");
  if (tool === "edit" && completeEdits) shown.add("edits").add("oldText").add("newText");
  const listing = tool === "grep" || tool === "find" || tool === "ls";
  return Arr.flatMap(Rec.toEntries(args ?? {}), ([key, value]): OptionField[] => {
    if (shown.has(key) || value === undefined || value === false || value === null) return [];
    const target =
      key === "path" ||
      key === "file_path" ||
      (key === "pattern" && (tool === "grep" || tool === "find"));
    const limit = listing && key === "limit";
    const glob = tool === "grep" && key === "glob" && stringArg(args, "glob") !== "";
    const text =
      value === true
        ? "yes"
        : Predicate.isString(value) || Predicate.isNumber(value)
          ? String(value)
          : (JSON.stringify(value) ?? "");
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
}

/**
 * A shell call's command beneath a heading that doesn't show it exactly, labeled `Command` so it
 * reads apart from the `Output` after it. The tool's own preview heading draws the exact command,
 * every line of it; a compact heading shows it only when it is one line it showed whole.
 */
function commandBody(
  command: string,
  theme: Theme,
  state: RendererState,
  invalidate?: () => void,
): Component {
  // The heading's subject is this command exactly unless display normalization changed it.
  const headingSubject = shellCommandSubject(command) === command;
  let section: Component | undefined;
  return {
    render(width) {
      const shown = !headingShowedSubject(state) || !(headingIsOwnCall(state) || headingSubject);
      state[COMMAND_SHOWN] = shown;
      if (!shown) return [];
      section ??= expandedSection(
        theme,
        "Command",
        commandLines(renderHighlightedText(command, "bash", theme, invalidate)),
      );
      return section.render(width);
    },
    invalidate: () => {
      section = undefined;
    },
  };
}

/**
 * A command's lines, each wrapped as the preview heading wraps it, so a wrapped line's continuation
 * hangs two columns and reads apart from the command's next line.
 */
function commandLines(lines: readonly string[]): Component {
  return cachedComponent((width) => Arr.flatMap(lines, (line) => wrapCommandLine(line, width)));
}

// Set by a shell call's body when it draws the command, so the result beneath is labeled `Output`.
const COMMAND_SHOWN = "codePreviewCommandShown";

/**
 * A result body, labeled `Output` beneath a shell command its call body drew in the same pass, or
 * beneath a heading whose wrapped command rows hang at the body's column.
 */
function resultSection(
  theme: Theme,
  tool: BuiltinCompactTool,
  label: string | undefined,
  body: Component,
  state: RendererState,
): Component {
  if (tool !== "bash" || label !== undefined) return expandedSection(theme, label, body);
  const plain = expandedSection(theme, undefined, body);
  const labeled = expandedSection(theme, RESULT_LABELS.bash, body);
  return {
    render: (width) =>
      (state[COMMAND_SHOWN] === true || headingWrapped(state) ? labeled : plain).render(width),
    invalidate: () => {
      plain.invalidate();
      labeled.invalidate();
    },
  };
}

function source(
  content: string,
  path: string,
  theme: Theme,
  invalidate?: () => void,
  {
    firstLine,
    highlight = true,
  }: { readonly firstLine?: number | undefined; readonly highlight?: boolean } = {},
): Component {
  return renderContentPreview({
    content,
    limit: 0,
    lang: highlight ? pathPreviewLanguage(path, content) : undefined,
    theme,
    invalidate,
    firstLine,
    emptyLabel: "",
    skipHighlightLabel: "Syntax highlighting skipped for large content",
  });
}

const RESULT_LABELS = {
  bash: "Output",
  read: "Content",
  write: "Diff",
  edit: "Diff",
  grep: "Matches",
  find: "Paths",
  ls: "Entries",
} as const satisfies Record<BuiltinCompactTool, string>;

/** Result text from an edit or write other than Pi's confirmation, which the heading restates. */
function unconfirmedResultText(tool: BuiltinCompactTool, output: string): string | undefined {
  if (!output) return undefined;
  if (tool === "edit") return EDIT_SUCCESS.test(output) ? undefined : output;
  if (tool === "write") return WRITE_SUCCESS.test(output) ? undefined : output;
  return undefined;
}
