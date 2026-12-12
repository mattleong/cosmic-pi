import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { exitStatusMeaning, expandedBody, expandedDetails, expandedFields, expandedSection } from "pi-code-previews";
import { countLabel, formatDuration } from "pi-cosmic-core/display";
import { sanitizeTerminalLine } from "pi-cosmic-core/security";
import * as Chrome from "pi-cosmic-ui/manager";
import { cachedComponent, renderExpansionAffordance } from "pi-cosmic-ui/tool";
import { countTaskStates, failingExitCode, type BackgroundTaskSnapshot } from "../task/model.ts";
import { listedTaskIssues, quotedWaitText, taskOutcome, type TaskOutcome } from "../ui/compact-summary.ts";
import { styledTaskOutputLine } from "../ui/output-lines.ts";
import { failureFactLines, resultFactLines } from "../ui/result-facts.ts";
import { subjectAwareComponent } from "../ui/subject-aware.ts";
import { emptyTaskListLabel, taskDisplayName, taskStatePresentation } from "../ui/task-state.ts";
import { backgroundLogLines, type BackgroundTaskFailureDetails, type BackgroundTaskToolDetails } from "./command.ts";
import type { BackgroundTaskToolInput } from "./schema.ts";
import { commandLines, requestFacts, type LabeledRow } from "./request-view.ts";

type PreviewTheme = Pick<Theme, "fg" | "bold">;

const LOG_HEAD_LINES = 8;
const LOG_TAIL_LINES = 4;
const COLLAPSED_TASK_ROWS = 8;

function exitStatus(task: BackgroundTaskSnapshot): string | undefined {
  if (task.state !== "failed" && task.state !== "exited") return undefined;
  const exitCode = failingExitCode(task);
  if (exitCode !== undefined) {
    const meaning = exitStatusMeaning(exitCode);
    return `exit ${exitCode}${meaning ? `: ${meaning}` : ""}`;
  }
  if (!task.signal) return undefined;
  const meaning = exitStatusMeaning(undefined, task.signal);
  return `signal ${sanitizeTerminalLine(task.signal)}${meaning ? `: ${meaning}` : ""}`;
}

interface ListedGlyph {
  readonly glyph: string;
  readonly color: Parameters<PreviewTheme["fg"]>[0];
  /** What the glyph says in words; the neutral `•` says nothing, so words beside it stay. */
  readonly meaning: Chrome.StatusGlyphMeaning | undefined;
}

// A listed row's status glyph, as other suite lists mark them; a running task in a saved
// result is neutral, since a spinner would freeze.
const LISTED_GLYPHS = {
  success: { glyph: Chrome.SUITE_STATUS_GLYPHS.succeeded, color: "success", meaning: "done" },
  error: { glyph: Chrome.SUITE_STATUS_GLYPHS.failed, color: "error", meaning: "failed" },
  cancelled: { glyph: Chrome.SUITE_STATUS_GLYPHS.stopped, color: "muted", meaning: "stopped" },
  uncertain: { glyph: Chrome.SUITE_STATUS_GLYPHS.uncertain, color: "warning", meaning: "uncertain" },
  returned: { glyph: Chrome.SUITE_STATUS_GLYPHS.neutral, color: "accent", meaning: undefined },
  stopping: { glyph: Chrome.SUITE_STATUS_GLYPHS.stopping, color: "warning", meaning: "stopping" },
} as const satisfies Record<TaskOutcome | "stopping", ListedGlyph>;

/** Keep style boundaries while wrapping a row of plain, separator-delimited facts. */
interface Styled {
  readonly text: string;
  readonly style: (text: string) => string;
}

interface Row {
  readonly text: string;
  readonly parts?: readonly Styled[];
  readonly hang?: number;
}

function taskPreviewRow(task: BackgroundTaskSnapshot, theme: PreviewTheme, action: BackgroundTaskToolDetails["action"], expanded: boolean): Row {
  const listed = action === "list" || action === "stop_all";
  const started = action === "start";
  const state =
    started && (task.state === "starting" || task.state === "running")
      ? { color: Chrome.managerActivityColor("done"), label: "started" }
      : taskStatePresentation(task.state);
  // A collapsed status reports exit itself. A listing leaves it to issues beneath the task.
  const showStatus = action === "status" || (expanded && action !== "stop" && action !== "list");
  const status = showStatus ? exitStatus(task) : undefined;
  const stateStyle = (text: string) => theme.fg(state.color, text);
  const facts: Styled[][] = [];
  let stateLabel: string | undefined = state.label;
  if (listed) {
    const { glyph, color, meaning } = LISTED_GLYPHS[task.state === "stopping" ? "stopping" : taskOutcome(task)];
    facts.push([
      { text: `${glyph} `, style: (text) => theme.fg(color, text) },
      { text: taskDisplayName(task), style: (text) => theme.fg("toolOutput", text) },
    ]);
    // Don't repeat what the glyph, exit status or timeout issue says.
    stateLabel =
      task.state === "exited" || task.state === "failed" || (task.state === "timed_out" && expanded && action === "list")
        ? undefined
        : Chrome.withoutStatusGlyphWords(state.label, meaning);
  }
  if (stateLabel) facts.push([{ text: stateLabel, style: stateStyle }]);
  if (status) facts.push([{ text: status, style: stateStyle }]);
  // Expanded preview headings don't prove the command fit. A start already shows its request.
  if ((task.name && Str.trim(task.name)) || (!listed && showStatus && expanded && !started))
    facts.push([{ text: sanitizeTerminalLine(task.command), style: (text) => theme.fg("dim", text) }]);
  const separator: Styled = { text: Chrome.INLINE_SEPARATOR, style: (text) => theme.fg("dim", text) };
  const parts = Arr.flatten(Arr.intersperse(facts, [separator]));
  return {
    text: Arr.join(
      Arr.map(parts, (part) => part.style(part.text)),
      "",
    ),
    parts,
  };
}

/**
 * Wraps facts with `wrapFacts`, which keeps each fact whole where it fits, then styles every part of each line as the fact it came from. Wrapping only adds
 * spaces and drops the separators where it breaks, so each visible character still matches the next one of the facts.
 */
function wrapStyledFacts(parts: readonly Styled[], width: number): string[] {
  const plain = Arr.join(
    Arr.map(parts, (part) => part.text),
    "",
  );
  const styled = Arr.flatMap(parts, ({ text, style }) => Arr.flatMap(Array.from(text), (char) => (Str.trim(char) === "" ? [] : [{ char, style }])));
  let next = 0;
  const styleOf = (char: string) => {
    while (next < styled.length && styled[next]?.char !== char) next++;
    return styled[next++]?.style;
  };
  return Arr.map(Chrome.wrapFacts(plain, width, "  "), (line) => {
    let out = "";
    let run = "";
    let runStyle: ((text: string) => string) | undefined;
    for (const char of Array.from(line)) {
      // A space keeps the style around it; only leading indentation stays unstyled.
      const style = Str.trim(char) === "" ? runStyle : styleOf(char);
      if (style !== runStyle) {
        out += runStyle ? runStyle(run) : run;
        run = "";
        runStyle = style;
      }
      run += char;
    }
    return out + (runStyle ? runStyle(run) : run);
  });
}

/** A stand-in for rows a collapsed preview hides, where they would be, naming what expansion reveals: `▸ 18 more lines`. */
const hiddenRows = (label: string, theme: PreviewTheme): Row => ({ text: renderExpansionAffordance(label, false, theme) });

/** The first and last lines, with the count of those between where they're left out. */
function outputRows(lines: readonly string[], theme: PreviewTheme, expanded: boolean, head = LOG_HEAD_LINES): Row[] {
  const shown = head + LOG_TAIL_LINES;
  const text = (line: string): Row => ({ text: styledTaskOutputLine(line, theme) });
  if (expanded || lines.length <= shown) return Arr.map(lines, text);
  return [
    ...Arr.map(lines.slice(0, head), text),
    hiddenRows(countLabel(lines.length - shown, head ? "more line" : "earlier line"), theme),
    ...Arr.map(lines.slice(-LOG_TAIL_LINES), text),
  ];
}

/** A listed task's issues beneath its row, marked as the suite marks each severity. */
function taskIssueRows(task: BackgroundTaskSnapshot, theme: PreviewTheme): Row[] {
  return Arr.flatMap(listedTaskIssues(task), (entry) => [
    {
      text: `  ${theme.fg(Chrome.managerNoticeColor(entry.severity), Chrome.managerNoticeGlyph(entry.severity))} ${theme.fg("toolOutput", entry.message)}`,
      hang: 4,
    },
    ...(entry.detail === undefined ? [] : Arr.map(Str.split(entry.detail, "\n"), (line) => ({ text: `    ${theme.fg("muted", line)}`, hang: 4 }))),
  ]);
}

/** Task rows. An expanded listing puts each task's issues beneath it; they state its exit status, so the row leaves that out. */
function taskRows(tasks: ReadonlyArray<BackgroundTaskSnapshot>, empty: string, expanded: boolean, theme: PreviewTheme, action: "list" | "stop_all"): Row[] {
  if (tasks.length === 0) return [{ text: theme.fg("muted", empty) }];
  const shown = expanded ? tasks : tasks.slice(0, COLLAPSED_TASK_ROWS);
  const issues = expanded && action === "list";
  const rows: Row[] = Arr.flatMap(shown, (task) => [taskPreviewRow(task, theme, action, expanded), ...(issues ? taskIssueRows(task, theme) : [])]);
  const hidden = tasks.slice(shown.length);
  if (hidden.length > 0) {
    // A hidden failure is named, so a collapsed listing never hides one silently.
    const { failed } = countTaskStates(hidden);
    rows.push(hiddenRows(Chrome.joinInline([countLabel(hidden.length, "more task"), ...(failed ? [`${failed} failed`] : [])]), theme));
  }
  return rows;
}

const outputLines = (text: string): string[] => Str.split(Fn.pipe(text, Str.replace(/\n+$/u, "")), "\n");

/** What a compact heading doesn't say: the command unless shown whole, and the runtime unless already stated by a timeout issue. */
function taskFacts(task: BackgroundTaskSnapshot, subjectShown: boolean, timeoutStated: boolean): LabeledRow[] {
  const facts: LabeledRow[] = [];
  if (!subjectShown || taskDisplayName(task) !== task.command) facts.push({ label: "Command", lines: commandLines(task.command) });
  if (task.endedAt !== undefined && (task.state !== "timed_out" || !timeoutStated))
    facts.push({ label: "Ran", lines: [formatDuration(task.endedAt - task.startedAt)] });
  return facts;
}

export interface BackgroundTaskPreviewInput {
  readonly details: Option.Option<BackgroundTaskToolDetails>;
  readonly failure: Option.Option<BackgroundTaskFailureDetails>;
  readonly text: string;
  readonly args: Partial<BackgroundTaskToolInput>;
  readonly expanded: boolean;
  readonly isError: boolean;
  /** A compact heading, which already states the task and its state. */
  readonly headingShowsState?: boolean;
  /** The renderer state the shell's heading reports to: whether it drew its subject whole. */
  readonly headingState?: WeakKey;
}

/** The same facts feed both styles. A compact heading states the task and its state; a preview heading needs the task line beneath it. */
function previewContent(input: BackgroundTaskPreviewInput, theme: Theme, subjectShown: boolean): Component | undefined {
  const { text, args, expanded } = input;
  // Only expanded sections can defer facts to the compact heading. Collapsed rows stand alone.
  const compact = expanded && input.headingShowsState === true;
  const rows = (items: readonly Row[], label?: string) => {
    const body = rowsComponent(items, expanded);
    return expanded ? expandedSection(theme, label, body) : body;
  };
  const muted = (line: string) => ({ text: theme.fg("muted", line) });
  const output = (lines: readonly string[]) => rows(outputRows(lines, theme, expanded), "Output");
  // The shell shows a failure's issue; its facts are details.
  if (Option.isSome(input.failure)) return undefined;
  if (Option.isNone(input.details)) {
    if (!expanded) return input.isError ? undefined : output(outputLines(text));
    const raw = Fn.pipe(text, Str.replace(/\n+$/u, ""));
    if (!raw) return undefined;
    // The raw heading clips, but the body keeps every line.
    return expandedSection(
      theme,
      undefined,
      expandedBody(
        rowsComponent([muted("Raw result")], false),
        rowsComponent(
          Arr.map(Str.split(raw, "\n"), (line) => ({ text: theme.fg("toolOutput", line) })),
          true,
        ),
      ),
    );
  }
  const details = input.details.value;
  const taskLine = (task: BackgroundTaskSnapshot) => {
    const started = details.action === "start";
    if (compact) {
      if (started) return undefined;
      const timeoutStated = details.action !== "status" && !(details.action === "stop" && details.alreadyFinished);
      const facts = taskFacts(task, subjectShown, timeoutStated);
      return facts.length ? expandedFields(theme, facts) : undefined;
    }
    const line = taskPreviewRow(task, theme, details.action, expanded);
    return rows(details.action === "stop" && details.alreadyFinished ? [line, muted("Already finished; nothing was stopped")] : [line]);
  };
  switch (details.action) {
    case "start":
    case "status":
    case "stop":
      return taskLine(details.snapshot);
    case "list":
    case "stop_all": {
      if (compact && details.tasks.length === 0) return undefined;
      const listing = details.action === "list";
      const empty = Str.capitalize(emptyTaskListLabel(listing ? args.state : "active"));
      return rows(taskRows(details.tasks, empty, expanded, theme, details.action), "Tasks");
    }
    case "clear":
      return compact ? undefined : rows([muted(`Removed ${countLabel(details.removed, "completed task")}`)]);
    case "logs": {
      const lines = backgroundLogLines(text, details);
      return lines.length ? output(lines) : rows([muted("No new output")], "Output");
    }
    case "wait": {
      const { wait } = details;
      // Compact headings already say what was found; show just its surrounding line.
      const match: Row[] = [];
      if (!compact && wait.outcome === "matched")
        match.push(muted(wait.matchedText === undefined ? "Found the awaited output" : `Found ${quotedWaitText(wait.matchedText)}`));
      if ((compact || wait.outcome === "matched") && wait.matchedLine) match.push({ text: theme.fg("toolOutput", sanitizeTerminalLine(wait.matchedLine)) });
      const tail = wait.tail && (expanded || wait.outcome === "completed") ? outputLines(wait.tail) : [];
      return expandedBody(
        taskLine(wait.snapshot),
        match.length ? rows(match, compact ? "Matched line" : undefined) : undefined,
        tail.length ? rows(outputRows(tail, theme, expanded, 0), "Output") : undefined,
      );
    }
  }
  return undefined;
}

/**
 * The technical facts of an expanded result, decoded from its details. Every action's Details lead with the task ID: a result that doesn't name it keeps the
 * requested one. A start's directory is left out when the request's Directory row above already states it.
 */
function factLines(input: BackgroundTaskPreviewInput): ReadonlyArray<string> {
  if (!input.expanded) return [];
  const { id, directoryStated } = requestFacts(input.args);
  const facts = Option.isSome(input.failure)
    ? failureFactLines(input.failure.value.failure, directoryStated)
    : Option.isSome(input.details)
      ? Arr.filter(resultFactLines(input.details.value, directoryStated), Str.isNonEmpty)
      : [];
  return id === undefined || Arr.some(facts, (line) => Fn.pipe(line, Str.includes(id))) ? facts : [id, ...facts];
}

/** Wraps within `width`, indenting continuation rows `hang` columns. */
function hangingRows(text: string, width: number, hang: number): string[] {
  if (visibleWidth(text) <= width) return [text];
  const indent = Math.min(hang, Math.max(0, width - 1));
  return Arr.map(wrapTextWithAnsi(text, Math.max(1, width - indent)), (part, index) =>
    index === 0 ? part : `${Fn.pipe(" ", Str.repeat(indent))}${Str.trimStart(part)}`,
  );
}

const rowsComponent = (rows: ReadonlyArray<Row>, expanded: boolean): Component =>
  cachedComponent((width) =>
    Arr.flatMap(rows, (row) => {
      if (!expanded) return [Chrome.clipToWidth(row.text, width)];
      if (row.parts) return wrapStyledFacts(row.parts, width);
      return row.hang === undefined ? wrapTextWithAnsi(row.text, width) : hangingRows(row.text, width, row.hang);
    }),
  );

export const renderBackgroundTaskPreview = (input: BackgroundTaskPreviewInput, theme: Theme): Component =>
  subjectAwareComponent(input.headingState, (subjectShown) =>
    expandedBody(previewContent(input, theme, subjectShown), expandedDetails(theme, factLines(input))),
  );
