import * as Schema from "effect/Schema";
import { sanitizeDiagnosticContent } from "pi-cosmic-core/security";
import { BACKGROUND_TASK_FIELD_BOUNDS as BOUNDS } from "./bounds.ts";
import type { BackgroundTaskStatus } from "./model.ts";
import { detailsSnapshot, displayCommand, redactedLine } from "./redaction.ts";
import { BackgroundTaskSnapshotSchema } from "./schema.ts";

/** The custom message type an exit notice is delivered and stored as. */
export const TASK_NOTICE_MESSAGE_TYPE = "pi-background-task-finished";

/** The most of a task's newest output a stored notice keeps for display. */
export const MAX_NOTICE_TAIL_CHARS = 8_000;

/**
 * What a stored notice keeps for its renderer: the finished task, bounded and redacted, and its newest output as the user sees it, redacted and empty when it
 * printed none.
 */
export const TaskNoticeDetailsSchema = Schema.Struct({
  task: BackgroundTaskSnapshotSchema,
  tail: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(MAX_NOTICE_TAIL_CHARS))),
});
export type TaskNoticeDetails = typeof TaskNoticeDetailsSchema.Type;

export const taskNoticeDetails = (task: BackgroundTaskStatus, tail: string): TaskNoticeDetails => {
  const { name, error, signal, ...snapshot } = detailsSnapshot(task);
  return {
    task: {
      ...snapshot,
      command: displayCommand(task.command),
      cwd: sanitizeDiagnosticContent(task.cwd, { maximumLength: BOUNDS.maxCwdChars }),
      ...(name && { name: redactedLine(name, BOUNDS.maxNameChars) ?? "" }),
      ...(error && { error: redactedLine(error, BOUNDS.maxErrorChars) ?? "" }),
      ...(signal && { signal: redactedLine(signal, BOUNDS.maxSignalChars) ?? "" }),
    },
    tail: sanitizeDiagnosticContent(tail, { maximumLength: MAX_NOTICE_TAIL_CHARS }),
  };
};
