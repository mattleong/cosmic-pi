import type { OpenAIFastMode } from "pi-better-openai/fast-models";
import type * as Effect from "effect/Effect";
import { clipText } from "pi-cosmic-core/display";
import type * as Redacted from "effect/Redacted";
import type { SubagentError } from "./errors.ts";
import type { ResolvedSubagentContextMode, SubagentEffort, SubagentWriteIntent } from "../domain/routing.ts";
import type { SubagentNestingPolicy, WriterWorkspaceMode } from "../config/schema.ts";
import type { WorkspaceHandle } from "../workspace/model.ts";
import type * as Profiles from "../profiles/model.ts";

export type RuntimeApiKey = Redacted.Redacted;

export const SUBAGENT_RUN_STATES = ["starting", "running", "waiting_for_parent", "paused", "completed", "failed", "stopping", "stopped"] as const;
export type SubagentRunState = (typeof SUBAGENT_RUN_STATES)[number];

export interface SubagentUsage {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly totalTokens: number;
  readonly cost?: number | undefined;
  /** Latest share of the child's context window in use, when the child reports it. */
  readonly contextPercent?: number | undefined;
}

/** A technical fact behind an agent tool's result, such as a started run's ID and route. */
export type SubagentToolActivityFact = Readonly<{ label: string; value: string }>;

/**
 * An owned agent tool's result as the user reads it, written from its display details rather than its model-facing content: a phrased summary, the words it
 * returned, and its technical facts.
 */
export interface SubagentToolActivity {
  /** Such as `started Read tests (explorer)` or `Read tests finished · 23k tokens`. */
  readonly summary: string;
  /** Authored words the call returned, such as a report or a reply, rendered as Markdown. */
  readonly text?: string | undefined;
  readonly facts?: ReadonlyArray<SubagentToolActivityFact> | undefined;
}

export type SubagentSessionEvent =
  | { readonly type: "assistant"; readonly text: string; readonly createdAt: number }
  | {
      readonly type: "tool";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly target?: string | undefined;
      readonly state: "running" | "completed" | "failed";
      readonly startedAt: number;
      readonly endedAt?: number | undefined;
      readonly outputPreview?: string | undefined;
      readonly activity?: SubagentToolActivity | undefined;
      /** The runs an `agent_await` call waits on, so a live row can name them. */
      readonly awaitedRunIds?: ReadonlyArray<string> | undefined;
    }
  | { readonly type: "notice"; readonly kind: "parent" | "progress" | "warning" | "question"; readonly text: string; readonly createdAt: number }
  | {
      readonly type: "notice";
      readonly kind: "message";
      /** `in` for a message this run received, `out` for one it sent. */
      readonly direction: "in" | "out";
      /** The other agent: a run ID or `main`. */
      readonly peer: string;
      readonly text: string;
      readonly createdAt: number;
    };

interface PendingParentQuestion {
  /** Presentation identity allocated once per wait; a transport request ID can be reused. */
  readonly questionId?: string | undefined;
  readonly requestId: string;
  readonly message: string;
}

/** The candidate to suggest once a run failed: only the root's start takes a model. */
export const failedRunNextCandidate = (run: Pick<SubagentRunView, "nextCandidate" | "parentRunId">): SubagentNextCandidate | undefined =>
  run.parentRunId === SUBAGENT_ROOT_RUN_ID ? run.nextCandidate : undefined;

export interface SubagentCleanupDiagnostic {
  readonly phase: "backend-scope" | "process-exit" | "process-group" | "descendant-snapshot" | "descendant-groups" | "writer-lease";
  readonly code?: string | undefined;
  readonly message: string;
}

interface SubagentCleanup {
  readonly disposition: "pending" | "confirmed" | "quarantined";
  readonly recovery?: "stop" | "manual" | undefined;
  readonly diagnostic?: SubagentCleanupDiagnostic | undefined;
}

/**
 * What became of a completed worktree writer's workspace once its cleanup was confirmed. Absent while unknown, including when inspection failed or a run still
 * used the tree.
 */
export type SubagentWorkspaceOutcome =
  | { readonly status: "auto-discarded" | "integrated" | "discarded" }
  | {
      readonly status: "proposal";
      readonly changedFileCount: number;
      /** Writer-created files the proposal cannot carry, such as `.env`; gitignored files don't count. */
      readonly uncapturedFileCount?: number | undefined;
      readonly diffStat?: SubagentWorkspaceDiffStat | undefined;
    };

export const MAX_OUTCOME_DIFFSTAT_FILES = 20;

/** A proposal's changed-line totals and its first changed files' counts. */
export interface SubagentWorkspaceDiffStat {
  readonly addedLines: number;
  readonly deletedLines: number;
  /** At most `MAX_OUTCOME_DIFFSTAT_FILES`; `changedFileCount` counts every file. */
  readonly files: ReadonlyArray<{ readonly path: string; readonly addedLines: number; readonly deletedLines: number; readonly binary?: true | undefined }>;
}

/** A captured report longer than the in-memory cap; `finalText` keeps only its start. */
export type SubagentReportTruncation = Readonly<{ retainedChars: number; originalChars: number; originalLines: number }>;

/** The frozen launch route's candidate after the one a run used, which a failed run's parent may start a new run on, or `none` when the route has no other. */
export type SubagentNextCandidate = Pick<Profiles.ProfileCandidate, "model" | "effort"> | "none";

export const nextRouteCandidate = ({ candidates, selectedCandidateIndex }: Profiles.ProfileRouteContinuation): SubagentNextCandidate => {
  const next = candidates[selectedCandidateIndex + 1];
  return next ? { model: next.model, effort: next.effort } : "none";
};

/** The candidate a frozen route selected, as a next-candidate hint names it. */
export const selectedRouteCandidate = ({ candidates, selectedCandidateIndex }: Profiles.ProfileRouteContinuation): SubagentNextCandidate =>
  nextRouteCandidate({ candidates, selectedCandidateIndex: selectedCandidateIndex - 1 });

/** A completed assignment's report, saved to a private file: the report the parent reads. A failure longer than its preview is saved the same way. */
export interface SubagentReportArchive {
  readonly path: string;
  /** The saved text's size. */
  readonly chars: number;
  readonly lines: number;
  /** False when the report exceeded the archive cap, so the file holds only its start. */
  readonly complete: boolean;
}

/** Launch facts carried unchanged into the run view. */
interface LaunchFacts {
  readonly task: string;
  readonly profile?: Profiles.ProfileId | undefined;
  /** The custom agent launched; `profile` routes it and `profileGuidance` carries its instructions. */
  readonly agent?: string | undefined;
  readonly parentRunId?: string | undefined;
  readonly modelOverride?: Profiles.SubagentModelOverride | undefined;
  readonly cwd: string;
  readonly writerWorkspaceMode?: WriterWorkspaceMode | undefined;
  readonly context: ResolvedSubagentContextMode;
  readonly writeIntent: SubagentWriteIntent;
  readonly openaiFastMode: OpenAIFastMode;
  readonly model: string;
  readonly effort: SubagentEffort;
}

export interface SubagentRunView extends LaunchFacts {
  readonly cleanup?: SubagentCleanup | undefined;
  readonly writerCleanupQuarantined?: boolean | undefined;
  readonly id: string;
  readonly name: string;
  readonly selection: Profiles.SubagentSelectionProvenance;
  readonly depth?: number | undefined;
  readonly directChildCount?: number | undefined;
  readonly descendantCount?: number | undefined;
  /** The frozen launch route's next candidate; absent for a run launched without a route. */
  readonly nextCandidate?: SubagentNextCandidate | undefined;
  readonly workspaceId?: string | undefined;
  readonly workspaceOutcome?: SubagentWorkspaceOutcome | undefined;
  readonly sourceCwd?: string | undefined;
  readonly state: SubagentRunState;
  readonly reportGeneration: number;
  readonly assignmentEpoch: number;
  readonly pid?: number | undefined;
  readonly sessionId?: string | undefined;
  readonly sessionFile?: string | undefined;
  readonly startedAt: number;
  readonly endedAt?: number | undefined;
  readonly lastActivityAt: number;
  readonly currentTool?: string | undefined;
  readonly progress?: string | undefined;
  /** The latest warning from either source. */
  readonly warning?: string | undefined;
  readonly warningSource?: "child" | "system" | undefined;
  /** The latest child warning and the latest system warning, each kept for this assignment. */
  readonly childWarning?: string | undefined;
  readonly systemWarning?: string | undefined;
  /** `systemWarning` without the agent procedure it carries; absent when they match. */
  readonly userSystemWarning?: string | undefined;
  readonly question?: PendingParentQuestion | undefined;
  readonly sessionEvents: ReadonlyArray<SubagentSessionEvent>;
  readonly finalText?: string | undefined;
  readonly finalTextTruncation?: SubagentReportTruncation | undefined;
  readonly reportArchive?: SubagentReportArchive | undefined;
  readonly reportStatus?: "available" | "claimed" | "delivered" | "missing" | undefined;
  readonly error?: string | undefined;
  /** `error` without the agent procedure it carries, for the user's view; absent when they match. */
  readonly userError?: string | undefined;
  /** The saved failure, when `error` is longer than the model-facing preview. */
  readonly errorArchive?: SubagentReportArchive | undefined;
  readonly usage: SubagentUsage;
  readonly toolUses?: number | undefined;
  /** Agent messages this run sent or received; `sessionEvents` keeps only the newest. */
  readonly messageCount?: number | undefined;
  /** What the user told this run directly during its current assignment. */
  readonly userGuidance?: SubagentUserGuidance | undefined;
}

/** A notice's immutable outcome. Routing adds the run's current identity, route hint, and workspace at delivery. */
export interface CompletionGenerationRecord extends Pick<
  SubagentRunView,
  "finalText" | "finalTextTruncation" | "reportArchive" | "error" | "userError" | "errorArchive" | "warning" | "userGuidance"
> {
  readonly generation: number;
  readonly outcome: "completed" | "failed";
  /** Warning without the agent procedure it carries; absent when the copies match. */
  readonly userWarning?: string | undefined;
  /** Times an ancestor run took this report and then failed, paused, or stopped. */
  readonly handOns?: number | undefined;
  /** The run's elapsed milliseconds and usage up to this outcome. */
  readonly duration?: number | undefined;
  readonly usage?: SubagentUsage | undefined;
}

/** The user's own messages to a run: typed into its session or sent from Activity. The run's parent never saw them, so the run's next outcome carries this note. */
export interface SubagentUserGuidance {
  readonly count: number;
  /** The newest message, cut to `MAX_USER_GUIDANCE_CHARS`. */
  readonly latest: string;
}

export const MAX_USER_GUIDANCE_CHARS = 240;

/** `view` with one more message from the user counted and kept as the latest. */
export const withUserGuidance = <View extends Pick<SubagentRunView, "userGuidance">>(view: View, text: string): View => ({
  ...view,
  userGuidance: { count: Math.min(Number.MAX_SAFE_INTEGER, (view.userGuidance?.count ?? 0) + 1), latest: clipText(text, MAX_USER_GUIDANCE_CHARS) },
});

export type SubagentControlExpectation = Pick<SubagentRunView, "assignmentEpoch" | "sessionId" | "state"> & {
  readonly questionRequestId?: string | undefined;
  readonly questionId?: string | undefined;
};

export const captureSubagentControlExpectation = (run: SubagentRunView): SubagentControlExpectation => ({
  assignmentEpoch: run.assignmentEpoch,
  sessionId: run.sessionId,
  state: run.state,
  questionRequestId: run.question?.requestId,
  questionId: run.question?.questionId,
});

/** A parent message answers the target's pending question, or otherwise steers its turn. */
export type SubagentSendDelivery = "answered" | "guided";

export type SubagentSendOutcome = Readonly<{ delivery: SubagentSendDelivery; run: SubagentRunView }>;

export const SUBAGENT_ROOT_RUN_ID = "root";

export interface SubagentProjection {
  readonly revision: number;
  readonly runs: ReadonlyArray<SubagentRunView>;
  /** Every run this session started, including runs already evicted from `runs`. */
  readonly sessionUsage?: SubagentUsage | undefined;
}

export const FAILED_START_CLEANUP_DISPOSITIONS = ["pending", "confirmed", "quarantined"] as const;
type FailedStartCleanupDisposition = (typeof FAILED_START_CLEANUP_DISPOSITIONS)[number];

/** A run that failed during its start after admission, as the start call reports it. */
export interface FailedStartRecovery {
  readonly runId: string;
  readonly cleanupDisposition: FailedStartCleanupDisposition;
  readonly nextCandidate?: SubagentNextCandidate;
  /** The whole failure, saved when it is longer than its preview. */
  readonly failureFile?: SubagentReportArchive;
  /** The run's latest child and system warnings, folded as its notice would carry them. */
  readonly warning?: string;
  /** `warning` without the agent procedure it carries; absent when they match. */
  readonly userWarning?: string;
}

/** Native facts captured by the immediate Pi parent, never launch authority or credentials. */
export interface SubagentParentContext {
  readonly sessionId: string;
  readonly sessionFile?: string | undefined;
  readonly leafId?: string | undefined;
  readonly model?: string | undefined;
  readonly effort: SubagentEffort;
  readonly contextTokens?: number | undefined;
}

export type SubagentLaunchParent = Readonly<{ cwd: string; parentContext: SubagentParentContext }>;

export interface StartSubagentRequest extends LaunchFacts {
  readonly name?: string | undefined;
  readonly nestingPolicy?: SubagentNestingPolicy | undefined;
  readonly profileGuidance?: string | undefined;
  readonly selection?: Profiles.SubagentSelectionProvenance | undefined;
  readonly routeContinuation?: Profiles.ProfileRouteContinuation | undefined;
  /** Present only on profile-routed launches; a model override never falls back. */
  readonly routeFallback?: RouteFallback | undefined;
  readonly workspace?: WorkspaceHandle | undefined;
  readonly writerWorkspaceModeOverride?: WriterWorkspaceMode | undefined;
  readonly effortWasExplicit: boolean;
  readonly runtimeApiKey?: RuntimeApiKey | undefined;
  readonly activeTools: ReadonlyArray<string>;
  readonly projectTrusted: boolean;
  readonly parentModel?: string | undefined;
  readonly parentSessionId: string;
  readonly parentSessionFile?: string | undefined;
  readonly parentLeafId?: string | undefined;
}

/** The launch facts that change with the route candidate a start runs on. */
export type StartCandidate = Pick<
  StartSubagentRequest,
  "model" | "effort" | "effortWasExplicit" | "context" | "writeIntent" | "openaiFastMode" | "runtimeApiKey" | "activeTools"
> & { readonly selection: Profiles.SubagentSelectionProvenance; readonly routeContinuation: Profiles.ProfileRouteContinuation };

/** The request on another route candidate; nothing the previous candidate resolved carries over. */
export const onStartCandidate = (request: StartSubagentRequest, candidate: StartCandidate): StartSubagentRequest => {
  const { runtimeApiKey: _runtimeApiKey, ...shared } = request;
  return { ...shared, ...candidate };
};

export interface RouteFallbackRequest {
  /** The selection of the candidate the launch moves past. */
  readonly selection: Profiles.SubagentSelectionProvenance;
  /** That candidate, as the launch passed it over. */
  readonly failed: Profiles.SkippedProfileCandidate;
}

interface RouteFallbackStep {
  /** Every candidate passed over so far in route order, the failed one included. */
  readonly skippedCandidates: ReadonlyArray<Profiles.SkippedProfileCandidate>;
  /** The next candidate that passed planning and preflight; absent once the route is exhausted. */
  readonly next?: StartCandidate | undefined;
}

/** Resolves the route candidate after one whose startup failed before its task was issued, from the launch's frozen plan. */
export type RouteFallback = (request: RouteFallbackRequest) => Effect.Effect<RouteFallbackStep, SubagentError>;

export const isParentActionRequiredRun = (
  run: Pick<SubagentRunView, "state" | "cleanup" | "writerCleanupQuarantined"> & { readonly question?: unknown },
): boolean =>
  run.cleanup?.disposition === "quarantined" ||
  run.writerCleanupQuarantined === true ||
  (run.state === "waiting_for_parent" && run.question !== undefined) ||
  run.state === "paused";

const TERMINAL_RUN_STATES: ReadonlySet<SubagentRunState> = new Set(["completed", "failed", "stopped"]);

export const isTerminalRunState = (state: SubagentRunState): boolean => TERMINAL_RUN_STATES.has(state);

export const isActiveRunState = (state: SubagentRunState): boolean => !isTerminalRunState(state);

/** A run in one of these states may resume when its backend kept continuation state. */
export const isResumableRunState = (state: SubagentRunState): boolean => state === "paused" || isTerminalRunState(state);

export const emptyUsage = (): SubagentUsage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 });
