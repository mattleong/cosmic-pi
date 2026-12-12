import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import {
  exitStatusMeaning,
  expandedBody,
  expandedDetails,
  expandedFields,
  expandedSection,
} from "pi-code-previews";
import { countLabel, formatDuration } from "pi-cosmic-core/display";
import { sanitizeTerminalLine } from "pi-cosmic-core/security";
import {
  clipToWidth,
  INLINE_SEPARATOR,
  joinInline,
  managerActivityColor,
  managerNoticeColor,
  managerNoticeGlyph,
  SUITE_STATUS_GLYPHS,
  withoutStatusGlyphWords,
  wrapFacts,
  type StatusGlyphMeaning,
} from "pi-cosmic-ui/manager";
import { cachedComponent, renderExpansionAffordance } from "pi-cosmic-ui/tool";
import { countTaskStates, failingExitCode, type BackgroundTaskSnapshot } from "../task/model.ts";
import {
  listedTaskIssues,
  quotedWaitText,
  taskOutcome,
  type TaskOutcome,
} from "../ui/compact-summary.ts";
import { styledTaskOutputLine } from "../ui/output-lines.ts";
import { failureFactLines, resultFactLines } from "../ui/result-facts.ts";
import { subjectAwareComponent } from "../ui/subject-aware.ts";
import { emptyTaskListLabel, taskDisplayName, taskStatePresentation } from "../ui/task-state.ts";
import {
  backgroundLogLines,
  type BackgroundTaskFailureDetails,
  type BackgroundTaskToolDetails,
} from "./command.ts";
import type { BackgroundTaskToolInput } from "./schema.ts";
import {
  commandLines,
  requestStatesStartDirectory,
  requestTaskId,
  type LabeledRow,
} from "./request-view.ts";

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

interface TaskLineOptions {
  /** The row's heading already names the task, so the line doesn't repeat it. */
  readonly inHeading: boolean;
  /** Collapsed, a failure's exit status is left to the issue that already states it. */
  readonly expanded: boolean;
  /** A start result, which reports the admission rather than a state that later goes stale. */
  readonly started?: boolean;
  /** A listed row whose issues follow beneath it. */
  readonly issuesBeneath?: boolean;
  /**
   * A collapsed status row states the exit status itself, since a status call's issues, which only
   * look at the task, show only expanded.
   */
  readonly exit?: boolean;
}

const startedState = (task: BackgroundTaskSnapshot): boolean =>
  task.state === "starting" || task.state === "running";

interface ListedGlyph {
  readonly glyph: string;
  readonly color: Parameters<PreviewTheme["fg"]>[0];
  /** What the glyph says in words; the neutral `•` says nothing, so words beside it stay. */
  readonly meaning: StatusGlyphMeaning | undefined;
}

// A listed row's status glyph, as other suite lists mark them; a running task in a saved
// result is neutral, since a spinner would freeze.
const LISTED_GLYPHS = {
  success: { glyph: SUITE_STATUS_GLYPHS.succeeded, color: "success", meaning: "done" },
  error: { glyph: SUITE_STATUS_GLYPHS.failed, color: "error", meaning: "failed" },
  cancelled: { glyph: SUITE_STATUS_GLYPHS.stopped, color: "muted", meaning: "stopped" },
  uncertain: { glyph: SUITE_STATUS_GLYPHS.uncertain, color: "warning", meaning: "uncertain" },
  returned: { glyph: SUITE_STATUS_GLYPHS.neutral, color: "accent", meaning: undefined },
} as const satisfies Record<TaskOutcome, ListedGlyph>;

const STOPPING_GLYPH: ListedGlyph = {
  glyph: SUITE_STATUS_GLYPHS.stopping,
  color: "warning",
  meaning: "stopping",
};

const listedGlyph = (task: BackgroundTaskSnapshot): ListedGlyph =>
  task.state === "stopping" ? STOPPING_GLYPH : LISTED_GLYPHS[taskOutcome(task)];

/**
 * A listed row's state in words, less what its glyph already says (`stopped` beside `⊘`). A
 * finished or failed task leaves its state to the glyph and its exit status, whatever the glyph,
 * and a timeout to the issue beneath the row when there is one.
 */
const listedStateLabel = (
  task: BackgroundTaskSnapshot,
  label: string,
  glyph: ListedGlyph,
  issuesBeneath: boolean,
): string | undefined =>
  task.state === "exited" ||
  task.state === "failed" ||
  (task.state === "timed_out" && issuesBeneath)
    ? undefined
    : withoutStatusGlyphWords(label, glyph.meaning);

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

function taskPreviewRow(
  task: BackgroundTaskSnapshot,
  theme: PreviewTheme,
  { inHeading, expanded, started = false, issuesBeneath = false, exit = false }: TaskLineOptions,
): Row {
  const state =
    started && startedState(task)
      ? { color: managerActivityColor("done"), label: "started" }
      : taskStatePresentation(task.state);
  const status = expanded || exit ? exitStatus(task) : undefined;
  const listed = listedGlyph(task);
  const { glyph, color } = listed;
  const stateLabel = inHeading
    ? state.label
    : listedStateLabel(task, state.label, listed, issuesBeneath);
  const stateStyle = (text: string) => theme.fg(state.color, text);
  const facts: Styled[][] = [];
  if (!inHeading)
    facts.push([
      { text: `${glyph} `, style: (text) => theme.fg(color, text) },
      { text: taskDisplayName(task), style: (text) => theme.fg("toolOutput", text) },
    ]);
  if (stateLabel) facts.push([{ text: stateLabel, style: stateStyle }]);
  if (status) facts.push([{ text: status, style: stateStyle }]);
  // Expanded preview headings don't prove the command fit. A start already shows its request.
  if ((task.name && Str.trim(task.name)) || (inHeading && expanded && !started))
    facts.push([
      { text: sanitizeTerminalLine(task.command), style: (text) => theme.fg("dim", text) },
    ]);
  const separator: Styled = { text: INLINE_SEPARATOR, style: (text) => theme.fg("dim", text) };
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
 * Wraps facts with `wrapFacts`, which keeps each fact whole where it fits, then styles every part of
 * each line as the fact it came from. Wrapping only adds spaces and drops the separators where it
 * breaks, so each visible character still matches the next one of the facts.
 */
function wrapStyledFacts(parts: readonly Styled[], width: number): string[] {
  const plain = Arr.join(
    Arr.map(parts, (part) => part.text),
    "",
  );
  const styled = Arr.flatMap(parts, ({ text, style }) =>
    Arr.flatMap(Array.from(text), (char) => (Str.trim(char) === "" ? [] : [{ char, style }])),
  );
  let next = 0;
  const styleOf = (char: string) => {
    while (next < styled.length && styled[next]?.char !== char) next++;
    return styled[next++]?.style;
  };
  return Arr.map(wrapFacts(plain, width, "  "), (line) => {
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

/**
 * A stand-in for rows a collapsed preview hides, where they would be, naming what expansion reveals:
 * `▸ 18 more lines`.
 */
const hiddenRows = (label: string, theme: PreviewTheme): Row => ({
  text: renderExpansionAffordance(label, false, theme),
});

/** The first and last lines, with the count of those between where they're left out. */
function boundedLines(lines: ReadonlyArray<string>, theme: PreviewTheme): Row[] {
  const shown = LOG_HEAD_LINES + LOG_TAIL_LINES;
  const text = (line: string): Row => ({ text: styledTaskOutputLine(line, theme) });
  if (lines.length <= shown) return Arr.map(lines, text);
  return [
    ...Arr.map(lines.slice(0, LOG_HEAD_LINES), text),
    hiddenRows(countLabel(lines.length - shown, "more line"), theme),
    ...Arr.map(lines.slice(-LOG_TAIL_LINES), text),
  ];
}

/** A listed task's issues beneath its row, marked as the suite marks each severity. */
function taskIssueRows(task: BackgroundTaskSnapshot, theme: PreviewTheme): Row[] {
  return Arr.flatMap(listedTaskIssues(task), (entry) => [
    {
      text: `  ${theme.fg(managerNoticeColor(entry.severity), managerNoticeGlyph(entry.severity))} ${theme.fg("toolOutput", entry.message)}`,
      hang: 4,
    },
    ...(entry.detail === undefined
      ? []
      : Arr.map(Str.split(entry.detail, "\n"), (line) => ({
          text: `    ${theme.fg("muted", line)}`,
          hang: 4,
        }))),
  ]);
}

/**
 * Task rows. An expanded listing puts each task's issues beneath it; they state its exit status,
 * so the row leaves that out.
 */
function taskRows(
  tasks: ReadonlyArray<BackgroundTaskSnapshot>,
  empty: string,
  expanded: boolean,
  theme: PreviewTheme,
  listing = false,
): Row[] {
  if (tasks.length === 0) return [{ text: theme.fg("muted", empty) }];
  const shown = expanded ? tasks : tasks.slice(0, COLLAPSED_TASK_ROWS);
  const issues = expanded && listing;
  const rows: Row[] = Arr.flatMap(shown, (task) => [
    taskPreviewRow(task, theme, {
      inHeading: false,
      expanded: expanded && !issues,
      issuesBeneath: issues,
    }),
    ...(issues ? taskIssueRows(task, theme) : []),
  ]);
  const hidden = tasks.slice(shown.length);
  if (hidden.length > 0) {
    // A hidden failure is named, so a collapsed listing never hides one silently.
    const { failed } = countTaskStates(hidden);
    rows.push(
      hiddenRows(
        joinInline([
          countLabel(hidden.length, "more task"),
          ...(failed ? [`${failed} failed`] : []),
        ]),
        theme,
      ),
    );
  }
  return rows;
}

const COLLAPSED_TAIL_LINES = 4;

const outputLines = (text: string): string[] =>
  Str.split(Fn.pipe(text, Str.replace(/\n+$/u, "")), "\n");

/** The last few lines of a finished task's output, collapsed; expansion shows the full result. */
function tailRows(tail: string | undefined, theme: PreviewTheme): Row[] {
  const lines = tail ? outputLines(tail) : [];
  if (lines.length === 0) return [];
  const shown = lines.slice(-COLLAPSED_TAIL_LINES);
  const earlier = lines.length - shown.length;
  return [
    ...(earlier > 0 ? [hiddenRows(countLabel(earlier, "earlier line"), theme)] : []),
    ...Arr.map(shown, (line) => ({ text: styledTaskOutputLine(line, theme) })),
  ];
}

function foundRows(
  wait: Extract<BackgroundTaskToolDetails, { readonly action: "wait" }>["wait"],
  theme: PreviewTheme,
): Row[] {
  if (wait.outcome !== "matched") return [];
  const found =
    wait.matchedText === undefined
      ? "Found the awaited output"
      : `Found ${quotedWaitText(wait.matchedText)}`;
  return [
    { text: theme.fg("muted", found) },
    ...(wait.matchedLine
      ? [{ text: theme.fg("toolOutput", sanitizeTerminalLine(wait.matchedLine)) }]
      : []),
  ];
}

/** What a compact heading doesn't say: the command unless shown whole, and the runtime
 * unless already stated by a timeout issue. */
function taskFacts(
  task: BackgroundTaskSnapshot,
  subjectShown: boolean,
  timeoutStated: boolean,
): LabeledRow[] {
  const facts: LabeledRow[] = [];
  if (!subjectShown || taskDisplayName(task) !== task.command)
    facts.push({ label: "Command", lines: commandLines(task.command) });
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

/** The same facts feed both styles. A compact heading states the task and its state;
 * a preview heading needs the task line beneath it. */
function previewContent(
  input: BackgroundTaskPreviewInput,
  theme: Theme,
  subjectShown: boolean,
): Component | undefined {
  const { text, args, expanded, headingShowsState: compact } = input;
  const rows = (items: readonly Row[], label?: string) => {
    const body = rowsComponent(items, expanded);
    return expanded ? expandedSection(theme, label, body) : body;
  };
  const muted = (line: string) => ({ text: theme.fg("muted", line) });
  const output = (lines: readonly string[]) =>
    rows(
      expanded
        ? Arr.map(lines, (line) => ({ text: styledTaskOutputLine(line, theme) }))
        : boundedLines(lines, theme),
      "Output",
    );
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
    if (expanded && compact) {
      if (started) return undefined;
      const timeoutStated =
        details.action !== "status" && !(details.action === "stop" && details.alreadyFinished);
      const facts = taskFacts(task, subjectShown, timeoutStated);
      return facts.length ? expandedFields(theme, facts) : undefined;
    }
    const line = taskPreviewRow(task, theme, {
      inHeading: true,
      expanded: expanded && details.action !== "stop",
      started,
      exit: details.action === "status",
    });
    return rows(
      details.action === "stop" && details.alreadyFinished
        ? [line, muted("Already finished; nothing was stopped")]
        : [line],
    );
  };
  switch (details.action) {
    case "start":
    case "status":
    case "stop":
      return taskLine(details.snapshot);
    case "list":
    case "stop_all": {
      if (expanded && compact && details.tasks.length === 0) return undefined;
      const listing = details.action === "list";
      const empty = Str.capitalize(emptyTaskListLabel(listing ? args.state : "active"));
      return rows(taskRows(details.tasks, empty, expanded, theme, listing), "Tasks");
    }
    case "clear":
      return expanded && compact
        ? undefined
        : rows([muted(`Removed ${countLabel(details.removed, "completed task")}`)]);
    case "logs": {
      const lines = backgroundLogLines(text, details);
      return lines.length ? output(lines) : rows([muted("No new output")], "Output");
    }
    case "wait": {
      const { wait } = details;
      const found = foundRows(wait, theme);
      if (!expanded)
        return expandedBody(
          taskLine(wait.snapshot),
          rows(found),
          wait.outcome === "completed" ? rows(tailRows(wait.tail, theme)) : undefined,
        );
      // A compact heading says what was found; only the line around it is new.
      const match = compact
        ? wait.matchedLine
          ? rows(
              [{ text: theme.fg("toolOutput", sanitizeTerminalLine(wait.matchedLine)) }],
              "Matched line",
            )
          : undefined
        : found.length
          ? rows(found)
          : undefined;
      return expandedBody(
        taskLine(wait.snapshot),
        match,
        wait.tail ? output(outputLines(wait.tail)) : undefined,
      );
    }
  }
  return undefined;
}

/**
 * The technical facts of an expanded result, decoded from its details. Every action's Details
 * lead with the task ID: a result that doesn't name it keeps the requested one. A start's
 * directory is left out when the request's Directory row above already states it.
 */
function factLines(input: BackgroundTaskPreviewInput): ReadonlyArray<string> {
  if (!input.expanded) return [];
  const directoryStated = requestStatesStartDirectory(input.args);
  const facts = Option.match(input.failure, {
    onSome: ({ failure }) => failureFactLines(failure, directoryStated),
    onNone: () =>
      Option.match(input.details, {
        onSome: (details) =>
          Arr.filter(resultFactLines(details, directoryStated), (line) => line !== ""),
        onNone: () => [],
      }),
  });
  const id = requestTaskId(input.args);
  return id === undefined || Arr.some(facts, (line) => Fn.pipe(line, Str.includes(id)))
    ? facts
    : [id, ...facts];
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
      if (!expanded) return [clipToWidth(row.text, width)];
      if (row.parts) return wrapStyledFacts(row.parts, width);
      return row.hang === undefined
        ? wrapTextWithAnsi(row.text, width)
        : hangingRows(row.text, width, row.hang);
    }),
  );

export const renderBackgroundTaskPreview = (
  input: BackgroundTaskPreviewInput,
  theme: Theme,
): Component =>
  subjectAwareComponent(input.headingState, (subjectShown) =>
    expandedBody(
      previewContent(input, theme, subjectShown),
      expandedDetails(theme, factLines(input)),
    ),
  );
