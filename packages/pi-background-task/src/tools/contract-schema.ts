import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { freezeSnapshot } from "pi-cosmic-core/projection";
import { BACKGROUND_LOG_BOUNDS as LOG_BOUNDS, BACKGROUND_TASK_FIELD_BOUNDS as BOUNDS } from "../task/bounds.ts";
import * as TaskSchema from "../task/schema.ts";

export const envelope = { contract: "pi-background-task/task", version: 1, tool: "background_task" } as const;
export const MAX_CONTRACT_LOG_OUTPUT_BYTES = 1_048_576;

const snapshot = TaskSchema.BackgroundTaskSnapshotSchema.fields;
const logs = TaskSchema.BackgroundLogMetadataSchema.fields;
const wait = TaskSchema.BackgroundTaskWaitResultSchema.fields;

const contractFields = { contract: Schema.Literal(envelope.contract), version: Schema.Literal(envelope.version), tool: Schema.Literal(envelope.tool) };

const DroppedBytes = Schema.Natural.annotate({
  description:
    "Output the task's log buffer has discarded so far, including routine eviction of old output to stay within its size limit. Informational: a read reports output it missed in skippedBytes.",
});

const SkippedLowerBound = Schema.Boolean.annotate({
  description:
    "skippedBytes is only a lower bound. Exact amounts are kept for afterCursor 0 and for cursors fewer than 4,096 older than earliestAvailableCursor, or fewer than 256 once the task has finished.",
});

const Finished = Schema.Boolean.annotate({ description: "The task state is terminal. Not proof that the process tree exited, was cleaned up, or succeeded." });

const TaskContractSchema = Schema.Struct({
  id: snapshot.id,
  name: snapshot.name,
  state: snapshot.state,
  finished: Finished,
  startedAt: snapshot.startedAt,
  endedAt: snapshot.endedAt,
  timeoutSeconds: snapshot.timeoutSeconds.annotate({ description: "The runtime limit the start set; the task times out this many seconds after startedAt." }),
  exitCode: snapshot.exitCode,
  signal: snapshot.signal,
  error: snapshot.error,
  cause: Schema.optionalKey(
    TaskSchema.MaxChars(BOUNDS.maxErrorChars).annotate({ description: "The redacted output line that names why a failed task failed." }),
  ),
  logCursor: snapshot.logCursor,
  droppedLogBytes: DroppedBytes,
});

const LogOutput = Schema.String.annotate({
  description:
    "Sanitized plain stdout/stderr, at most 1 MiB of UTF-8, with each stderr line prefixed `[stderr] `. Not credential-redacted. Without afterCursor it holds the newest output, by default the last 200 lines.",
}).check(Schema.isMaxLength(MAX_CONTRACT_LOG_OUTPUT_BYTES), TaskSchema.isMaxUtf8Bytes(MAX_CONTRACT_LOG_OUTPUT_BYTES));

export const BackgroundTaskContractSchema = Schema.Union([
  Schema.Struct({ ...contractFields, action: Schema.Literals(["start", "status"]), task: TaskContractSchema }),

  Schema.Struct({
    ...contractFields,
    action: Schema.Literal("stop"),
    task: TaskContractSchema,
    alreadyFinished: Schema.Boolean.annotate({ description: "The task had already finished, so this call stopped nothing." }),
  }),

  Schema.Struct({
    ...contractFields,
    action: Schema.Literals(["list", "stop_all"]),
    tasks: Schema.Array(TaskContractSchema).check(Schema.isMaxLength(BOUNDS.maxSnapshots)),
  }),

  Schema.Struct({
    ...contractFields,
    action: Schema.Literal("logs"),
    id: logs.id,
    state: logs.state,
    finished: Finished,
    output: LogOutput,
    truncated: Schema.Boolean.annotate({
      description:
        "Retained output was left out, as the text result reports. After an afterCursor read, more output follows: read on from nextCursor. A read without afterCursor shows the newest output, by line limit or size, and earlier output is readable from earliestAvailableCursor.",
    }),
    nextCursor: logs.nextCursor.annotate({ description: "Pass as afterCursor to read the output that follows this result." }),
    earliestAvailableCursor: logs.earliestAvailableCursor.annotate({ description: "Pass as afterCursor to read from the oldest retained output." }),
    droppedBytes: DroppedBytes,
    skippedBytes: Schema.Natural.annotate({
      description:
        "Output this result asked for that was already discarded and cannot be recovered: output after afterCursor through nextCursor, or, without afterCursor, output within or before the lines returned. Reads that each pass the previous nextCursor as afterCursor report each discarded byte once; output lost after the newest output is reported with the output that follows it. 0 when the result missed nothing.",
    }),
    skippedBytesIsLowerBound: SkippedLowerBound,
  }),

  Schema.Struct({
    ...contractFields,
    action: Schema.Literal("wait"),
    outcome: wait.outcome.annotate({ description: "A timeout is a normal result; it never stops the task." }),
    task: TaskContractSchema,
    nextCursor: wait.nextCursor,
    earliestAvailableCursor: wait.earliestAvailableCursor,
    droppedBytes: DroppedBytes,
    skippedBytes: Schema.Natural.annotate({
      description:
        "Output an output wait was asked to scan, after afterCursor or else in retained output, through nextCursor, that was discarded before it could; the awaited text may have been there. 0 when the wait missed nothing and for exit waits.",
    }),
    skippedBytesIsLowerBound: SkippedLowerBound,
    matchCursor: wait.matchCursor,
    matchedText: Schema.optionalKey(TaskSchema.MaxChars(BOUNDS.maxContainsChars).annotate({ description: "The contains alternative an output wait found." })),
    matchedLine: Schema.optionalKey(
      TaskSchema.MaxChars(BOUNDS.maxMatchedLineChars).annotate({
        description:
          "The plain output line holding the match, on one line and clipped around it when long; a leading … marks a line that started in output the wait did not scan.",
      }),
    ),
    tail: Schema.String.annotate({
      description: `The newest output when the wait returned, as logs shows it: at most ${LOG_BOUNDS.recentOutputLines} lines and ${LOG_BOUNDS.recentOutputBytes} UTF-8 bytes, not credential-redacted, and "" without output.`,
    }).check(Schema.isMaxLength(LOG_BOUNDS.recentOutputBytes), TaskSchema.isMaxUtf8Bytes(LOG_BOUNDS.recentOutputBytes)),
    appliedWaitSeconds: TaskSchema.AppliedWaitSecondsSchema.annotate({
      description:
        "The longest this call would wait: waitSeconds capped by the maxWaitSeconds setting, which is also the default. After a timeout, call wait again.",
    }),
  }),

  Schema.Struct({ ...contractFields, action: Schema.Literal("clear"), removed: Schema.Natural }),
]);

export type BackgroundTaskContract = typeof BackgroundTaskContractSchema.Type;
const STRICT_PARSE_OPTIONS = { errors: "first", onExcessProperty: "error" } as const;
const encodeContract = Schema.encodeExit(Schema.toCodecJson(BackgroundTaskContractSchema), STRICT_PARSE_OPTIONS);

/** Encoding failures, including defects the encoder raises, come back as a failed `Exit`. */
export const encodeBackgroundTaskContract = (contract: BackgroundTaskContract): Schema.Json | undefined => {
  const exit = encodeContract(contract);
  return Exit.isSuccess(exit) ? freezeSnapshot(exit.value) : undefined;
};
