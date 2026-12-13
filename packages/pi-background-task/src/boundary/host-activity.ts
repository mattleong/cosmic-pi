import { ACTIVITY_LIMITS, registerRevisionedActivityProvider, type ActivityDetail, type ActivityEvents, type ActivityItem } from "pi-cosmic-ui/activity";
import { formatBytes, formatClockTime } from "pi-cosmic-core/display";
import { joinInline } from "pi-cosmic-ui/manager";
import { exitStatusMeaning } from "pi-tool-presentation";
import { findOrUndefined } from "pi-cosmic-core/array";
import { safeTextSuffix } from "pi-cosmic-core/text";
import { formatDisplayPath } from "pi-cosmic-core/platform/paths";
import { sanitizeDiagnosticContent, sanitizeTerminalLine } from "pi-cosmic-core/security";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Str from "effect/String";
import { redactedLogOutput } from "../task/redaction.ts";
import { isActiveTaskState, sortTasksByActivity, type BackgroundTaskProjection, type BackgroundTaskState, type BackgroundTaskView } from "../task/model.ts";
import type { BackgroundTaskProjectionBridge } from "./host-ui.ts";
import { taskStateLabel } from "../ui/task-state.ts";
import { taskNoticeSummary } from "../ui/compact-summary.ts";

const ACTIVITY_STATUS = {
  starting: "pending",
  running: "running",
  stopping: "stopping",
  exited: "done",
  failed: "failed",
  stopped: "cancelled",
  timed_out: "failed",
} as const satisfies Record<BackgroundTaskState, ActivityItem["status"]>;

const bounded = (text: string, maximumLength: number): string => sanitizeDiagnosticContent(text, { maximumLength });

const failureMessages = (task: BackgroundTaskView): readonly string[] =>
  isActiveTaskState(task.state)
    ? []
    : Arr.flatMap(taskNoticeSummary(task).issues, (issue) =>
        // Dropped output is shown beside the output itself, not as the failure.
        issue.severity === "error" || issue.severity === "warning" ? [issue.message] : [],
      );

const firstFailure = (task: BackgroundTaskView): string | undefined => {
  const first = failureMessages(task)[0];
  return first === undefined ? undefined : bounded(sanitizeTerminalLine(first), 512);
};

const LATEST_LINE_EVENTS = 8;

/** The last line a live task printed, so its widget row shows progress rather than a timer. */
const latestOutputLine = (task: BackgroundTaskView): string | undefined => {
  if (!isActiveTaskState(task.state)) return undefined;
  const text = redactedLogOutput(task.logs.slice(-LATEST_LINE_EVENTS));
  const line = Arr.findLast(Str.split(text, "\n"), (part) => Str.isNonEmpty(Str.trim(part)));
  const latest = Option.isSome(line) ? bounded(sanitizeTerminalLine(line.value), 200) : undefined;
  if (latest && latest !== "…") return latest;
  // A withheld fragment or blank output still has a measurable size. Never read past the redaction window for a better line.
  const retained = Arr.reduce(task.logs, 0, (bytes, event) => bytes + event.bytes);
  return retained > 0 ? `${formatBytes(retained)} retained` : undefined;
};

export function backgroundTaskActivityItems(projection: BackgroundTaskProjection): readonly ActivityItem[] {
  const tasks = sortTasksByActivity(projection.tasks).slice(0, ACTIVITY_LIMITS.items);
  return Object.freeze(
    Arr.map(tasks, (task) => {
      const title = bounded(task.name ?? task.command, ACTIVITY_LIMITS.title);
      const item: ActivityItem = {
        id: task.id,
        kind: "command",
        title,
        status: ACTIVITY_STATUS[task.state],
        // The shared budget can evict output without advancing this task's cursor.
        revision: `${task.startedAt}:${task.state}:${task.logCursor}:${task.droppedLogBytes}`,
        // A failure leads with its cause and live work with its latest output, so the widget
        // can say why or how far without opening it.
        summary: firstFailure(task) ?? latestOutputLine(task) ?? taskStateLabel(task.state),
        awaited: task.awaited === true,
        startedAt: task.startedAt,
        updatedAt: task.endedAt ?? task.logs.at(-1)?.timestamp ?? task.startedAt,
        actions: Object.freeze(
          isActiveTaskState(task.state)
            ? [Object.freeze({ id: "stop", label: "Stop", confirmation: `Stop "${title}" and its process tree?`, handoff: false })]
            : [
                // Clears every finished task, so Activity offers it on the Tasks heading.
                Object.freeze({
                  id: "clear",
                  label: "Clear all finished",
                  confirmation: "Clear all finished tasks from this session? Running tasks keep running.",
                  handoff: false,
                  scope: "section",
                }),
              ],
        ),
        ...(task.endedAt !== undefined && { endedAt: task.endedAt }),
      };
      return Object.freeze(item);
    }),
  );
}

const withMeaning = (value: string, meaning: string | undefined): string => (meaning ? `${value} (${meaning})` : value);

/** The exit facts the task has, such as `code 1` or `signal SIGTERM`; none while it runs. */
const exitField = (task: BackgroundTaskView): string | undefined => {
  const code = Predicate.isNumber(task.exitCode)
    ? `code ${withMeaning(String(task.exitCode), exitStatusMeaning(task.exitCode))}`
    : task.exitCode === null
      ? "code unknown"
      : undefined;
  const signal = task.signal ? `signal ${withMeaning(task.signal, exitStatusMeaning(undefined, task.signal))}` : undefined;
  return joinInline([code, signal]) || undefined;
};

// Local wall-clock times; the item's own ages and elapsed time cover the relative view.
const clockTime = (epochMilliseconds: number, now: number): string =>
  Option.match(DateTime.make(epochMilliseconds), { onNone: () => "unknown", onSome: (at) => formatClockTime(at, now) });

const OUTPUT_CHARS = 12_000;

const logTail = (task: BackgroundTaskView): string => {
  // Include context for the oldest line in the tail. Longer partial lines are withheld.
  let start = task.logs.length;
  let remaining = 2 * OUTPUT_CHARS;
  while (start > 0 && remaining > 0) {
    start -= 1;
    remaining -= task.logs[start]?.text.length ?? 0;
  }
  return safeTextSuffix(redactedLogOutput(task.logs.slice(start)), OUTPUT_CHARS);
};

/** What went wrong, in the same words the task's transcript row uses. */
const failureSummary = (task: BackgroundTaskView): string | undefined => {
  const messages = failureMessages(task);
  return messages.length ? bounded(Arr.join(messages, "\n"), 1_000) : undefined;
};

/** Output shown first, with the command for context; identity sits behind Technical. */
export function backgroundTaskActivityDetail(
  projection: BackgroundTaskProjection,
  id: string,
  now: number = DateTime.toEpochMillis(DateTime.nowUnsafe()),
): ActivityDetail | undefined {
  const task = findOrUndefined(projection.tasks, (candidate) => candidate.id === id);
  if (!task) return undefined;
  const failure = failureSummary(task);
  const output = logTail(task);
  const dropped = task.droppedLogBytes > 0 ? formatBytes(task.droppedLogBytes) : "";
  const exit = exitField(task);
  return {
    sections: [
      ...(failure ? [{ body: failure }] : []),
      {
        title: output && dropped ? `Output · earlier ${dropped} not kept` : "Output",
        body: output || (dropped ? `All output discarded (${dropped})` : "No output yet"),
      },
      { title: "Command", body: bounded(task.command, 2_000) },
    ],
    technical: [
      { label: "ID", value: task.id },
      { label: "PID", value: task.pid === undefined ? "none" : String(task.pid) },
      ...(exit === undefined ? [] : [{ label: "Exit", value: exit }]),
      { label: "Started", value: clockTime(task.startedAt, now) },
      ...(task.endedAt === undefined ? [] : [{ label: "Ended", value: clockTime(task.endedAt, now) }]),
      // A working directory reads home-relative, never absolute under home.
      { label: "Directory", value: bounded(formatDisplayPath(task.cwd, ""), 1_000) },
      { label: "Log cursor", value: String(task.logCursor) },
      ...(dropped ? [{ label: "Dropped", value: dropped }] : []),
      ...(task.error ? [{ label: "Error", value: bounded(task.error, 1_000) }] : []),
    ],
  };
}

export function registerBackgroundTaskActivity(options: {
  readonly events: ActivityEvents;
  readonly sessionId: string;
  readonly bridge: BackgroundTaskProjectionBridge;
  readonly isCurrent: () => boolean;
  readonly stop: (id: string, signal: AbortSignal) => Promise<void>;
  readonly clear: (signal: AbortSignal) => Promise<void>;
  /** Reports whether Activity currently presents these tasks, so fallback status can step aside. */
  readonly onAvailability?: (available: boolean) => void;
}): () => void {
  const dispose = registerRevisionedActivityProvider(options.events, {
    sessionId: options.sessionId,
    providerId: "pi-background-task",
    isCurrent: options.isCurrent,
    items: () => backgroundTaskActivityItems(options.bridge.get()),
    detail: (item) => backgroundTaskActivityDetail(options.bridge.get(), item.id) ?? { sections: [] },
    act: (item, action, signal) => {
      if (action === "clear") return options.clear(signal);
      if (action === "stop") return options.stop(item.id, signal);
      throw new Error("Background task action is unavailable.");
    },
    subscriptions: [options.bridge.subscribe],
    onAvailability: (available, current) => options.onAvailability?.(current() && available),
  });
  return () => {
    dispose();
    options.onAvailability?.(false);
  };
}
