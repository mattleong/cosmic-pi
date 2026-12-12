import type { OpenAIFastMode } from "pi-better-openai/fast-models";
import type * as Cause from "effect/Cause";
import type * as Effect from "effect/Effect";
import type * as Queue from "effect/Queue";
import type * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type { SubagentError, SubagentProcessError } from "../run/errors.ts";
import type {
  SubagentContextMode,
  SubagentEffort,
  SubagentWriteIntent,
} from "../domain/routing.ts";
import type {
  RuntimeApiKey,
  SubagentCleanupDiagnostic,
  SubagentToolActivity,
  SubagentUsage,
} from "../run/model.ts";
import type { OriginalTextSize } from "../run/state.ts";

export type BackendResumeToken = object;

export interface BackendLaunchRequest {
  readonly runId: string;
  readonly name: string;
  readonly cwd: string;
  readonly context: SubagentContextMode;
  readonly writeIntent: SubagentWriteIntent;
  readonly openaiFastMode: OpenAIFastMode;
  readonly model: string;
  readonly effort: SubagentEffort;
  readonly runtimeApiKey?: RuntimeApiKey | undefined;
  readonly activeTools: ReadonlyArray<string>;
  readonly projectTrusted: boolean;
  readonly parentSessionId: string;
  readonly parentSessionFile?: string | undefined;
  readonly parentLeafId?: string | undefined;
  readonly resumeToken?: BackendResumeToken | undefined;
  readonly systemPrompt: string;
  /** Levels of subagents this run may still start beneath it under its launch's nesting policy. */
  readonly nestingLevels: number;
}

export interface BackendStartupState {
  readonly model?: string | undefined;
  readonly effort: SubagentEffort;
  readonly sessionId: string;
  readonly sessionFile?: string | undefined;
  readonly resumeToken?: BackendResumeToken | undefined;
}

export interface BackendProxyRequest {
  readonly requestId: string;
  readonly tool: string;
  readonly argumentsJson: string;
}

export interface BackendProxyResult {
  readonly content: ReadonlyArray<unknown>;
  readonly details?: unknown;
  readonly structuredContent?: unknown;
  readonly isError?: boolean;
}

export interface BackendAssistantTerminal {
  readonly stopReason?: "stop" | "length" | "toolUse" | "error" | "aborted" | undefined;
  /** Sanitized and bounded by `boundOutputText`. */
  readonly text?: string | undefined;
  /** The text's size before the archive cap cut it. */
  readonly originalSize?: OriginalTextSize | undefined;
  readonly errorMessage?: string | undefined;
}

export type BackendEvent =
  | { readonly type: "run_started"; readonly assignmentEpoch: number }
  | {
      readonly type: "run_settled";
      readonly assignmentEpoch: number;
      readonly terminal?: BackendAssistantTerminal | undefined;
    }
  | { readonly type: "activity"; readonly assignmentEpoch: number }
  | { readonly type: "usage"; readonly usage: SubagentUsage }
  | {
      readonly type: "assistant_message";
      readonly assignmentEpoch: number;
      /** Sanitized and bounded by `boundOutputText`. */
      readonly text?: string | undefined;
      /** The text's size before the archive cap cut it. */
      readonly originalSize?: OriginalTextSize | undefined;
      /** The model that produced the reply, when the child reports one per message. */
      readonly model?: string | undefined;
      readonly terminal?: BackendAssistantTerminal | undefined;
    }
  | {
      readonly type: "tool_started";
      readonly assignmentEpoch: number;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly args: unknown;
    }
  | {
      readonly type: "tool_finished";
      readonly assignmentEpoch: number;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly isError: boolean;
      readonly outputPreview?: string | undefined;
      readonly activity?: SubagentToolActivity | undefined;
    }
  | {
      readonly type: "supervisor_contact";
      readonly assignmentEpoch: number;
      readonly requestId: string;
      readonly kind: "progress" | "question" | "warning";
      readonly message: string;
    }
  | {
      readonly type: "parent_question_cancelled";
      readonly assignmentEpoch: number;
      readonly requestId: string;
    }
  /** The user typed into the child's own session, which only a Rex-hosted child shows. */
  | { readonly type: "user_input"; readonly assignmentEpoch: number; readonly text: string }
  | {
      readonly type: "warning";
      readonly message: string;
    }
  | ({
      readonly type: "proxy_request";
      readonly respond: (
        ok: boolean,
        payloadJson: string,
      ) => Effect.Effect<void, SubagentProcessError>;
    } & BackendProxyRequest)
  | { readonly type: "proxy_cancel"; readonly requestId: string }
  | { readonly type: "protocol_error"; readonly message: string }
  | {
      readonly type: "exit";
      readonly exitCode: number | null;
      readonly diagnostic: string;
      readonly failure?: SubagentProcessError | undefined;
    };

type BackendExit = Extract<BackendEvent, { readonly type: "exit" }>;

export const toBackendExit = (exit: {
  readonly exitCode: number | null;
  readonly stderr: string;
}): BackendExit => ({ type: "exit", exitCode: exit.exitCode, diagnostic: exit.stderr });

/**
 * What a transcript watcher receives, in the child's own order: the session entries appended
 * since the watcher's cursor, then each conversation event as the child emitted it. `gap` marks
 * an event too large to carry, after which only a new watch is complete again.
 */
export type BackendTranscriptEvent =
  | { readonly type: "entries"; readonly data: Schema.Json | undefined }
  | { readonly type: "queue_cleared" }
  | { readonly type: "event"; readonly value: Schema.Json }
  | { readonly type: "gap" };

export type BackendTranscriptListener = (event: BackendTranscriptEvent) => void;

/** The `SubagentProcessError` code of a watch whose entries reply was too large to carry. */
export const TRANSCRIPT_REPLY_OVERSIZED = "transcript_reply_oversized";

export interface BackendTranscript {
  /**
   * Watches the child's conversation until the scope closes. The listener first receives the
   * entries after `since` (every entry without it), delivered where the child's reply is read, so
   * no event falls between them and the events that follow. A reply too large to carry fails the
   * watch with `TRANSCRIPT_REPLY_OVERSIZED` and leaves the run alone.
   */
  readonly watch: (
    since: string | undefined,
    listener: BackendTranscriptListener,
  ) => Effect.Effect<void, SubagentError, Scope.Scope>;
}

interface BackendControls {
  readonly initialize: Effect.Effect<BackendStartupState, SubagentError>;
  readonly start: (message: string, assignmentEpoch: number) => Effect.Effect<void, SubagentError>;
  readonly steer: (message: string) => Effect.Effect<void, SubagentError>;
  readonly interrupt: Effect.Effect<void, SubagentError>;
  readonly reply: (requestId: string, message: string) => Effect.Effect<void, SubagentError>;
  /** `details` is the notice's display receipt, which the child shows without changing `message`. */
  readonly notifyPeers: (
    message: string,
    details?: Schema.Json,
  ) => Effect.Effect<void, SubagentError>;
  /** `key` is the notice's stable identity; the receiving parent shows each key once. */
  readonly deliverNotification?:
    | ((message: string, key: string, details?: Schema.Json) => Effect.Effect<void, SubagentError>)
    | undefined;
  /** False once turn input restarted the child after it emitted this `run_settled` event. */
  readonly isSettlementCurrent?: ((event: BackendEvent) => boolean) | undefined;
}

/** Only the cleanup owner can attest a failure; verification must never signal stale process IDs. */
export interface BackendCleanupVerifier {
  readonly canVerify: () => boolean;
  readonly diagnostic: (reason: Cause.Reason<unknown>) => SubagentCleanupDiagnostic | undefined;
  readonly verify: Effect.Effect<void, SubagentCleanupDiagnostic>;
}

export interface BackendHandle {
  readonly cleanupVerifier?: BackendCleanupVerifier | undefined;
  readonly pid?: number | undefined;
  readonly events: Queue.Dequeue<BackendEvent, Cause.Done>;
  /** The child's conversation for a live view; absent when the backend can't supply one. */
  readonly transcript?: BackendTranscript | undefined;
  readonly awaitExit: Effect.Effect<BackendExit, SubagentError>;
  readonly controls: BackendControls;
  readonly acknowledge: (event: BackendEvent) => void;
  readonly terminate: (mode: "graceful" | "force") => Effect.Effect<void, SubagentProcessError>;
  readonly cancelPending: (error: SubagentError) => void;
}

export interface BackendDriver {
  readonly preflight: (
    model: string,
  ) => Effect.Effect<void, import("../run/errors.ts").InvalidSubagentRequestError>;
  readonly spawn: (
    request: BackendLaunchRequest,
  ) => Effect.Effect<BackendHandle, SubagentError, Scope.Scope>;
  readonly reclaimRunState?:
    | ((request: {
        readonly parentSessionId: string;
        readonly runId: string;
      }) => Effect.Effect<void, SubagentProcessError>)
    | undefined;
}
