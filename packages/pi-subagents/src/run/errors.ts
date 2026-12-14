import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { failureFields, type GuidedText } from "./failure-text.ts";
export {
  appendShared,
  errorText,
  failureFields,
  guidedText,
  userFailureText,
  withCause,
  withGuidance,
  withGuidanceClause,
  type GuidedText,
} from "./failure-text.ts";

/**
 * Delivery and cleanup are independent evidence, never inferred from diagnostics or wire codes. Only an uncertain abort keeps a pause pending; an earlier RPC
 * can fail before abort is sent.
 */
export const Delivery = Schema.Union([
  Schema.Struct({ status: Schema.Literals(["not-sent", "question-closed"]) }),
  Schema.Struct({ status: Schema.Literal("uncertain"), stage: Schema.Literals(["transport", "command", "interrupt", "reply", "resume"]) }),
]);
export type Delivery = typeof Delivery.Type;

const RecoveryEvidence = Schema.Struct({
  /** Candidate-specific rejection, not a failure of the launch machinery. */
  candidateRejected: Schema.optional(Schema.Literal(true)),
  delivery: Schema.optional(Delivery),
  cleanupConfirmation: Schema.optional(Schema.Literal("unconfirmed")),
});
type UncertainStage = Extract<Delivery, { status: "uncertain" }>["stage"];
export type FailureEvidence = typeof RecoveryEvidence.Type;

export const uncertainDelivery = (stage: UncertainStage) => ({ delivery: { status: "uncertain", stage } }) as const;
export const candidateRejected = { candidateRejected: true } as const;
export const notSent = { delivery: { status: "not-sent" } } as const;
export const unconfirmedCleanup = { cleanupConfirmation: "unconfirmed" } as const;

const messageFields = { message: Schema.String, userMessage: Schema.optional(Schema.String) };

export class InvalidSubagentRequestError extends Schema.TaggedError<InvalidSubagentRequestError, { readonly brand: unique symbol }>()(
  "InvalidSubagentRequestError",
  { ...messageFields, ...RecoveryEvidence.fields, code: Schema.optional(Schema.String) },
) {}

export class SubagentNotFoundError extends Schema.TaggedError<SubagentNotFoundError, { readonly brand: unique symbol }>()("SubagentNotFoundError", {
  id: Schema.String,
  ...messageFields,
}) {}

export class SubagentCapacityError extends Schema.TaggedError<SubagentCapacityError, { readonly brand: unique symbol }>()("SubagentCapacityError", {
  limit: Schema.Finite,
  code: Schema.optional(Schema.String),
  ...messageFields,
}) {}

export class SubagentHistoryCapacityError extends Schema.TaggedError<SubagentHistoryCapacityError, { readonly brand: unique symbol }>()(
  "SubagentHistoryCapacityError",
  { limit: Schema.Finite, code: Schema.String, ...messageFields },
) {}

export class SubagentWriterConflictError extends Schema.TaggedError<SubagentWriterConflictError, { readonly brand: unique symbol }>()(
  "SubagentWriterConflictError",
  { activeId: Schema.String, activeName: Schema.String, ...messageFields, transient: Schema.optional(Schema.Boolean) },
) {}

export class SubagentProcessError extends Schema.TaggedError<SubagentProcessError, { readonly brand: unique symbol }>()("SubagentProcessError", {
  operation: Schema.String,
  ...messageFields,
  ...RecoveryEvidence.fields,
  code: Schema.optional(Schema.String),
}) {}

export const processError = (operation: string, code: string, message: string | GuidedText, evidence?: FailureEvidence): SubagentProcessError =>
  SubagentProcessError.make({ operation, code, ...evidence, ...failureFields(message) });

export const invalidRequest = (code: string, message: string | GuidedText, evidence?: FailureEvidence): InvalidSubagentRequestError =>
  InvalidSubagentRequestError.make({ code, ...evidence, ...failureFields(message) });

/** Refusals of `agent_*` messaging; each is an `InvalidSubagentRequestError` code. */
export const AGENT_MESSAGE_REFUSAL_CODES = ["agent_self_target", "agent_not_found", "agent_unavailable"] as const;
export type AgentMessageRefusalCode = (typeof AGENT_MESSAGE_REFUSAL_CODES)[number];

export const agentMessageRefusal = (code: AgentMessageRefusalCode, message: string | GuidedText): InvalidSubagentRequestError => invalidRequest(code, message);

export const runNotFound = (id: string): SubagentNotFoundError => SubagentNotFoundError.make({ id, message: `Subagent run not found: ${id}` });

/** The calling run, not a target, is gone; refreshing target IDs can't help it. */
export const callerNotRegistered = (id: string): InvalidSubagentRequestError =>
  invalidRequest("caller_not_registered", `The calling run ${id} is no longer registered in this session.`);

export const processCauseError = (
  operation: string,
  cause?: unknown,
  code?: string,
  evidence?: FailureEvidence,
  fallbackMessage = `Unable to ${operation} subagent process.`,
): SubagentProcessError =>
  SubagentProcessError.make({
    operation,
    message: cause instanceof Error ? cause.message : Predicate.isString(cause) ? cause : fallbackMessage,
    ...(code && { code }),
    ...evidence,
  });

export const subagentErrorCode = (error: SubagentError): string =>
  ("code" in error && Predicate.isString(error.code) && error.code !== "" && error.code) || error._tag;

export const failureEvidence = (error: SubagentError): FailureEvidence =>
  error._tag === "SubagentProcessError" || error._tag === "InvalidSubagentRequestError"
    ? { candidateRejected: error.candidateRejected, delivery: error.delivery, cleanupConfirmation: error.cleanupConfirmation }
    : {};

export const isOutcomeUncertain = (error: SubagentError, stage?: UncertainStage): boolean => {
  const delivery = failureEvidence(error).delivery;
  return delivery?.status === "uncertain" && (stage === undefined || delivery.stage === stage);
};

export const isCleanupUnconfirmed = (error: SubagentError): boolean => failureEvidence(error).cleanupConfirmation === "unconfirmed";

export class SubagentProtocolError extends Schema.TaggedError<SubagentProtocolError, { readonly brand: unique symbol }>()(
  "SubagentProtocolError",
  messageFields,
) {}

export class SubagentRuntimeClosedError extends Schema.TaggedError<SubagentRuntimeClosedError, { readonly brand: unique symbol }>()(
  "SubagentRuntimeClosedError",
  messageFields,
) {}

const SubagentErrorSchema = Schema.Union([
  InvalidSubagentRequestError,
  SubagentNotFoundError,
  SubagentCapacityError,
  SubagentHistoryCapacityError,
  SubagentWriterConflictError,
  SubagentProcessError,
  SubagentProtocolError,
  SubagentRuntimeClosedError,
]);

/** Whether a value is one of this package's typed failures, such as a rejected tool call's. */
export const isSubagentError = Schema.is(SubagentErrorSchema);

export type SubagentError = typeof SubagentErrorSchema.Type;
