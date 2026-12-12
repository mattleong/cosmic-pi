import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Fn from "effect/Function";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { clipText, countLabel } from "pi-cosmic-core/display";
import { sanitizeTerminalLine } from "pi-cosmic-core/security";
import { checkToolArguments } from "pi-cosmic-core/tool-arguments";
import {
  invalidRequest,
  subagentErrorCode,
  userFailureText,
  withGuidance,
  withGuidanceClause,
  type GuidedText,
  type SubagentError,
} from "../run/errors.ts";
import { getFailedStartRecovery } from "../run/launch.ts";
import { failureFileText, MAX_NAME_CHARS } from "../run/state.ts";
import { SubagentService, type SubagentServiceContract } from "../run/service.ts";
import { SUBAGENT_ROOT_RUN_ID } from "../run/model.ts";
import type { WorkspacePrepared, WorkspaceReview } from "../run/workspace-review.ts";
import type { WorkspaceReviseOptions } from "../run/workspace-launch.ts";
import type { WorkspaceApplyResult } from "../run/workspace-apply.ts";
import { UnavailableWorkspaceArtifactSchema, WorkspaceRecordSchema } from "../workspace/model.ts";
import {
  MAX_WORKSPACE_CWD_CHARS,
  MAX_WORKSPACE_LIST_ENTRIES,
  type WorkspaceToolDetails,
  type WorkspaceWarning,
} from "./details-schema.ts";
import { MAX_PROTOCOL_ID_CHARS } from "../run/limits.ts";
import { joinLines } from "./text-fragments.ts";
import { failedStartRecoveryAction } from "./format.ts";
import {
  WorkspaceParameters,
  workspaceOperationError,
  type SubagentWorkspaceInput,
} from "./schema.ts";

const result = (
  text: string,
  details: Omit<WorkspaceToolDetails, "version" | "action">,
  warnings: readonly GuidedWarning[] = [],
): AgentToolResult<WorkspaceToolDetails> => ({
  content: [
    {
      type: "text",
      text: joinLines(
        text,
        ...Arr.map(warnings, (warning) => `Warning: ${warning.detail.message}`),
      ),
    },
  ],
  details: {
    version: 1,
    action: "workspace",
    displayContent: { offset: 0, length: 0 },
    ...details,
    ...(warnings.length > 0 && {
      warnings: Arr.map(warnings, ({ detail, ...warning }) => ({
        ...warning,
        detail: detail.userMessage,
      })),
    }),
  },
});

const displaySpan = (heading: string, body: string) => ({
  offset: heading.length + 1,
  length: body.length,
});

const MAX_LISTED_PATHS = 8;

const fileName = (name: string) =>
  clipText(
    sanitizeTerminalLine(Fn.pipe(name, Str.replace(/\/+$/u, ""), Str.split("/")).pop() ?? ""),
    40,
  ) || "A file";

const listedPaths = (paths: ReadonlyArray<string>) => {
  const listed = Fn.pipe(
    paths.slice(0, MAX_LISTED_PATHS),
    Arr.map((name) => JSON.stringify(clipText(name, 256))),
    Arr.join(", "),
  );
  const more =
    paths.length > MAX_LISTED_PATHS ? ` and ${paths.length - MAX_LISTED_PATHS} more` : "";
  return `${listed}${more}`;
};

/** A warning whose model copy adds the agent's next step; its details keep the user copy. */
interface GuidedWarning extends Omit<WorkspaceWarning, "detail"> {
  readonly detail: GuidedText;
}

function integrationWarnings(outcome: WorkspaceApplyResult): GuidedWarning[] {
  const warnings: GuidedWarning[] = [];
  const worker = JSON.stringify(outcome.workerRoot);
  const drifted = outcome.untouchedDriftPaths;
  if (drifted.length > 0) {
    const onlyPath = drifted.length === 1 ? drifted[0] : undefined;
    warnings.push({
      code: "untested-parent-changes",
      message:
        onlyPath !== undefined
          ? `${fileName(onlyPath)} changed in the parent after testing`
          : `${countLabel(drifted.length, "parent file")} changed after testing`,
      detail: withGuidanceClause(
        `The integration published only the proposal's own changes and kept these parent edits, which it doesn't touch, as they are: ${listedPaths(drifted)}. They changed after the combined tree was prepared, so tests run there didn't include them`,
        "rerun relevant tests in the parent checkout.",
      ),
    });
  }
  if (outcome.treeRemovalFailed)
    warnings.push({
      code: "workspace-trees-remain",
      message: "The proposal's working copies couldn't be deleted",
      detail: withGuidance(
        `The integration committed, but removing the worktree's worker and test trees failed; the worker tree at ${worker} and any test trees beside it remain on disk.`,
        "Discard this worktree to retry the removal.",
      ),
    });
  if (outcome.leaseReleaseUnconfirmed)
    warnings.push({
      code: "integration-lease-unconfirmed",
      message: "The source checkout lock wasn't released; new writers are blocked",
      detail: withGuidanceClause(
        "The integration committed, but releasing its source writer lease could not be confirmed. This session refuses writer starts and further integrations (workspace_integration_quarantined) until Pi restarts. After a restart the source lease may report recovery-required",
        "recover it only after confirming no Pi session or writer still uses this checkout.",
      ),
    });
  return warnings;
}

function leftOutWarnings(credentials: ReadonlyArray<string>): GuidedWarning[] {
  if (credentials.length === 0) return [];
  return [
    {
      code: "credential-files-left-out",
      message:
        credentials.length === 1
          ? "A credential file the worker created was left out"
          : `${countLabel(credentials.length, "credential file")} the worker created were left out`,
      detail: withGuidance(
        `Proposals leave out worker-created files with credential names that aren't source code (such as .env, .npmrc, keys, and credentials or secrets files), so local secrets never reach the parent checkout: ${listedPaths(credentials)}.`,
        "Create them in the parent checkout yourself if the change needs them.",
      ),
    },
  ];
}

const WorkspaceMetadataSchema = Schema.Struct({
  workspaceId: Schema.String,
  ownerId: Schema.String,
  status: WorkspaceRecordSchema.fields.status,
  cwd: Schema.String,
  sourceCwd: Schema.String,
  revisionId: Schema.optional(Schema.String),
  preparationId: Schema.optional(Schema.String),
  /** Set on another session's workspace once that session ended. */
  orphan: Schema.optional(Schema.Literals(["adoptable", "discard-only"])),
});
const encodeWorkspaceMetadata = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Union([WorkspaceMetadataSchema, UnavailableWorkspaceArtifactSchema]),
  ),
);

const ORPHAN_GUIDANCE =
  "orphan=adoptable entries belong to ended sessions: review, prepare, apply, or revise takes one over. orphan=discard-only entries were left mid-integration and can only be discarded, which rolls back the interrupted integration.";

// Model-facing list output; entries beyond it are counted, not shown.
const MAX_LIST_CHARS = 32_000;

const executeWorkspaceList = Effect.fn("SubagentTools.workspaceList")(function* (
  service: SubagentServiceContract,
  callerRunId: string,
) {
  const listing = yield* service.workspaceList(callerRunId);
  const entries = Fn.pipe(
    [
      ...Arr.map(listing.records, (record) => ({
        workspaceId: record.handle.workspaceId,
        ownerId: record.handle.ownerId,
        status: record.status,
        cwd: record.handle.cwd,
        sourceCwd: record.handle.sourceCwd,
        ...(record.revision && { revisionId: record.revision.revisionId }),
        ...(record.preparation && { preparationId: record.preparation.preparationId }),
        ...(listing.orphans?.has(record.handle.workspaceId) && {
          orphan: listing.orphans.get(record.handle.workspaceId),
        }),
      })),
      ...listing.unavailable,
    ],
    Arr.sortWith(
      (entry) => entry.workspaceId,
      (left: string, right: string) => Fn.pipe(left, Str.localeCompare(right)),
    ),
  );
  const lines: string[] = [];
  let chars = 0;
  for (const entry of entries) {
    const line = yield* encodeWorkspaceMetadata(entry).pipe(
      Effect.mapError(() =>
        invalidRequest(
          "workspace_metadata_invalid",
          "Worktree metadata could not be encoded safely; inspect private worktree state manually.",
        ),
      ),
    );
    if (line.length > MAX_LIST_CHARS)
      return yield* invalidRequest(
        "workspace_metadata_too_large",
        "Worktree metadata exceeds the safe output bound; inspect private worktree state manually.",
      );
    if (chars + line.length > MAX_LIST_CHARS) break;
    chars += line.length;
    lines.push(line);
  }
  const omitted = entries.length - lines.length;
  const adoptableCount = Arr.countBy(
    [...(listing.orphans?.values() ?? [])],
    (disposition) => disposition === "adoptable",
  );
  // The expansion's details list what the model's output listed, up to their own bound.
  const shown = entries.slice(0, Math.min(lines.length, MAX_WORKSPACE_LIST_ENTRIES));
  const listed = Arr.map(shown, (entry) => ({
    workspaceId: clipText(entry.workspaceId, MAX_PROTOCOL_ID_CHARS),
    status: entry.status,
    ...("revisionId" in entry &&
      entry.revisionId !== undefined && {
        revisionId: clipText(entry.revisionId, MAX_PROTOCOL_ID_CHARS),
      }),
    ...("sourceCwd" in entry &&
      entry.sourceCwd.length <= MAX_WORKSPACE_CWD_CHARS && { sourceCwd: entry.sourceCwd }),
    ...("orphan" in entry && entry.orphan !== undefined && { orphan: entry.orphan }),
  }));
  return result(
    joinLines(
      ...lines,
      listing.unavailable.length > 0 &&
        "Incomplete worktree metadata: some recovery records are missing, invalid, or unreadable. Their ownership, source identity, and cleanup are unknown; manual recovery is required.",
      omitted === 0
        ? "End of worktree list."
        : `${countLabel(omitted, "more worktree")} didn't fit the output and ${omitted === 1 ? "was" : "were"} left out.`,
      listing.orphans !== undefined && listing.orphans.size > 0 && ORPHAN_GUIDANCE,
    ),
    {
      operation: "list",
      workspaceCount: entries.length,
      ...(adoptableCount > 0 && { adoptableCount }),
      unavailableCount: listing.unavailable.length,
      listedCount: lines.length,
      ...(listed.length > 0 && { entries: listed }),
    },
  );
});

type WorkspaceReceipt = Pick<WorkspaceToolDetails, "operation" | "writerName"> & {
  readonly workspaceId: string;
};

const reviewResult = (receipt: WorkspaceReceipt, review: WorkspaceReview) => {
  const { workspaceId } = receipt;
  const prefix = joinLines(
    `Worktree ${workspaceId}; immutable revision ${review.revisionId}.`,
    `Review characters ${review.offset}..${review.offset + review.text.length} of ${review.totalChars}: a summary of changed files and line counts, then the diff.`,
    review.nextOffset !== undefined
      ? `More pages: review workspaceId=${workspaceId} offset=${review.nextOffset}.`
      : "End of review. Apply it, or prepare it and test in the returned cwd first.",
    "BEGIN IMMUTABLE REVIEW PAGE",
  );
  return result(Arr.join([prefix, review.text, "END IMMUTABLE REVIEW PAGE"], "\n"), {
    ...receipt,
    revisionId: review.revisionId,
    offset: review.offset,
    totalChars: review.totalChars,
    displayContent: displaySpan(prefix, review.text),
    ...(review.nextOffset !== undefined && { nextOffset: review.nextOffset }),
  });
};

const prepareResult = (receipt: WorkspaceReceipt, preparation: WorkspacePrepared) => {
  const { workspaceId } = receipt;
  const { revisionId, preparationId, cwd } = preparation;
  const prefix = `Prepared revision ${revisionId}; preparationId=${preparationId}.`;
  const cwdLine = `Combined test cwd: ${cwd}`;
  return result(
    joinLines(
      prefix,
      cwdLine,
      `Run relevant tests in this cwd, which combines the proposal with your current edits; don't edit it. Then apply workspaceId=${workspaceId}, which integrates this preparation.`,
    ),
    {
      ...receipt,
      revisionId,
      preparationId,
      ...(cwd.length <= MAX_WORKSPACE_CWD_CHARS
        ? { preparedCwd: cwd }
        : { displayContent: displaySpan(prefix, cwdLine) }),
    },
    leftOutWarnings(preparation.leftOutPaths),
  );
};

const APPLY_TESTING_LINES = {
  "parent-tested":
    "Tested by you: apply integrated the preparation you tested in its combined cwd.",
  untested:
    "Untested: apply prepared and integrated in one call, so nothing ran against the combined tree.",
} as const;

const applyResult = (receipt: WorkspaceReceipt, applied: WorkspaceApplyResult) => {
  const { revisionId, preparationId, changedPathCount, changedPaths, testing, preparedCwd } =
    applied;
  const ids = `worktree ${receipt.workspaceId}, revision ${revisionId}, preparationId=${preparationId}`;
  const missing = changedPathCount - changedPaths.length;
  const files = changedPaths.length > 0 ? listedPaths(changedPaths) : "none listed";
  const changed = `Changed files (${changedPathCount}): ${files}${missing > 0 ? ` (${missing} not listed)` : ""}`;
  const warnings = [...integrationWarnings(applied), ...leftOutWarnings(applied.leftOutPaths)];
  const heading = joinLines(
    `Applied ${ids} as uncommitted parent edits. The parent index was preserved. Do not stage or commit unless the user asks.`,
    APPLY_TESTING_LINES[testing],
  );
  return result(
    joinLines(heading, changed),
    {
      ...receipt,
      revisionId,
      preparationId,
      changedPathCount,
      testing,
      ...(preparedCwd.length <= MAX_WORKSPACE_CWD_CHARS && { preparedCwd }),
      displayContent: displaySpan(heading, changed),
    },
    warnings,
  );
};

/**
 * A revision whose successor was admitted and then failed during startup. Its call holds the
 * successor's outcome from a notice, so the failure names the run, its saved failure, and its
 * warning, after a first line without IDs.
 */
const successorStartFailure = (error: SubagentError): Effect.Effect<never, SubagentError> => {
  const admitted = getFailedStartRecovery(error);
  if (!admitted) return Effect.fail(error);
  const runId = sanitizeTerminalLine(admitted.runId);
  const next =
    admitted.cleanupDisposition === "quarantined"
      ? failedStartRecoveryAction(admitted)
      : `Review the failure with agent_read ${runId}, then revise again, or apply or discard the worktree.`;
  const lines = (failure: string, warning: string | undefined) =>
    joinLines(
      `The revision's writer failed during startup: ${failure}`,
      `Successor runId=${runId} was admitted before it failed.`,
      admitted.failureFile && failureFileText(admitted.failureFile),
      warning && `Warning: ${warning}`,
    );
  const text = withGuidance(
    {
      message: lines(error.message, admitted.warning),
      userMessage: lines(userFailureText(error), admitted.userWarning ?? admitted.warning),
    },
    `Next: ${next}`,
    "\n",
  );
  return Effect.fail(invalidRequest(subagentErrorCode(error), text));
};

// The newest run on the workspace names it: a revision's successor replaces its predecessor.
const workspaceWriterName = (service: SubagentServiceContract, workspaceId: string) =>
  service.projection.pipe(
    Effect.map((projection) =>
      Option.getOrUndefined(
        Option.map(
          Arr.findLast(projection.runs, (run) => run.workspaceId === workspaceId),
          (run) => clipText(sanitizeTerminalLine(run.name), MAX_NAME_CHARS),
        ),
      ),
    ),
  );

/**
 * `resolveLaunch` resolves an adopted workspace's recorded launch for its first revision; the
 * host supplies it with its profiles and parent context.
 */
export const executeWorkspaceAction = Effect.fn("SubagentTools.workspace")(function* (
  operation: SubagentWorkspaceInput,
  callerRunId: string = SUBAGENT_ROOT_RUN_ID,
  resolveLaunch?: WorkspaceReviseOptions["resolveLaunch"],
) {
  const error = checkToolArguments(WorkspaceParameters, operation)
    ? workspaceOperationError(operation)
    : "Worktree arguments failed strict validation.";
  if (error !== undefined) return yield* invalidRequest("workspace_input_invalid", error);
  const service = yield* SubagentService;
  const workspaceId = operation.workspaceId ?? "";
  const writerName = workspaceId ? yield* workspaceWriterName(service, workspaceId) : undefined;
  const receipt = { operation: operation.action, workspaceId, ...(writerName && { writerName }) };
  const { revisionId } = operation;
  switch (operation.action) {
    case "list":
      return yield* executeWorkspaceList(service, callerRunId);
    case "review":
      return reviewResult(
        receipt,
        yield* service.workspaceReview(
          workspaceId,
          { ...(revisionId !== undefined && { revisionId }), offset: operation.offset ?? 0 },
          callerRunId,
        ),
      );
    case "prepare":
      return prepareResult(
        receipt,
        yield* service.workspacePrepare(workspaceId, revisionId ?? "", callerRunId),
      );
    case "apply":
      return applyResult(
        receipt,
        yield* service.workspaceApply(workspaceId, { revisionId }, callerRunId),
      );
    case "discard":
      yield* service.workspaceDiscard(workspaceId, callerRunId);
      return result("Discarded the worktree proposal; parent files were not changed.", receipt);
    case "revise": {
      // A successor that fails during startup is this call's failure, so no notice repeats it.
      const revised = yield* service.withStartFailureHold((starts) =>
        starts
          .workspaceRevise(workspaceId, operation.message ?? "", callerRunId, {
            rebase: operation.rebase,
            resolveLaunch,
          })
          .pipe(Effect.result),
      );
      if (Result.isFailure(revised)) return yield* successorStartFailure(revised.failure);
      const { run, rebase } = revised.success;
      const conflicts = rebase?.conflictedPaths ?? [];
      const rebased =
        rebase &&
        (conflicts.length === 0
          ? "Rebased: the writer's tree was rebuilt from your current files, and its changes reapplied cleanly."
          : `Rebased: the writer's tree was rebuilt from your current files, and its changes were reapplied with ${countLabel(conflicts.length, "conflicted file")} the successor was told to resolve first: ${listedPaths(conflicts)}.`);
      return result(
        joinLines(
          `Revision requested; successor runId=${run.id}. Await it, then apply or review its new revision; earlier review and preparation no longer apply.`,
          rebased,
        ),
        {
          ...receipt,
          successorRunId: run.id,
          ...(rebase && { rebased: true, conflictCount: conflicts.length }),
        },
      );
    }
  }
  return Fn.absurd<never>(operation.action);
});
