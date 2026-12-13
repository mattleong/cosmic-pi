import * as Schema from "effect/Schema";

export class InvalidBackgroundCommandError extends Schema.TaggedError<InvalidBackgroundCommandError, { readonly brand: unique symbol }>()(
  "InvalidBackgroundCommandError",
  {
    message: Schema.String,
    // What the request got wrong, and the arguments it names.
    problem: Schema.Literals(["missing", "unexpected", "conflicting", "invalid"]),
    fields: Schema.Array(Schema.String),
  },
) {}

export class InvalidBackgroundCwdError extends Schema.TaggedError<InvalidBackgroundCwdError, { readonly brand: unique symbol }>()("InvalidBackgroundCwdError", {
  cwd: Schema.String,
  message: Schema.String,
}) {}

/** An afterCursor beyond a task's output, such as one kept from an earlier task with its ID. */
export class BackgroundCursorAheadError extends Schema.TaggedError<BackgroundCursorAheadError, { readonly brand: unique symbol }>()(
  "BackgroundCursorAheadError",
  { id: Schema.String, afterCursor: Schema.Finite, latestCursor: Schema.Finite, message: Schema.String },
) {}

export const afterCursorAhead = (id: string, afterCursor: number, latest: number) =>
  BackgroundCursorAheadError.make({
    id,
    afterCursor,
    latestCursor: latest,
    message: `afterCursor is ahead of this task's output\nafterCursor ${afterCursor} is ahead of ${id}'s latest cursor ${latest}; it may come from an earlier task with the same ID. Use ${latest} or less.`,
  });

export class BackgroundTaskNotFoundError extends Schema.TaggedError<BackgroundTaskNotFoundError, { readonly brand: unique symbol }>()(
  "BackgroundTaskNotFoundError",
  { id: Schema.String, message: Schema.String },
) {}

export const backgroundTaskNotFound = (id: string) =>
  BackgroundTaskNotFoundError.make({ id, message: `Background task not found\nNo task has ID ${id}; it may have been cleared.` });

export class BackgroundTaskCapacityError extends Schema.TaggedError<BackgroundTaskCapacityError, { readonly brand: unique symbol }>()(
  "BackgroundTaskCapacityError",
  { limit: Schema.Finite, message: Schema.String },
) {}

export class BackgroundSpawnError extends Schema.TaggedError<BackgroundSpawnError, { readonly brand: unique symbol }>()("BackgroundSpawnError", {
  message: Schema.String,
}) {}

export class BackgroundTerminationError extends Schema.TaggedError<BackgroundTerminationError, { readonly brand: unique symbol }>()(
  "BackgroundTerminationError",
  { id: Schema.String, message: Schema.String },
) {}

export class BackgroundRuntimeClosedError extends Schema.TaggedError<BackgroundRuntimeClosedError, { readonly brand: unique symbol }>()(
  "BackgroundRuntimeClosedError",
  { message: Schema.String },
) {}

export const runtimeClosed = () => BackgroundRuntimeClosedError.make({ message: "Background task runtime is closed." });

export class BackgroundTasksDisabledError extends Schema.TaggedError<BackgroundTasksDisabledError, { readonly brand: unique symbol }>()(
  "BackgroundTasksDisabledError",
  { message: Schema.String },
) {}

export type BackgroundTaskError =
  | InvalidBackgroundCommandError
  | BackgroundCursorAheadError
  | InvalidBackgroundCwdError
  | BackgroundTaskNotFoundError
  | BackgroundTaskCapacityError
  | BackgroundSpawnError
  | BackgroundTerminationError
  | BackgroundRuntimeClosedError
  | BackgroundTasksDisabledError;
