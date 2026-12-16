import * as Effect from "effect/Effect";
import * as Str from "effect/String";
import type { BackendLaunchRequest } from "../backend/model.ts";
import { invalidRequest, type SubagentError, withGuidance, withGuidanceClause } from "./errors.ts";
import { isCleanupOwed, type RunRecord, type StoredRunView } from "./internal.ts";
import { emptyUsage, isTerminalRunState, nextRouteCandidate, type StartSubagentRequest } from "./model.ts";
import { MAX_TASK_CHARS } from "./state.ts";
import { DEFAULT_SUBAGENT_NESTING_POLICY } from "../config/schema.ts";
import { childSystemPrompt } from "./tool-policy.ts";
import { descendantRunIds } from "./tree.ts";
import { formatCount } from "pi-cosmic-core/display";

export interface LaunchPlan {
  readonly request: StartSubagentRequest;
  readonly parentRunId: string;
  readonly cwd: string;
  /** The run's own depth: 1 for a child of the main session. */
  readonly depth: number;
  readonly codexAffinity?: string | undefined;
}

// Follow only an unbroken chain of same-model forks. A fresh or rerouted parent
// starts its own cache lineage, even when an earlier ancestor used Codex.
export const childLineage = (request: StartSubagentRequest, parent: RunRecord | undefined) => {
  const depth = (parent?.view.depth ?? 0) + 1;
  if (request.context !== "fork" || !request.model.startsWith("openai-codex/") || request.model !== request.parentModel) return { depth };
  const inherited = parent?.launch.model === request.model && parent.view.sessionId === request.parentSessionId ? parent.launch.codexAffinity : undefined;
  return { depth, codexAffinity: inherited ?? request.parentSessionId };
};

type LaunchIdentity = Readonly<{ id: string; name: string }>;

export const scriptOriginForStart = (records: ReadonlyMap<string, RunRecord>, request: StartSubagentRequest, scriptedRoot: boolean): boolean =>
  scriptedRoot || (request.parentRunId !== undefined && records.get(request.parentRunId)?.scriptOrigin === true);

// The run carries a read-only prompt and tool set, so a writer it started would change files on
// its behalf.
export const readOnlyParentWriterAdmissionError = () =>
  invalidRequest(
    "read_only_parent_writer_not_supported",
    withGuidanceClause("A read-only run can start only read-only subagents", "report the change that is needed to your parent instead."),
  );

export const scriptedWriterAdmissionError = () =>
  invalidRequest(
    "scripted_subtree_writer_not_supported",
    withGuidance(
      "Agents started by a codemode script can only launch read-only agents.",
      "The main agent can start separate writer work outside this script's agents.",
    ),
  );

export const validateStartRequest = (request: StartSubagentRequest): Effect.Effect<void, SubagentError> => {
  if (!Str.trim(request.task)) return Effect.fail(invalidRequest("task_required", "Subagent task is required."));
  if (request.task.length > MAX_TASK_CHARS)
    return Effect.fail(
      invalidRequest(
        "task_too_large",
        `Subagent task is too large: ${formatCount(request.task.length)} characters, over the ${formatCount(MAX_TASK_CHARS)}-character limit.`,
      ),
    );
  return Effect.void;
};

export const initialRunView = ({ request, parentRunId, cwd, depth }: LaunchPlan, id: string, now: number): StoredRunView => ({
  id,
  task: Str.trim(request.task),
  ...(request.profile && { profile: request.profile }),
  ...(request.agent && { agent: request.agent }),
  ...(request.routeContinuation && { nextCandidate: nextRouteCandidate(request.routeContinuation) }),
  parentRunId,
  depth,
  selection: request.selection ?? { source: "profile-candidate", reason: "Profile route selection.", skippedCandidates: [] },
  ...(request.modelOverride && { modelOverride: request.modelOverride }),
  cwd,
  ...(request.writerWorkspaceMode && { writerWorkspaceMode: request.writerWorkspaceMode }),
  ...(request.workspace && { workspaceId: request.workspace.workspaceId, sourceCwd: request.workspace.sourceCwd }),
  state: "starting",
  context: request.context,
  writeIntent: request.writeIntent,
  openaiFastMode: request.openaiFastMode,
  reportGeneration: 0,
  model: request.model,
  effort: request.effort,
  startedAt: now,
  lastActivityAt: now,
  sessionEvents: [],
  usage: emptyUsage(),
});

export const backendLaunchRequest = ({ request, cwd, depth, codexAffinity }: LaunchPlan, { id, name }: LaunchIdentity): BackendLaunchRequest => {
  const { maxDepth } = request.nestingPolicy ?? DEFAULT_SUBAGENT_NESTING_POLICY;
  const nestingLevels = Math.max(0, maxDepth - depth);
  return {
    runId: id,
    name,
    cwd,
    context: request.context,
    writeIntent: request.writeIntent,
    openaiFastMode: request.openaiFastMode,
    model: request.model,
    effort: request.effort,
    ...(request.runtimeApiKey && { runtimeApiKey: request.runtimeApiKey }),
    activeTools: request.activeTools,
    projectTrusted: request.projectTrusted,
    parentModel: request.parentModel,
    parentSessionId: request.parentSessionId,
    codexAffinity,
    ...(request.parentSessionFile && { parentSessionFile: request.parentSessionFile }),
    ...(request.parentLeafId && { parentLeafId: request.parentLeafId }),
    systemPrompt: childSystemPrompt(request, nestingLevels),
    nestingLevels,
  };
};

export const isEvictionEligible = (records: ReadonlyMap<string, RunRecord>, record: RunRecord): boolean =>
  !isCleanupOwed(record) &&
  (record.reclaimPhase === "pending" || record.reclaimPhase === "reclaimed") &&
  record.process === undefined &&
  descendantRunIds(records, record.view.id).length === 0 &&
  record.completionClaims.size === 0 &&
  record.completionGenerations.size === 0 &&
  isTerminalRunState(record.view.state);
