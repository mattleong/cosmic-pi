import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { captureRegistrations } from "pi-code-previews/testing";
import { utf8ByteLength } from "pi-cosmic-core";
import type {
  BackgroundLogEvent,
  BackgroundLogSlice,
  BackgroundOutputSkip,
  BackgroundTaskLogs,
  BackgroundTaskState,
  BackgroundTaskStatus,
  BackgroundTaskStatusWait,
  BackgroundTaskStopResult,
} from "../../src/task/model.ts";
import {
  BackgroundTaskService,
  type BackgroundTaskServiceContract,
} from "../../src/task/service.ts";
import { registerBackgroundTaskTool } from "../../src/tools/background-task.ts";
import { executeBackgroundTaskCommand } from "../../src/tools/command.ts";
import type { BackgroundTaskToolInput } from "../../src/tools/schema.ts";

const unexpected = (method: keyof BackgroundTaskServiceContract): Effect.Effect<never> =>
  Effect.die(new Error(`Unexpected BackgroundTaskService.${method} call in test fixture.`));

export const taskServiceDouble = (
  base: Partial<BackgroundTaskServiceContract>,
): BackgroundTaskServiceContract => ({
  start: base.start ?? (() => unexpected("start")),
  list: base.list ?? (() => unexpected("list")),
  status: base.status ?? (() => unexpected("status")),
  logs: base.logs ?? (() => unexpected("logs")),
  wait: base.wait ?? (() => unexpected("wait")),
  stop: base.stop ?? (() => unexpected("stop")),
  stopAll: base.stopAll ?? (() => unexpected("stopAll")),
  clear: base.clear ?? unexpected("clear"),
});

export const provideTaskService =
  (service: BackgroundTaskServiceContract) =>
  <A, E>(effect: Effect.Effect<A, E, BackgroundTaskService | Path.Path>) =>
    effect.pipe(
      Effect.provideService(BackgroundTaskService, { ...service, configure: () => Effect.void }),
      Effect.provide(Path.layer),
    );

/** Runs the shared command against a service double. */
export const executeWith = (
  input: BackgroundTaskToolInput,
  service: Partial<BackgroundTaskServiceContract>,
  { cwd = "/", maxTextBytes }: { readonly cwd?: string; readonly maxTextBytes?: number } = {},
) =>
  executeBackgroundTaskCommand(input, cwd, maxTextBytes).pipe(
    provideTaskService(taskServiceDouble(service)),
  );

/** A logs call's result, with its details and contract narrowed to that action. */
export const executeLogs = (
  input: BackgroundTaskToolInput,
  service: Partial<BackgroundTaskServiceContract>,
  maxTextBytes?: number,
) =>
  Effect.map(
    executeWith(input, service, maxTextBytes === undefined ? {} : { maxTextBytes }),
    (result) => {
      if (result.details.action !== "logs" || result.contract.action !== "logs")
        throw new Error("logs returned another action");
      return { ...result, details: result.details, contract: result.contract };
    },
  );

// The test clock starts at the epoch, as direct runs under `it.effect` do, so the registered
// tool's elapsed and remaining times match theirs.
const taskServiceRunner =
  (service: BackgroundTaskServiceContract) =>
  <A, E>(effect: Effect.Effect<A, E, BackgroundTaskService | Path.Path>, signal?: AbortSignal) =>
    Effect.runPromise(
      provideTaskService(service)(effect).pipe(Effect.provide(TestClock.layer())),
      signal ? { signal } : undefined,
    );

/** The registered `background_task` tool backed by a service double. */
export const registeredTaskTool = (service: Partial<BackgroundTaskServiceContract>) =>
  captureRegistrations((pi) =>
    registerBackgroundTaskTool(pi, { run: taskServiceRunner(taskServiceDouble(service)) }),
  ).tools[0]!;

export const taskStatus = (
  task: Pick<BackgroundTaskStatus, "id" | "state"> & Partial<BackgroundTaskStatus>,
): BackgroundTaskStatus => ({
  command: "pnpm test",
  cwd: "/project",
  startedAt: 1,
  logCursor: 0,
  droppedLogBytes: 0,
  ...task,
});

export const taskWait = (
  snapshot: BackgroundTaskStatus,
  outcome: BackgroundTaskStatusWait["outcome"],
  fields: Partial<BackgroundTaskStatusWait> = {},
): BackgroundTaskStatusWait => ({
  id: snapshot.id,
  outcome,
  snapshot,
  nextCursor: snapshot.logCursor,
  earliestAvailableCursor: 0,
  droppedBytes: 0,
  appliedWaitSeconds: 30,
  recent: taskLogSlice(snapshot.id, snapshot.state, []),
  ...fields,
});

export const taskStop = (
  snapshot: BackgroundTaskStatus,
  alreadyFinished = false,
): BackgroundTaskStopResult => ({ snapshot, alreadyFinished });

type LogTask = BackgroundTaskLogs["task"];

/** A log read of `slice` from the task `task` names; only its name and command are kept. */
export const taskLogs = (
  slice: BackgroundLogSlice,
  { name, command }: LogTask = { command: "pnpm test" },
): BackgroundTaskLogs => ({ ...slice, task: { ...(name !== undefined && { name }), command } });

export const taskLogSlice = (
  id: string,
  state: BackgroundTaskState,
  lines: ReadonlyArray<Pick<BackgroundLogEvent, "stream" | "text">>,
  {
    from = 1,
    droppedBytes = 0,
    discardedBefore,
    task,
  }: {
    readonly from?: number;
    readonly droppedBytes?: number;
    /** Discarded output the read asked for before the first line, such as evicted output. */
    readonly discardedBefore?: BackgroundOutputSkip;
    readonly task?: LogTask;
  } = {},
): BackgroundTaskLogs => {
  const events = Arr.map(lines, (line, index) => ({
    ...line,
    cursor: from + index,
    timestamp: from + index,
    bytes: utf8ByteLength(line.text),
  }));
  return taskLogs(
    {
      id,
      state,
      nextCursor: from + lines.length - 1,
      earliestAvailableCursor: from - 1,
      droppedBytes,
      ...(discardedBefore && { discardedBefore }),
      retainedBytes: Arr.reduce(events, 0, (sum, event) => sum + event.bytes),
      events,
    },
    task,
  );
};
