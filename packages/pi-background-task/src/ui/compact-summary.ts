import { exitIssueMessage, exitStatusMeaning } from "pi-tool-presentation";
import type { CompactIssue, CompactOutcome, CompactPhase, CompactSummary, CompactSummaryProvider } from "pi-tool-presentation";
import { clipText, countLabel, formatBytes, formatDuration } from "pi-cosmic-core/display";
import { firstLineMessage, quoteText } from "pi-cosmic-core/message-text";
import { sanitizeTerminalLine, stripTerminalControls } from "pi-cosmic-core/security";
import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Str from "effect/String";
import { joinInline } from "pi-cosmic-ui/manager";
import { BACKGROUND_TASK_FIELD_BOUNDS } from "../task/bounds.ts";
import { countTaskStates, failingExitCode, skippedAmountText, type BackgroundOutputSkip, type BackgroundTaskSnapshot } from "../task/model.ts";
import { BACKGROUND_TASK_STATES, BackgroundTaskDetailsSchema } from "../task/schema.ts";
import type { BackgroundTaskToolDetails } from "../tools/command.ts";
import type { BackgroundTaskToolInput } from "../tools/schema.ts";
import { decodeBackgroundTaskFailure, failureIssue } from "./result-facts.ts";
import { emptyTaskListLabel, taskDisplayName, taskStateLabel } from "./task-state.ts";

export const decodeBackgroundTaskDetails = Schema.decodeUnknownOption(BackgroundTaskDetailsSchema);

const MAX_TASK_LABEL_CHARS = 40;
const MAX_QUOTED_CHARS = 40;
const MAX_CAUSE_CHARS = 60;

const SEVERITY_ORDER: ReadonlyArray<CompactIssue["severity"]> = ["error", "warning", "attention", "info"];

export const backgroundTaskActionLabel = (action: string): string => (action === "stop_all" ? "stop all" : sanitizeTerminalLine(action));

export const quotedWaitText = (text: string): string => `"${clipText(sanitizeTerminalLine(text), MAX_QUOTED_CHARS)}"`;

const textValue = (value: string | undefined) => (Predicate.isString(value) ? value : "");

/** The non-empty texts an output wait was asked to find, from one text or a list. */
const waitTexts = (args: Partial<BackgroundTaskToolInput>): ReadonlyArray<string> => {
  if (args.until !== "output") return [];
  const { contains } = args;
  const texts = Predicate.isString(contains) ? [contains] : Arr.isArray(contains) ? contains : [];
  return Arr.filter(texts, (text) => Predicate.isString(text) && Str.isNonEmpty(text));
};

/** The awaited texts, quoted: one, two joined by "or", or the first and how many others. */
const awaitedText = (texts: ReadonlyArray<string>): string => {
  const [first, second] = texts;
  if (first === undefined) return "";
  if (second === undefined) return quotedWaitText(first);
  return texts.length === 2 ? `${quotedWaitText(first)} or ${quotedWaitText(second)}` : `${quotedWaitText(first)} or ${countLabel(texts.length - 1, "other")}`;
};

export function backgroundTaskCallSubject(args: Partial<BackgroundTaskToolInput>): string {
  if (args.action === "start")
    // Commands may be 64 KiB; clip before sanitizing because this runs on every render.
    return sanitizeTerminalLine(clipText(Str.trim(textValue(args.name)) || textValue(args.command), BACKGROUND_TASK_FIELD_BOUNDS.maxCommandDisplayChars));
  if (args.action === "wait") {
    if (args.until === "exit") return "for exit";
    const awaited = awaitedText(waitTexts(args));
    return awaited ? `for ${awaited}` : "";
  }
  return args.action === "list" && (args.state === "active" || args.state === "completed") ? args.state : "";
}

export function backgroundTaskResultSubject(details: BackgroundTaskToolDetails, args: Partial<BackgroundTaskToolInput>): string {
  if ("snapshot" in details) return taskDisplayName(details.snapshot);
  if (details.action === "wait") return taskDisplayName(details.wait.snapshot);
  if (details.action === "logs") return taskDisplayName(details.task);
  return details.action === "list" ? backgroundTaskCallSubject(args) : "";
}

const issue = (severity: CompactIssue["severity"], code: string, message: string, detail?: string): CompactIssue => ({
  severity,
  code,
  message,
  ...(detail && { detail }),
});

// Only output a read asked for and missed warns; routine eviction of old output does not.
const outputSkippedIssue = (id: string, skipped: BackgroundOutputSkip, reader: "read" | "wait", detail: string) =>
  issue(
    "warning",
    `${id}:log-loss`,
    `${Str.capitalize(skippedAmountText(skipped))} of output was discarded before this ${reader}`,
    `Discarded output can't be recovered. ${detail}`,
  );
const cleanupUnconfirmedIssue = (id: string) =>
  issue("warning", `${id}:cleanup-unconfirmed`, "Some task processes may still be running", "Cleanup of the task's process tree isn't confirmed yet.");
type TaskSummary = CompactSummary & { readonly outcome: CompactOutcome; readonly issues: readonly CompactIssue[] };

function stateDetail(value: BackgroundTaskSnapshot): string {
  const label = taskStateLabel(value.state);
  const endedByUs = value.state === "timed_out" || value.state === "stopped";
  const exitCode = failingExitCode(value);
  return exitCode !== undefined && !endedByUs ? `${label}, exit ${exitCode}` : label;
}

const failureCause = (value: BackgroundTaskSnapshot): string | undefined => {
  const cause = value.failureCause === undefined ? "" : sanitizeTerminalLine(value.failureCause);
  return cause ? clipText(cause, MAX_CAUSE_CHARS) : undefined;
};

/** The outcomes one task can have. */
export type TaskOutcome = Extract<CompactOutcome, "success" | "error" | "cancelled" | "uncertain" | "returned">;

/**
 * A task's outcome, which a listed row marks with the suite's status glyph. Only a cleanly exited command is a success; work still starting or running stays
 * neutral.
 */
export function taskOutcome(value: BackgroundTaskSnapshot): TaskOutcome {
  if (value.state === "stopping") return "uncertain";
  if (value.state === "failed" || value.state === "timed_out" || value.error) return "error";
  if (value.state === "stopped") return "cancelled";
  if (failingExitCode(value) !== undefined || value.signal) return "error";
  if (value.state === "exited" && value.exitCode !== 0) return "uncertain";
  return value.state === "exited" ? "success" : "returned";
}

function taskIssues(value: BackgroundTaskSnapshot, outcome: CompactOutcome): CompactIssue[] {
  const { id, state, endedAt, startedAt, error, signal } = value;
  const issues: CompactIssue[] = [];
  const failure = (code: string, message: string, detail?: string) => issues.push(issue("error", `${id}:${code}`, message, detail));
  if (state === "timed_out") {
    const ran = endedAt === undefined ? "" : ` after ${formatDuration(endedAt - startedAt)}`;
    failure("runtime-timeout", `Timed out${ran}`);
  } else if (outcome === "error") {
    const cause = failureCause(value);
    const exitCode = failingExitCode(value);
    if (exitCode !== undefined) failure("exit-code", exitIssueMessage(exitCode, cause ?? exitStatusMeaning(exitCode)));
    if (signal) {
      const meaning = exitStatusMeaning(undefined, signal);
      const text = `Received signal ${sanitizeTerminalLine(signal)}${meaning ? `: ${meaning}` : ""}`;
      failure("signal", firstLineMessage(text, "Received a signal"));
    }
    if (state === "failed" && !error && issues.length === 0) failure("failed", cause ? `Failed: ${cause}` : "Failed without reporting a cause");
  }
  if (error) {
    const { line, detail } = quoteText(Str.trim(stripTerminalControls(error)));
    failure("error", line ?? "Reported an error", detail);
  }
  if (state === "stopping") issues.push(cleanupUnconfirmedIssue(id));
  if (state === "exited" && Predicate.isNullish(value.exitCode) && !signal)
    issues.push(issue("warning", `${id}:exit-unknown`, "Exited, but its outcome is unknown", "The process exited without reporting an exit code."));
  return issues;
}

/** Status and notices additionally report routine eviction; a wait warns only on missed output. */
function taskSummary(value: BackgroundTaskSnapshot, report = false): TaskSummary {
  const outcome = taskOutcome(value);
  const issues = taskIssues(value, outcome);
  if (report && value.droppedLogBytes > 0)
    issues.push(
      issue(
        "info",
        `${value.id}:output-discarded`,
        `${formatBytes(value.droppedLogBytes)} of earlier output was discarded`,
        "The task keeps only its newest output; discarded output can't be recovered.",
      ),
    );
  return { subject: taskDisplayName(value), metadata: value.state === "timed_out" ? [] : [taskStateLabel(value.state)], outcome, issues };
}

/** A listed task's own issues, which an expanded listing shows beneath the task's row. */
export const listedTaskIssues = (value: BackgroundTaskSnapshot): ReadonlyArray<CompactIssue> => taskIssues(value, taskOutcome(value));

/**
 * A finished task's notice: its outcome and issues as a status row has them, and its run time, unless its timeout issue already states it. The run time joins
 * the state as one fact, `finished in 1m 33s`, because a compact heading shows only its first fact. A compact heading whose glyph already says the state shows
 * the duration alone; a preview heading keeps the phrase.
 */
export function taskNoticeSummary(value: BackgroundTaskSnapshot): TaskSummary {
  const task = taskSummary(value, true);
  if (value.endedAt === undefined || value.state === "timed_out") return task;
  const ran = formatDuration(value.endedAt - value.startedAt);
  const state = taskStateLabel(value.state);
  return { ...task, metadata: [value.state === "exited" ? `${state} in ${ran}` : `${state} after ${ran}`] };
}

// A confirmed stop is the stop action's success, not a cancelled request.
const stopOutcome = (outcome: CompactOutcome): CompactOutcome => (outcome === "cancelled" ? "success" : outcome);

function snapshotSummary(details: Extract<BackgroundTaskToolDetails, { snapshot: BackgroundTaskSnapshot }>, action: string): CompactSummary {
  const { snapshot } = details;
  const task = taskSummary(snapshot, details.action === "status");
  const base = { ...task, action, expandLabel: taskExpandLabel(snapshot) };
  // The check means the start was admitted. "Running" would go stale.
  if (details.action === "start")
    return snapshot.state === "starting" || snapshot.state === "running" ? { ...base, metadata: ["started"], outcome: "success" } : base;
  if (details.action === "stop") {
    // Finding a task already finished changed nothing. Say how it ended, neutrally.
    if (details.alreadyFinished) return { ...base, metadata: [`already ${stateDetail(snapshot)}`], subjectState: true, outcome: "returned", issues: [] };
    return { ...base, ...(snapshot.state === "stopped" && { metadata: [] }), outcome: stopOutcome(task.outcome) };
  }
  // A lost monitor cannot report a later exit. Don't present that as an ordinary stop in progress.
  if (snapshot.state === "stopping" && snapshot.error) return { ...base, metadata: [taskStateLabel(snapshot.state)], subjectState: true };
  // A status call only looks. Causes show expanded, except a timeout already stated in the heading.
  return {
    ...base,
    metadata: [taskStateLabel(snapshot.state)],
    subjectState: true,
    outcome: "returned",
    issues: Arr.filterMap(task.issues, (entry) =>
      entry.code === `${snapshot.id}:runtime-timeout` ? Result.failVoid : Result.succeed({ ...entry, severity: "info" }),
    ),
  };
}

/** Number repeated names in order, including the first occurrence. */
function taskLabels(tasks: ReadonlyArray<BackgroundTaskSnapshot>): string[] {
  const names = Arr.map(tasks, (task) => clipText(taskDisplayName(task), MAX_TASK_LABEL_CHARS));
  const groups = Arr.groupBy(names, (name) => name);
  const seen = new Map<string, number>();
  return Arr.map(names, (name) => {
    if (groups[name]?.length === 1) return name;
    const index = (seen.get(name) ?? 0) + 1;
    seen.set(name, index);
    return `${name} (${index})`;
  });
}

function waitTimeoutIssue(id: string, snapshot: BackgroundTaskSnapshot, args: Partial<BackgroundTaskToolInput>, appliedWaitSeconds: number): CompactIssue {
  const state = taskStateLabel(snapshot.state);
  const awaited = awaitedText(waitTexts(args));
  const waited = appliedWaitSeconds > 0 ? `Waited ${formatDuration(appliedWaitSeconds * 1_000)}` : "Stopped waiting";
  const requested = args.waitSeconds;
  const capped =
    Predicate.isNumber(requested) && appliedWaitSeconds < requested
      ? ` The maxWaitSeconds setting capped the requested ${requested}s wait at ${appliedWaitSeconds}s.`
      : "";
  return issue(
    "warning",
    `${id}:wait-timeout`,
    awaited ? `${waited} for ${awaited}; the task is still ${state}` : `${waited} for the task to exit; it is still ${state}`,
    `Waiting doesn't stop the task.${capped}`,
  );
}

export interface BackgroundTaskCompactSummaryInput {
  readonly phase: CompactPhase;
  readonly args: Partial<BackgroundTaskToolInput>;
  readonly result: { details?: unknown } | undefined;
  readonly isError: boolean;
}

type DetailsFor<Action extends BackgroundTaskToolDetails["action"]> = Extract<BackgroundTaskToolDetails, { readonly action: Action }>;

// Lists succeed only when every listed task did; otherwise the most urgent task outcome leads.
const AGGREGATE_PRECEDENCE: ReadonlyArray<CompactOutcome> = ["error", "uncertain", "warning", "cancelled", "returned"];

// States a listing names even when every task shares it, so a count never hides a failure.
const PROBLEM_STATES: ReadonlyArray<BackgroundTaskSnapshot["state"]> = ["failed", "timed_out", "stopping"];

/**
 * One combined counter, widest first: each state's count where the tasks' states differ (`2 running · 1 failed`), else the total, or the shared state where it
 * is a problem (`2 failed`).
 */
function aggregateCounters(tasks: ReadonlyArray<BackgroundTaskSnapshot>): string[] {
  const groups = Arr.groupBy(tasks, (task) => task.state);
  const states = Arr.filter(BACKGROUND_TASK_STATES, (state) => groups[state] !== undefined);
  const total = countLabel(tasks.length, "task");
  const [first] = states;
  const widest =
    first && (states.length > 1 || Arr.contains(PROBLEM_STATES, first))
      ? joinInline(Arr.map(states, (state) => `${groups[state]?.length ?? 0} ${taskStateLabel(state)}`))
      : total;
  const { active, failed } = countTaskStates(tasks);
  const failures = failed ? `${failed} failed` : "";
  const brief = joinInline([total, active ? `${active} active` : "", failures]);
  // Narrower, the failures outlast the active count: a row never loses failure evidence first.
  const failedOnly = joinInline([total, failures]);
  return narrowing([widest, brief, failedOnly, total]);
}

/** Counter alternatives widest first: each is kept only when narrower than the one before it. */
function narrowing(alternatives: ReadonlyArray<string>): string[] {
  const kept: string[] = [];
  for (const entry of alternatives) {
    const last = kept.at(-1);
    if (last === undefined || entry.length < last.length) kept.push(entry);
  }
  return kept;
}

function aggregateSummary(details: DetailsFor<"list" | "stop_all">, args: Partial<BackgroundTaskToolInput>, action: string, subject: string): CompactSummary {
  // An empty listing says so in its heading, as its body does, and expanding adds nothing.
  if (details.tasks.length === 0)
    return {
      action,
      subject,
      counters: [emptyTaskListLabel(details.action === "stop_all" ? "active" : args.state)],
      issues: [],
      outcome: "returned",
      expandLabel: false,
    };
  const listing = details.action === "list";
  const { tasks } = details;
  const outcomes = Arr.map(tasks, (task) => (listing ? taskOutcome(task) : stopOutcome(taskOutcome(task))));
  const outcome = AGGREGATE_PRECEDENCE.find((value) => Arr.contains(outcomes, value)) ?? "success";
  const heading = { action, subject, counters: aggregateCounters(tasks), expandLabel: "tasks" };
  // A listing shows issues under the tasks themselves on expansion, never as call problems.
  if (listing) return { ...heading, issues: [], outcome: outcome === "success" || outcome === "cancelled" ? outcome : "returned" };
  const labels = taskLabels(tasks);
  const issues = Arr.flatMap(tasks, (task, index) =>
    Arr.map(listedTaskIssues(task), (entry) => ({ ...entry, message: `${labels[index] ?? ""}: ${entry.message}` })),
  );
  return { ...heading, issues: Arr.flatMap(SEVERITY_ORDER, (severity) => Arr.filter(issues, (entry) => entry.severity === severity)), outcome };
}

/**
 * What a wait found, and the task's state unless an issue already states it. A match is a counter with narrower alternatives, widest first: which text was
 * found and the task's state, then that output was found with the state, then only that it was found. Other waits state one fact.
 */
function waitFacts(wait: DetailsFor<"wait">["wait"], state: string | undefined, alternatives: number): Pick<CompactSummary, "counters" | "metadata"> {
  if (wait.outcome === "matched") {
    const withState = (found: string) => (state === undefined ? found : `${found} · ${state}`);
    const named = alternatives > 1 && wait.matchedText !== undefined ? [withState(`found ${quotedWaitText(wait.matchedText)}`)] : [];
    return { counters: [...new Set([...named, withState("output found"), "output found"])], metadata: [] };
  }
  if (wait.outcome === "timeout") return { metadata: [`still ${taskStateLabel(wait.snapshot.state)}`] };
  return { metadata: state === undefined ? [] : [state] };
}

// The task's own failure or uncertainty leads; otherwise the wait outcome classifies the row.
function waitOutcome(wait: DetailsFor<"wait">["wait"], task: CompactOutcome, unmatched: boolean): CompactOutcome {
  if (task === "error" || task === "uncertain") return task;
  if (wait.outcome === "timeout" || unmatched) return "warning";
  return wait.outcome === "matched" ? "success" : task;
}

function waitSummary(details: DetailsFor<"wait">, args: Partial<BackgroundTaskToolInput>, action: string): CompactSummary | undefined {
  const { wait } = details;
  if (wait.id !== wait.snapshot.id) return undefined;
  const task = taskSummary(wait.snapshot);
  const issues = [...task.issues];
  if (wait.skipped)
    issues.push(
      outputSkippedIssue(wait.id, wait.skipped, "wait", `The wait couldn't search it. Retained output starts at cursor ${wait.earliestAvailableCursor}.`),
    );
  const texts = waitTexts(args);
  const awaited = awaitedText(texts);
  const unmatched = wait.outcome === "completed" && awaited !== "";
  if (wait.outcome === "timeout") issues.unshift(waitTimeoutIssue(wait.id, wait.snapshot, args, details.appliedWaitSeconds));
  // The task's own failure, already listed, explains more than the missing output.
  if (unmatched)
    issues.push(issue("warning", `${wait.id}:output-missing`, `Finished without printing ${awaited}`, "The task ended before the awaited output appeared."));
  return {
    ...task,
    action,
    ...waitFacts(wait, task.metadata?.[0], texts.length),
    issues,
    expandLabel: wait.tail ? "output" : taskExpandLabel(wait.snapshot),
    outcome: waitOutcome(wait, task.outcome, unmatched),
  };
}

function logsSummary(details: DetailsFor<"logs">, action: string): CompactSummary {
  const logs = details.logs;
  const issues: CompactIssue[] = [];
  // The task's state is the row's fact, and its cause belongs to status and wait; reading a task
  // whose cleanup is unconfirmed isn't the read's problem, so it shows only expanded.
  if (logs.state === "stopping") issues.push({ ...cleanupUnconfirmedIssue(logs.id), severity: "info" });
  if (logs.skipped)
    issues.push(
      outputSkippedIssue(
        logs.id,
        logs.skipped,
        "read",
        `Retained output starts at cursor ${logs.earliestAvailableCursor}; the next read continues after cursor ${logs.nextCursor}.`,
      ),
    );
  const page = details.truncation;
  if (page?.cutBytes !== undefined)
    issues.push(
      issue(
        "warning",
        `${logs.id}:output-cut`,
        `${formatBytes(page.cutBytes)} of one output chunk did not fit the result`,
        "The chunk is larger than a whole result, so paging cannot show that part.",
      ),
    );
  if (page && page.omittedBytes > 0) {
    const later = page.omitted === "later";
    issues.push(
      issue(
        "info",
        `${logs.id}:slice-truncated`,
        later
          ? `More output follows, ${formatBytes(page.omittedBytes)} retained`
          : `Showing the newest output; ${formatBytes(page.omittedBytes)} earlier is retained`,
        `${later ? "It starts" : "Retained output starts"} after cursor ${page.resumeAfterCursor}.`,
      ),
    );
  }
  // A read only looks; only output the read itself missed or couldn't show warns.
  return {
    action,
    expandLabel: "output",
    subject: taskDisplayName(details.task),
    metadata: [taskStateLabel(details.logs.state)],
    subjectState: true,
    outcome: Arr.some(issues, (entry) => entry.severity === "warning") ? "warning" : "returned",
    issues,
  };
}

/** Expansion shows the command when the heading names the task, else only technical details. */
export const taskExpandLabel = (task: Pick<BackgroundTaskSnapshot, "name" | "command">): string =>
  taskDisplayName(task) === sanitizeTerminalLine(task.command) ? "details" : "command";

export const projectBackgroundTaskCompactSummary = ({ phase, args, result, isError }: BackgroundTaskCompactSummaryInput): CompactSummary | undefined => {
  const action = args.action === undefined ? "task" : backgroundTaskActionLabel(args.action);
  const subject = backgroundTaskCallSubject(args);
  if (phase !== "settled") return { action, subject };
  if (isError) {
    // An expected failure names itself; otherwise leave the shell to show the host's text.
    const failure = decodeBackgroundTaskFailure(result?.details);
    if (Option.isNone(failure)) return { action, subject, outcome: "error", issues: [] };
    const reported = failureIssue(failure.value.failure);
    return { action, subject, outcome: reported.severity === "error" ? "error" : "uncertain", issues: [reported], expandLabel: "details" };
  }
  const decoded = decodeBackgroundTaskDetails(result?.details);
  if (Option.isNone(decoded) || decoded.value.action !== args.action) return undefined;
  const details = decoded.value;
  if ("snapshot" in details) return snapshotSummary(details, action);
  if ("tasks" in details) return aggregateSummary(details, args, action, subject);
  if (details.action === "logs") return logsSummary(details, action);
  if (details.action === "wait") return waitSummary(details, args, action);
  return { expandLabel: false, action, subject, counters: [`${details.removed} removed`], outcome: "success", issues: [] };
};

export const backgroundTaskCompactSummary: CompactSummaryProvider<BackgroundTaskToolInput> = ({ phase, args, result, context }) =>
  projectBackgroundTaskCompactSummary({ phase, args, result, isError: context.isError });
