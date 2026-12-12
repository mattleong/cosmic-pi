import { toolArgumentPreparer } from "pi-cosmic-core/tool-arguments";
import { Type, type Static } from "typebox";
import { BACKGROUND_TASK_FIELD_BOUNDS as BOUNDS } from "../task/bounds.ts";
import { BACKGROUND_TASK_ACTIONS, BACKGROUND_TASK_NOTIFY_FILTERS } from "../task/schema.ts";

const text = (maxLength: number, description: string) =>
  Type.Optional(Type.String({ maxLength, description }));
const seconds = (description: string) => Type.Optional(Type.Number({ minimum: 0, description }));
const index = (description: string) => Type.Optional(Type.Integer({ minimum: 0, description }));
const alternative = Type.String({ maxLength: BOUNDS.maxContainsChars });

export const BackgroundTaskParameters = Type.Object({
  action: Type.Enum(BACKGROUND_TASK_ACTIONS, { description: "Background task operation" }),
  command: text(BOUNDS.maxCommandBytes, "Shell command for start, at most 64 KiB of UTF-8"),
  cwd: text(
    BOUNDS.maxCwdChars,
    "Working directory for start, relative to the session cwd by default",
  ),
  name: text(BOUNDS.maxNameChars, "Short optional display name for start"),
  timeoutSeconds: seconds("Runtime limit in seconds for start; omitted means no timeout"),
  notify: Type.Optional(
    Type.Enum(BACKGROUND_TASK_NOTIFY_FILTERS, {
      description:
        'For start: message you when the task finishes ("exit") or only when it fails or times out ("failure"); omitted means no message',
    }),
  ),
  id: text(BOUNDS.maxIdChars, "Task ID for status, logs, wait, or stop"),
  state: Type.Optional(
    Type.Enum(["active", "completed", "all"] as const, { description: "Filter for list" }),
  ),
  until: Type.Optional(
    Type.Enum(["exit", "output"] as const, {
      description:
        'Required for wait. Use "exit" for process completion or "output" for a literal text match.',
    }),
  ),
  contains: Type.Optional(
    Type.Union(
      [alternative, Type.Array(alternative, { maxItems: BOUNDS.maxContainsAlternatives })],
      {
        description: `Literal text required for until="output", or up to ${BOUNDS.maxContainsAlternatives} alternatives to match whichever appears first; invalid for until="exit".`,
      },
    ),
  ),
  afterCursor: index(
    'Read logs or match output after this cursor; invalid for until="exit" and with tailLines.',
  ),
  tailLines: index(
    `Newest lines for logs, capped at ${BOUNDS.maxTailLines}; 0 or omitted means 200; invalid with afterCursor`,
  ),
  waitSeconds: seconds(
    "Long-poll seconds for logs or wait, capped by the maxWaitSeconds setting; wait defaults to that cap",
  ),
  force: Type.Optional(
    Type.Boolean({ description: "Force immediate process-tree termination for stop or stop_all" }),
  ),
});

export type BackgroundTaskToolInput = Static<typeof BackgroundTaskParameters>;

/**
 * Pi `prepareArguments` hook: drops null and blank optional fields and reports invalid ones.
 * Whitespace is literal text to match in `contains`, so only its empty placeholder is dropped.
 */
export const prepareBackgroundTaskArguments = toolArgumentPreparer(
  "background_task",
  BackgroundTaskParameters,
  { keepWhitespace: ["contains"] },
);
