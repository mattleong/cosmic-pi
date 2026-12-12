import * as Arr from "effect/Array";
import * as Struct from "effect/Struct";
import { BACKGROUND_TASK_FIELD_BOUNDS as BOUNDS } from "../task/bounds.ts";
import { isActiveTaskState, type BackgroundLogSlice, type BackgroundOutputSkip, type BackgroundTaskSnapshot } from "../task/model.ts";
import { redactedLine } from "../task/redaction.ts";
import type { BackgroundTaskDetailsSchema } from "../task/schema.ts";
import { envelope, MAX_CONTRACT_LOG_OUTPUT_BYTES, type BackgroundTaskContract } from "./contract-schema.ts";
import { pageLogSlice } from "./log-page.ts";

const skippedFields = (skipped: BackgroundOutputSkip | undefined) => ({
  skippedBytes: skipped?.bytes ?? 0,
  skippedBytesIsLowerBound: skipped?.atLeast === true,
});

// Whitelist only contract fields. Details already carry a bounded, redacted failure cause.
const projectTask = (snapshot: BackgroundTaskSnapshot) => {
  const name = redactedLine(snapshot.name, BOUNDS.maxNameChars);
  const signal = redactedLine(snapshot.signal, BOUNDS.maxSignalChars);
  const error = redactedLine(snapshot.error, BOUNDS.maxErrorChars);
  const { id, state, startedAt, logCursor, droppedLogBytes, failureCause: cause } = snapshot;
  return {
    id,
    ...(name !== undefined && { name }),
    state,
    finished: !isActiveTaskState(state),
    startedAt,
    ...(snapshot.endedAt !== undefined && { endedAt: snapshot.endedAt }),
    ...(snapshot.timeoutSeconds !== undefined && { timeoutSeconds: snapshot.timeoutSeconds }),
    ...(snapshot.exitCode !== undefined && { exitCode: snapshot.exitCode }),
    ...(signal !== undefined && { signal }),
    ...(error !== undefined && { error }),
    ...(cause !== undefined && { cause }),
    logCursor,
    droppedLogBytes,
  };
};

type Receipt = Exclude<typeof BackgroundTaskDetailsSchema.Type, { action: "logs" }>;

const project = (details: Receipt): BackgroundTaskContract => {
  if ("snapshot" in details) {
    const task = projectTask(details.snapshot);
    return details.action === "stop"
      ? { ...envelope, action: details.action, task, alreadyFinished: details.alreadyFinished }
      : { ...envelope, action: details.action, task };
  }
  if ("tasks" in details) return { ...envelope, action: details.action, tasks: Arr.map(details.tasks, projectTask) };
  if (details.action === "clear") return { ...envelope, ...details };
  const { wait, appliedWaitSeconds } = details;
  return {
    ...envelope,
    action: details.action,
    outcome: wait.outcome,
    task: projectTask(wait.snapshot),
    ...Struct.pick(wait, ["nextCursor", "earliestAvailableCursor", "droppedBytes"]),
    ...skippedFields(wait.skipped),
    ...(wait.matchCursor !== undefined && { matchCursor: wait.matchCursor }),
    ...(wait.matchedText !== undefined && { matchedText: wait.matchedText }),
    ...(wait.matchedLine !== undefined && { matchedLine: wait.matchedLine }),
    tail: wait.tail ?? "",
    appliedWaitSeconds,
  };
};
export const taskReply = (text: string, details: Receipt) => ({ text, details, contract: project(details) });

/** Pages the slice independently of the text result, within the structured output bound. */
export const logsContract = (slice: BackgroundLogSlice, direction: "forward" | "tail"): BackgroundTaskContract => {
  const page = pageLogSlice(slice, direction, {
    maxBytes: MAX_CONTRACT_LOG_OUTPUT_BYTES,
    // Every line takes at least a byte, so only the byte bound applies.
    maxLines: MAX_CONTRACT_LOG_OUTPUT_BYTES + 1,
  });
  return {
    ...envelope,
    action: "logs",
    id: slice.id,
    state: slice.state,
    finished: !isActiveTaskState(slice.state),
    output: page.output,
    truncated: page.omission !== undefined,
    nextCursor: page.nextCursor,
    earliestAvailableCursor: slice.earliestAvailableCursor,
    droppedBytes: slice.droppedBytes,
    ...skippedFields(page.skipped),
  };
};
