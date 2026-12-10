import * as Schema from "effect/Schema";
import { createBoundedCompactIssuesSchema } from "pi-code-previews";
import { SUBAGENT_EFFORTS } from "../domain/routing.ts";
import {
  CUSTOM_AGENT_SCOPES,
  MAX_CUSTOM_AGENT_DESCRIPTION_CHARS,
  MAX_CUSTOM_AGENT_NAME_CHARS,
  MAX_CUSTOM_AGENTS,
  MAX_RESOLVED_CUSTOM_AGENTS,
} from "../profiles/agents.ts";
import {
  MAX_PROFILE_CANDIDATES,
  MAX_PROFILE_MODEL_SELECTOR_CHARS,
  OpenAIFastModeSchema,
  PROFILE_CANDIDATE_CONTEXTS,
  PROFILE_CANDIDATE_EFFORTS,
  PROFILE_CANDIDATE_WRITE_INTENTS,
  PROFILE_IDS,
  PROFILE_ROUTE_SOURCES,
  profileCandidateValidationIssues,
  type ProfileCandidate,
} from "../profiles/model.ts";
import {
  MAX_OUTCOME_FILE_PATH_CHARS,
  MAX_PROTOCOL_ID_CHARS,
  MAX_START_BATCH,
  MAX_TARGET_RUNS,
} from "../run/limits.ts";
import {
  MAX_OUTCOME_DIFFSTAT_FILES,
  FAILED_START_CLEANUP_DISPOSITIONS,
  SUBAGENT_RUN_STATES,
} from "../run/model.ts";
import { MAX_ERROR_CHARS, MAX_FINAL_TEXT_CHARS, MAX_NAME_CHARS } from "../run/state.ts";
import { WriterWorkspaceModeSchema } from "../config/schema.ts";
import { AWAIT_UNTIL, WORKSPACE_ACTIONS } from "./schema.ts";

export const SUBAGENT_CARD_DETAILS_VERSION = 2;
export const MAX_CARD_MODEL_CHARS = 512;
export const MAX_CARD_PROVENANCE_CHARS = 1_024;
export const MAX_CARD_QUESTION_CHARS = 2_048;
export const MAX_CARD_SKIPS = 8;

export const MAX_PROFILE_DESCRIPTION_CHARS = 512;
export const MAX_PROFILE_CANDIDATE_REASON_CHARS = 1_024;
export const MAX_PROFILE_CHARS = 64;
export const MAX_ACTION_FAILURE_ID_CHARS = 128;
export const MAX_ACTION_FAILURE_CODE_CHARS = 64;
export const MAX_ACTION_FAILURE_MESSAGE_CHARS = 256;
export const MAX_FAILURE_CODE_CHARS = 128;
export const MAX_FAILURE_MESSAGE_CHARS = 512;
export const MAX_CURRENT_TOOL_CHARS = 256;
export const MAX_PROGRESS_CHARS = 512;
export const MAX_WARNING_CHARS = 512;
export const MAX_CARD_PATH_CHARS = 4_096;

export const NonEmptyText = (maximum: number) =>
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(maximum));
const nonNegativeNumber = Schema.Number.check(
  Schema.isFinite(),
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
);
const nonNegativeInteger = nonNegativeNumber.check(Schema.isInt());
const boundedArray = <S extends Schema.Constraint>(schema: S, maximum: number) =>
  Schema.Array(schema).check(Schema.isMaxLength(maximum));

const MAX_WORKSPACE_WARNINGS = 6;
const MAX_WORKSPACE_WARNING_DETAIL_CHARS = 4_096;
const WorkspaceWarningSchema = Schema.Struct({
  code: NonEmptyText(MAX_FAILURE_CODE_CHARS),
  message: NonEmptyText(MAX_WARNING_CHARS),
  detail: NonEmptyText(MAX_WORKSPACE_WARNING_DETAIL_CHARS),
});
export type WorkspaceWarning = typeof WorkspaceWarningSchema.Type;

export const MAX_WORKSPACE_LIST_ENTRIES = 32;
export const MAX_WORKSPACE_CWD_CHARS = 1_024;
/** A listed worktree's identity and state, shown among a list's expanded details. */
const WorkspaceListEntrySchema = Schema.Struct({
  workspaceId: NonEmptyText(MAX_PROTOCOL_ID_CHARS),
  status: NonEmptyText(32),
  revisionId: Schema.optionalKey(NonEmptyText(MAX_PROTOCOL_ID_CHARS)),
  sourceCwd: Schema.optionalKey(NonEmptyText(MAX_WORKSPACE_CWD_CHARS)),
  orphan: Schema.optionalKey(Schema.Literals(["adoptable", "discard-only"])),
});

/**
 * `parent-tested`: apply integrated the parent's own prepared pair. `untested`: apply prepared and
 * integrated in one call, testing nothing.
 */
const WORKSPACE_APPLY_TESTING = ["parent-tested", "untested"] as const;

export const WorkspaceToolDetailsSchema = Schema.Struct({
  version: Schema.Literal(1),
  action: Schema.Literal("workspace"),
  operation: Schema.Literals(WORKSPACE_ACTIONS),
  workspaceId: Schema.optionalKey(NonEmptyText(MAX_PROTOCOL_ID_CHARS)),
  /** The display name of the latest writer run that owns the workspace, for the heading. */
  writerName: Schema.optionalKey(NonEmptyText(MAX_NAME_CHARS)),
  revisionId: Schema.optionalKey(NonEmptyText(MAX_PROTOCOL_ID_CHARS)),
  preparationId: Schema.optionalKey(NonEmptyText(MAX_PROTOCOL_ID_CHARS)),
  offset: Schema.optionalKey(nonNegativeInteger),
  totalChars: Schema.optionalKey(nonNegativeInteger),
  nextOffset: Schema.optionalKey(nonNegativeInteger),
  workspaceCount: Schema.optionalKey(nonNegativeInteger),
  unavailableCount: Schema.optionalKey(nonNegativeInteger),
  listedCount: Schema.optionalKey(nonNegativeInteger),
  /** Listed workspaces of sessions that have ended which the root may adopt. */
  adoptableCount: Schema.optionalKey(nonNegativeInteger),
  entries: Schema.optionalKey(boundedArray(WorkspaceListEntrySchema, MAX_WORKSPACE_LIST_ENTRIES)),
  changedPathCount: Schema.optionalKey(nonNegativeInteger),
  testing: Schema.optionalKey(Schema.Literals(WORKSPACE_APPLY_TESTING)),
  preparedCwd: Schema.optionalKey(NonEmptyText(1_024)),
  successorRunId: Schema.optionalKey(NonEmptyText(MAX_PROTOCOL_ID_CHARS)),
  /** A rebasing revise rebuilt the successor's tree; `conflictCount` files kept conflicts. */
  rebased: Schema.optionalKey(Schema.Boolean),
  conflictCount: Schema.optionalKey(nonNegativeInteger),
  warnings: Schema.optionalKey(boundedArray(WorkspaceWarningSchema, MAX_WORKSPACE_WARNINGS)),
  displayContent: Schema.optionalKey(
    Schema.Struct({
      offset: nonNegativeInteger,
      length: nonNegativeInteger,
    }),
  ),
});
export type WorkspaceToolDetails = typeof WorkspaceToolDetailsSchema.Type;

export const EffortSchema = Schema.Literals(SUBAGENT_EFFORTS);
export const CandidateEffortSchema = Schema.Literals(PROFILE_CANDIDATE_EFFORTS);
export const ContextSchema = Schema.Literals(PROFILE_CANDIDATE_CONTEXTS);
export const WriteIntentSchema = Schema.Literals(PROFILE_CANDIDATE_WRITE_INTENTS);
export const ProfileIdSchema = Schema.Literals(PROFILE_IDS);
export const AgentNameSchema = NonEmptyText(MAX_CUSTOM_AGENT_NAME_CHARS);
/** Each document fails at most every entry and its whole `agents` object closed. */
export const MAX_INVALID_AGENT_ENTRIES = CUSTOM_AGENT_SCOPES.length * (MAX_CUSTOM_AGENTS + 1);
export const InvalidAgentCardSchema = Schema.Struct({
  scope: Schema.Literals(CUSTOM_AGENT_SCOPES),
  name: Schema.optionalKey(AgentNameSchema),
});
const ProfileSourceSchema = Schema.Literals(PROFILE_ROUTE_SOURCES);

const UsageSchema = Schema.Struct({
  input: nonNegativeNumber,
  output: nonNegativeNumber,
  cacheRead: nonNegativeNumber,
  cacheWrite: nonNegativeNumber,
  totalTokens: nonNegativeNumber,
  cost: Schema.optionalKey(nonNegativeNumber),
});

const SkippedCandidateRouteSchema = Schema.Struct({
  model: NonEmptyText(MAX_CARD_MODEL_CHARS),
  effort: CandidateEffortSchema,
});

/** The requested per-launch model override; the actual route stays in the card's route fields. */
export const ModelOverrideCardSchema = Schema.Struct({
  model: NonEmptyText(MAX_CARD_MODEL_CHARS),
  effort: Schema.optionalKey(CandidateEffortSchema),
});
export type ModelOverrideCard = typeof ModelOverrideCardSchema.Type;

const SkippedCandidateSchema = Schema.Struct({
  candidate: SkippedCandidateRouteSchema,
  code: NonEmptyText(MAX_FAILURE_CODE_CHARS),
  reason: NonEmptyText(MAX_CARD_PROVENANCE_CHARS),
});

const SelectionSchema = Schema.Struct({
  source: Schema.Literals(["profile-candidate", "profile-parent-candidate"] as const),
  candidateIndex: Schema.optionalKey(nonNegativeInteger),
  reason: NonEmptyText(MAX_CARD_PROVENANCE_CHARS),
  skippedCandidates: boundedArray(SkippedCandidateSchema, MAX_CARD_SKIPS),
  warning: Schema.optionalKey(NonEmptyText(MAX_CARD_PROVENANCE_CHARS)),
});

export const MAX_CLEANUP_DIAGNOSTIC_MESSAGE_CHARS = 1_024;
export const MAX_CLEANUP_DIAGNOSTIC_CODE_CHARS = 80;
export const RunCleanupSchema = Schema.Struct({
  disposition: Schema.Literals(["pending", "confirmed", "quarantined"]),
  recovery: Schema.optionalKey(Schema.Literals(["stop", "manual"])),
  diagnostic: Schema.optionalKey(
    Schema.Struct({
      phase: Schema.Literals([
        "backend-scope",
        "process-exit",
        "process-group",
        "descendant-snapshot",
        "descendant-groups",
        "writer-lease",
      ]),
      code: Schema.optionalKey(NonEmptyText(MAX_CLEANUP_DIAGNOSTIC_CODE_CHARS)),
      message: NonEmptyText(MAX_CLEANUP_DIAGNOSTIC_MESSAGE_CHARS),
    }),
  ),
});

const WorkspaceCardFields = {
  writerWorkspaceMode: Schema.optionalKey(WriterWorkspaceModeSchema),
  workspaceId: Schema.optionalKey(NonEmptyText(MAX_PROTOCOL_ID_CHARS)),
  cwd: Schema.optionalKey(NonEmptyText(1_024)),
  sourceCwd: Schema.optionalKey(NonEmptyText(1_024)),
};

export const MAX_CARD_DIFFSTAT_PATH_CHARS = 256;
const WorkspaceDiffStatCardSchema = Schema.Struct({
  addedLines: nonNegativeInteger,
  deletedLines: nonNegativeInteger,
  files: boundedArray(
    Schema.Struct({
      path: NonEmptyText(MAX_CARD_DIFFSTAT_PATH_CHARS),
      addedLines: nonNegativeInteger,
      deletedLines: nonNegativeInteger,
      binary: Schema.optionalKey(Schema.Literal(true)),
    }),
    MAX_OUTCOME_DIFFSTAT_FILES,
  ),
});

export type WorkspaceDiffStatCard = typeof WorkspaceDiffStatCardSchema.Type;

const WorkspaceOutcomeCardSchema = Schema.Union([
  Schema.Struct({ status: Schema.Literals(["auto-discarded", "integrated", "discarded"]) }),
  Schema.Struct({
    status: Schema.Literal("proposal"),
    changedFileCount: nonNegativeInteger,
    uncapturedFileCount: Schema.optionalKey(nonNegativeInteger),
    diffStat: Schema.optionalKey(WorkspaceDiffStatCardSchema),
  }),
]);

const SubagentRunCardSchema = Schema.Struct({
  ...WorkspaceCardFields,
  workspaceOutcome: Schema.optionalKey(WorkspaceOutcomeCardSchema),
  id: NonEmptyText(MAX_PROTOCOL_ID_CHARS),
  name: NonEmptyText(MAX_NAME_CHARS),
  state: Schema.Literals(SUBAGENT_RUN_STATES),
  profile: Schema.optionalKey(ProfileIdSchema),
  agent: Schema.optionalKey(AgentNameSchema),
  reportGeneration: nonNegativeInteger,
  reportStatus: Schema.optionalKey(
    Schema.Literals(["available", "claimed", "delivered", "missing"]),
  ),
  parentRunId: Schema.optionalKey(NonEmptyText(MAX_PROTOCOL_ID_CHARS)),
  depth: Schema.optionalKey(nonNegativeInteger),
  directChildCount: Schema.optionalKey(nonNegativeInteger),
  descendantCount: Schema.optionalKey(nonNegativeInteger),
  model: NonEmptyText(MAX_CARD_MODEL_CHARS),
  effort: EffortSchema,
  openaiFastMode: OpenAIFastModeSchema,
  context: ContextSchema,
  writeIntent: WriteIntentSchema,
  cleanup: Schema.optionalKey(RunCleanupSchema),
  writerCleanupQuarantined: Schema.optionalKey(Schema.Boolean),
  startedAt: nonNegativeNumber,
  lastActivityAt: nonNegativeNumber,
  usage: UsageSchema,
  selection: SelectionSchema,
  modelOverride: Schema.optionalKey(ModelOverrideCardSchema),
  currentTool: Schema.optionalKey(NonEmptyText(MAX_CURRENT_TOOL_CHARS)),
  progress: Schema.optionalKey(NonEmptyText(MAX_PROGRESS_CHARS)),
  warning: Schema.optionalKey(NonEmptyText(MAX_WARNING_CHARS)),
  warningSource: Schema.optionalKey(Schema.Literals(["child", "system"])),
  systemWarning: Schema.optionalKey(NonEmptyText(MAX_WARNING_CHARS)),
  endedAt: Schema.optionalKey(nonNegativeNumber),
  finalText: Schema.optionalKey(NonEmptyText(MAX_FINAL_TEXT_CHARS)),
  error: Schema.optionalKey(NonEmptyText(MAX_ERROR_CHARS)),
  finalTextTruncated: Schema.optionalKey(Schema.Literal(true)),
  errorTruncated: Schema.optionalKey(Schema.Literal(true)),
  /** Capture kept only the first `retainedChars` of the report. */
  reportTruncation: Schema.optionalKey(
    Schema.Struct({
      retainedChars: nonNegativeInteger,
      originalChars: nonNegativeInteger,
      originalLines: nonNegativeInteger,
    }),
  ),
  /** The private file holding this assignment's report, which the parent reads. */
  reportArchive: Schema.optionalKey(
    Schema.Struct({
      path: NonEmptyText(MAX_CARD_PATH_CHARS),
      chars: nonNegativeInteger,
      lines: nonNegativeInteger,
      complete: Schema.Boolean,
    }),
  ),
  question: Schema.optionalKey(Schema.Struct({ message: NonEmptyText(MAX_CARD_QUESTION_CHARS) })),
});

const StartEntryIdentityFields = {
  index: nonNegativeInteger,
  name: NonEmptyText(MAX_NAME_CHARS),
  profile: NonEmptyText(MAX_PROFILE_CHARS),
  agent: Schema.optionalKey(AgentNameSchema),
};
const SelectedStartEntryFields = {
  ...WorkspaceCardFields,
  routeStatus: Schema.Literal("selected"),
  model: NonEmptyText(MAX_CARD_MODEL_CHARS),
  effort: EffortSchema,
  openaiFastMode: OpenAIFastModeSchema,
  candidateIndex: Schema.optionalKey(nonNegativeInteger),
  warning: Schema.optionalKey(NonEmptyText(MAX_CARD_PROVENANCE_CHARS)),
  modelOverride: Schema.optionalKey(ModelOverrideCardSchema),
};
const PendingStartEntrySchema = Schema.Struct({
  ...StartEntryIdentityFields,
  status: Schema.Literal("pending"),
  routeStatus: Schema.Literal("resolving"),
});
const StartedStartEntrySchema = Schema.Struct({
  ...StartEntryIdentityFields,
  status: Schema.Literal("started"),
  ...SelectedStartEntryFields,
  runId: NonEmptyText(MAX_PROTOCOL_ID_CHARS),
});
const FailedSelectedStartEntrySchema = Schema.Struct({
  ...StartEntryIdentityFields,
  status: Schema.Literal("failed"),
  ...SelectedStartEntryFields,
});
const FailedUnavailableStartEntrySchema = Schema.Struct({
  ...StartEntryIdentityFields,
  status: Schema.Literal("failed"),
  routeStatus: Schema.Literal("unavailable"),
});
const SubagentStartEntrySchema = Schema.Union([
  PendingStartEntrySchema,
  StartedStartEntrySchema,
  FailedSelectedStartEntrySchema,
  FailedUnavailableStartEntrySchema,
]);

const FailedStartRecoverySchema = Schema.Struct({
  runId: NonEmptyText(MAX_PROTOCOL_ID_CHARS),
  cleanupDisposition: Schema.Literals(FAILED_START_CLEANUP_DISPOSITIONS),
  nextCandidate: Schema.optionalKey(
    Schema.Union([Schema.Literal("none"), SkippedCandidateRouteSchema]),
  ),
  /** The whole failure, saved when it is longer than its preview. */
  failureFile: Schema.optionalKey(
    Schema.Struct({
      path: NonEmptyText(MAX_OUTCOME_FILE_PATH_CHARS),
      chars: nonNegativeInteger,
      lines: nonNegativeInteger,
      complete: Schema.Boolean,
    }),
  ),
  warning: Schema.optionalKey(NonEmptyText(MAX_WARNING_CHARS)),
});

const SubagentCardFailureSchema = Schema.Struct({
  index: nonNegativeInteger,
  name: Schema.optionalKey(NonEmptyText(MAX_NAME_CHARS)),
  message: NonEmptyText(MAX_FAILURE_MESSAGE_CHARS),
  code: Schema.optionalKey(NonEmptyText(MAX_FAILURE_CODE_CHARS)),
  admittedRun: Schema.optionalKey(FailedStartRecoverySchema),
});

const hasValidProfileCandidatePolicy = Schema.makeFilter((candidate: ProfileCandidate) =>
  profileCandidateValidationIssues(candidate).length === 0
    ? true
    : "Profile candidate violates cross-field policy.",
);
const ProfileCandidateCardSchema = Schema.Struct({
  model: NonEmptyText(MAX_PROFILE_MODEL_SELECTOR_CHARS),
  effort: CandidateEffortSchema,
  context: ContextSchema,
  writeIntent: WriteIntentSchema,
  openaiFastMode: OpenAIFastModeSchema,
  status: Schema.Literals(["eligible", "skipped"] as const),
  reason: NonEmptyText(MAX_PROFILE_CANDIDATE_REASON_CHARS),
}).check(hasValidProfileCandidatePolicy);
const SubagentProfileRouteCardSchema = Schema.Struct({
  id: ProfileIdSchema,
  description: NonEmptyText(MAX_PROFILE_DESCRIPTION_CHARS),
  source: ProfileSourceSchema,
  isDefault: Schema.Boolean,
  defaultContext: ContextSchema,
  defaultWriteIntent: WriteIntentSchema,
  defaultEffort: Schema.optionalKey(EffortSchema),
  candidates: boundedArray(ProfileCandidateCardSchema, MAX_PROFILE_CANDIDATES),
});

/** An agent's route after its overrides; tool lists appear only as counts. */
const SubagentAgentRouteCardSchema = Schema.Struct({
  name: AgentNameSchema,
  description: NonEmptyText(MAX_CUSTOM_AGENT_DESCRIPTION_CHARS),
  profile: ProfileIdSchema,
  source: Schema.Literals(CUSTOM_AGENT_SCOPES),
  effort: Schema.optionalKey(EffortSchema),
  context: Schema.optionalKey(ContextSchema),
  writeIntent: Schema.optionalKey(WriteIntentSchema),
  isolation: Schema.optionalKey(WriterWorkspaceModeSchema),
  allowedToolCount: Schema.optionalKey(nonNegativeInteger),
  deniedToolCount: Schema.optionalKey(nonNegativeInteger),
  candidates: boundedArray(ProfileCandidateCardSchema, MAX_PROFILE_CANDIDATES),
});

const CompactToolActionFailureSchema = Schema.Struct({
  id: NonEmptyText(MAX_ACTION_FAILURE_ID_CHARS),
  code: Schema.optionalKey(NonEmptyText(MAX_ACTION_FAILURE_CODE_CHARS)),
  message: NonEmptyText(MAX_ACTION_FAILURE_MESSAGE_CHARS),
});

export const SubagentStartDetailsSchema = Schema.Struct({
  version: Schema.Literal(SUBAGENT_CARD_DETAILS_VERSION),
  action: Schema.Literal("start"),
  startEntries: boundedArray(SubagentStartEntrySchema, MAX_START_BATCH).check(
    Schema.isMinLength(1),
  ),
  startFailures: Schema.optionalKey(boundedArray(SubagentCardFailureSchema, MAX_START_BATCH)),
});

const AwaitAgentMessagesSchema = Schema.Struct({
  count: nonNegativeInteger.check(Schema.isGreaterThan(0)),
  senders: boundedArray(
    Schema.Struct({
      id: NonEmptyText(MAX_PROTOCOL_ID_CHARS),
      name: NonEmptyText(MAX_NAME_CHARS),
    }),
    MAX_TARGET_RUNS,
  ),
  /** The messages ended the wait (outcome `message`): no question did, and the targets hadn't. */
  endedWait: Schema.optionalKey(Schema.Literal(true)),
});
export type AwaitAgentMessagesCard = typeof AwaitAgentMessagesSchema.Type;

export const SubagentAwaitDetailsSchema = Schema.Struct({
  version: Schema.Literal(SUBAGENT_CARD_DETAILS_VERSION),
  action: Schema.Literal("await"),
  cards: boundedArray(SubagentRunCardSchema, MAX_TARGET_RUNS),
  awaitedRunIds: boundedArray(NonEmptyText(MAX_PROTOCOL_ID_CHARS), MAX_TARGET_RUNS),
  awaitUntil: Schema.Literals(AWAIT_UNTIL),
  attentionRequired: Schema.optionalKey(Schema.Literal(true)),
  cancelled: Schema.optionalKey(Schema.Literal(true)),
  cancellationCleanup: Schema.optionalKey(Schema.Literal("unconfirmed")),
  timedOutSeconds: Schema.optionalKey(Schema.Finite.check(Schema.isInt(), Schema.isGreaterThan(0))),
  endedByUserInput: Schema.optionalKey(Schema.Literal(true)),
  /** Agent messages delivered to the caller during the wait, whether or not they ended it. */
  agentMessages: Schema.optionalKey(AwaitAgentMessagesSchema),
  contextOmitted: Schema.optionalKey(Schema.Literal(true)),
  reportsOnlyOmitted: Schema.optionalKey(Schema.Literal(true)),
  contentOmitted: Schema.optionalKey(Schema.Literal(true)),
});

export const RUN_DETAILS_ACTIONS = ["interrupt", "stop"] as const;
export type RunDetailsAction = (typeof RUN_DETAILS_ACTIONS)[number];

export const RunActionDetailsSchema = Schema.Struct({
  version: Schema.Literal(SUBAGENT_CARD_DETAILS_VERSION),
  cards: boundedArray(SubagentRunCardSchema, MAX_TARGET_RUNS),
  runCount: nonNegativeInteger,
  actionFailures: Schema.optionalKey(boundedArray(CompactToolActionFailureSchema, MAX_TARGET_RUNS)),
  contentOmitted: Schema.optionalKey(Schema.Literal(true)),
  reportsOnlyOmitted: Schema.optionalKey(Schema.Literal(true)),
  action: Schema.Literals(RUN_DETAILS_ACTIONS),
});

export const SubagentModelsDetailsSchema = Schema.Struct({
  version: Schema.Literal(SUBAGENT_CARD_DETAILS_VERSION),
  action: Schema.Literal("models"),
  profiles: boundedArray(SubagentProfileRouteCardSchema, PROFILE_IDS.length),
  agents: Schema.optionalKey(
    boundedArray(SubagentAgentRouteCardSchema, MAX_RESOLVED_CUSTOM_AGENTS),
  ),
  invalidAgents: Schema.optionalKey(
    boundedArray(InvalidAgentCardSchema, MAX_INVALID_AGENT_ENTRIES),
  ),
  fallbackProfile: ProfileIdSchema,
  /** The caller's model and effort, which `parent` candidates and unpinned efforts inherit. */
  parentModel: Schema.optionalKey(NonEmptyText(MAX_PROFILE_MODEL_SELECTOR_CHARS)),
  parentEffort: Schema.optionalKey(EffortSchema),
  contentOmitted: Schema.optionalKey(Schema.Literal(true)),
});

export const CompactSubagentToolDetailsSchema = Schema.Union([
  SubagentModelsDetailsSchema,
  RunActionDetailsSchema,
]);

export const SubagentStartAwaitCardDetailsSchema = Schema.Union([
  SubagentStartDetailsSchema,
  SubagentAwaitDetailsSchema,
]);
export type SubagentRunCard = typeof SubagentRunCardSchema.Type;
export type SubagentStartEntry = typeof SubagentStartEntrySchema.Type;
export type SubagentCardFailure = typeof SubagentCardFailureSchema.Type;
export type SubagentProfileCandidateCard = typeof ProfileCandidateCardSchema.Type;
export type SubagentProfileRouteCard = typeof SubagentProfileRouteCardSchema.Type;
export type SubagentAgentRouteCard = typeof SubagentAgentRouteCardSchema.Type;
export type InvalidAgentCard = typeof InvalidAgentCardSchema.Type;
export type CompactToolActionFailure = typeof CompactToolActionFailureSchema.Type;
export type SubagentStartDetails = typeof SubagentStartDetailsSchema.Type;
export type SubagentAwaitDetails = typeof SubagentAwaitDetailsSchema.Type;
export type SubagentStartAwaitCardDetails = typeof SubagentStartAwaitCardDetailsSchema.Type;
export type CompactSubagentToolDetails = typeof CompactSubagentToolDetailsSchema.Type;
export const DETAILS_PARSE_OPTIONS = {
  errors: "first",
  onExcessProperty: "ignore",
  propertyOrder: "none",
  reportInput: false,
} as const;

export const AGENT_DETAILS_VERSION = 1;

const AGENT_DETAILS_STATES = [...SUBAGENT_RUN_STATES, "idle", "busy", "unavailable"] as const;
const AgentDetailsStateSchema = Schema.Literals(AGENT_DETAILS_STATES);
const AgentIdSchema = NonEmptyText(MAX_PROTOCOL_ID_CHARS);
const AgentDetailsIdsSchema = boundedArray(AgentIdSchema, MAX_TARGET_RUNS);
const AgentDetailsNameSchema = NonEmptyText(MAX_NAME_CHARS);
export const MAX_AGENT_READ_ISSUES = 6;
export const MAX_AGENT_READ_ISSUE_TEXT_CHARS = 400;
export const MAX_AGENT_LIST_ENTRIES = 64;
export const MAX_AGENT_LIST_TASK_CHARS = 200;
export const MAX_AGENT_STATUS_CHARS = 120;
export const MAX_AGENT_DETAIL_FACTS = 10;
export const MAX_AGENT_DETAIL_NOTES = 3;
export const MAX_AGENT_DETAIL_FACT_CHARS = 512;
/** Bounds one agent's display copy of its words; the tool result's content keeps its own. */
export const MAX_AGENT_DISPLAY_TEXT_CHARS = 16 * 1024;
const AgentFactSchema = NonEmptyText(MAX_AGENT_DETAIL_FACT_CHARS);
const AgentStatusSchema = NonEmptyText(MAX_AGENT_STATUS_CHARS);
const AgentReadIssuesSchema = createBoundedCompactIssuesSchema({
  maxTextLength: MAX_AGENT_READ_ISSUE_TEXT_CHARS,
  maxEntries: MAX_AGENT_READ_ISSUES,
});

/**
 * Presentation receipts of `agent_read` and `agent_send`, with bounded display copies. A read
 * without agent IDs lists every agent; one with them reads each.
 */
export const AgentToolDetailsSchema = Schema.Union([
  Schema.Struct({
    version: Schema.Literal(AGENT_DETAILS_VERSION),
    action: Schema.Literal("agent_read"),
    view: Schema.Literal("list"),
    agentCount: nonNegativeInteger,
    states: boundedArray(
      Schema.Struct({ state: AgentDetailsStateSchema, count: nonNegativeInteger }),
      AGENT_DETAILS_STATES.length,
    ),
    /** The only listed agent, when exactly one was listed. */
    only: Schema.optionalKey(Schema.Struct({ id: AgentIdSchema, name: AgentDetailsNameSchema })),
    /** Each listed agent as the user sees it, parents before children. */
    entries: boundedArray(
      Schema.Struct({
        id: AgentIdSchema,
        name: AgentDetailsNameSchema,
        kind: Schema.Literals(["main", "run"]),
        state: AgentDetailsStateSchema,
        depth: Schema.optionalKey(nonNegativeInteger),
        task: Schema.optionalKey(NonEmptyText(MAX_AGENT_LIST_TASK_CHARS)),
        /** A short status that departs from the state's expected course, such as a question. */
        status: Schema.optionalKey(AgentStatusSchema),
        /** One technical line for the expanded view: ID, route, workspace, and parent. */
        facts: AgentFactSchema,
      }),
      MAX_AGENT_LIST_ENTRIES,
    ),
  }),
  Schema.Struct({
    version: Schema.Literal(AGENT_DETAILS_VERSION),
    action: Schema.Literal("agent_send"),
    to: AgentIdSchema,
    name: AgentDetailsNameSchema,
    disposition: Schema.Literals(["answered", "guided", "resumed"]),
    /** The main agent's state when guidance reached it. */
    mainState: Schema.optionalKey(Schema.Literals(["idle", "busy", "held"])),
    /** Guidance waiting behind the run's own question until an ancestor answers. */
    parked: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({
    version: Schema.Literal(AGENT_DETAILS_VERSION),
    action: Schema.Literal("agent_read"),
    view: Schema.Literal("read"),
    agents: boundedArray(
      Schema.Struct({
        id: AgentIdSchema,
        name: AgentDetailsNameSchema,
        state: AgentDetailsStateSchema,
        textStatus: Schema.Literals(["text", "none"]),
        truncated: Schema.Boolean,
        source: Schema.optionalKey(Schema.Literals(["assistant", "report", "error", "question"])),
        /** A run's status card issues: attention, warnings, failure, cleanup, and its worktree. */
        issues: Schema.optionalKey(AgentReadIssuesSchema),
        /** A bounded display copy of the latest message, report, or failure. */
        text: Schema.optionalKey(NonEmptyText(MAX_AGENT_DISPLAY_TEXT_CHARS)),
        textCut: Schema.optionalKey(Schema.Literal(true)),
        /** Short human notes, such as a running agent's latest progress. */
        notes: Schema.optionalKey(boundedArray(AgentFactSchema, MAX_AGENT_DETAIL_NOTES)),
        /** Technical facts for the expanded view: ID, route, parent, files, usage. */
        facts: Schema.optionalKey(boundedArray(AgentFactSchema, MAX_AGENT_DETAIL_FACTS)),
      }),
      MAX_TARGET_RUNS,
    ),
    missingIds: AgentDetailsIdsSchema,
  }),
]);
export type AgentToolDetails = typeof AgentToolDetailsSchema.Type;
export type AgentListDetails = Extract<AgentToolDetails, { readonly view: "list" }>;
export type AgentReadDetails = Extract<AgentToolDetails, { readonly view: "read" }>;
export type AgentSendDetails = Extract<AgentToolDetails, { readonly action: "agent_send" }>;

export const MAX_TOOL_FAILURE_MESSAGE_CHARS = 2_048;

/**
 * A rejected call's failure as the user reads it. Pi keeps only the text of a thrown error, so the
 * host attaches these details to its error result; the text stays the model's copy.
 */
export const ToolFailureDetailsSchema = Schema.Struct({
  version: Schema.Literal(SUBAGENT_CARD_DETAILS_VERSION),
  action: Schema.Literal("failure"),
  code: Schema.optionalKey(NonEmptyText(MAX_FAILURE_CODE_CHARS)),
  message: NonEmptyText(MAX_TOOL_FAILURE_MESSAGE_CHARS),
});
export type ToolFailureDetails = typeof ToolFailureDetailsSchema.Type;
