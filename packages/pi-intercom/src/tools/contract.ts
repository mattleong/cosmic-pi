import * as Rec from "effect/Record";
import * as Schema from "effect/Schema";
import { boundedString, DispositionSchema, LastMessageSchema, MAX_IDENTITY_CHARS, SenderSchema, type Sender } from "../transport/protocol.ts";

export const SESSION_TOOL = { list: "session_list", send: "session_send", read: "session_read" } as const;
export type SessionToolName = (typeof SESSION_TOOL)[keyof typeof SESSION_TOOL];
export const SESSION_TOOL_NAMES = Rec.values(SESSION_TOOL);

/** Arguments the session tools take; listing takes none. */
// A type alias, not an interface, so it fits the index signature of rendered arguments.
export type SessionToolArgs = { readonly to?: string; readonly message?: string };

export const INTERCOM_CONTRACT_ID = "pi-intercom/session";
export const contractEnvelope = { contract: INTERCOM_CONTRACT_ID, version: 1 } as const;
/** Sessions one `session_list` result names; the rest are counted as omitted. */
export const MAX_LISTED_SESSIONS = 100;

const envelope = { contract: Schema.Literal(contractEnvelope.contract), version: Schema.Literal(contractEnvelope.version) };

export const SessionViewSchema = SenderSchema;
export type SessionView = Sender;

export const ListedSessionSchema = Schema.Struct({
  ...SessionViewSchema.fields,
  state: Schema.Literals(["idle", "busy", "unavailable", "unresponsive", "unreachable"]).annotate({
    description:
      "unavailable: the session proved it holds its token but refused to describe itself; it may be reloading or shutting down. unresponsive: the session took the connection but didn't answer in time; it may be busy or stuck. unreachable: nothing that holds its token answered at its socket; it may have exited or be shutting down.",
  }),
  duplicate: Schema.Boolean.annotate({ description: "Another session that answered has the same sessionId, so neither can be addressed." }),
});
export type ListedSession = typeof ListedSessionSchema.Type;

export const SessionListContractSchema = Schema.Struct({
  ...envelope,
  tool: Schema.Literal(SESSION_TOOL.list),
  sessions: Schema.Array(ListedSessionSchema).check(Schema.isMaxLength(MAX_LISTED_SESSIONS)),
  omitted: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type SessionListContract = typeof SessionListContractSchema.Type;

export const SessionReadContractSchema = Schema.Struct({
  ...envelope,
  tool: Schema.Literal(SESSION_TOOL.read),
  session: SessionViewSchema,
  ...LastMessageSchema.fields,
});
export type SessionReadContract = typeof SessionReadContractSchema.Type;

const send = { ...envelope, tool: Schema.Literal(SESSION_TOOL.send), session: SessionViewSchema };

/** Why a send or read didn't happen. The recipient's own refusals come first; the rest are decided by the caller before or while connecting. */
export const ToolRefusalCodeSchema = Schema.Literals([
  "session_unavailable",
  "session_receive_disabled",
  "session_not_found",
  "session_ambiguous",
  "session_unreachable",
  "session_unresponsive",
  "session_message_too_long",
]);
export type ToolRefusalCode = typeof ToolRefusalCodeSchema.Type;

const SessionRefusedSchema = Schema.Struct({
  ...envelope,
  tool: Schema.Literals([SESSION_TOOL.send, SESSION_TOOL.read]),
  outcome: Schema.Literal("refused"),
  code: ToolRefusalCodeSchema,
  to: boundedString(0, MAX_IDENTITY_CHARS),
  session: Schema.optionalKey(SessionViewSchema),
});

export const SessionToolDetailsSchema = Schema.Union([
  SessionListContractSchema,
  SessionReadContractSchema,
  Schema.Struct({ ...send, outcome: Schema.Literal("delivered"), disposition: DispositionSchema }),
  // The recipient may have taken the message.
  Schema.Struct({ ...send, outcome: Schema.Literal("uncertain"), reason: Schema.Literals(["timeout", "disconnected", "protocol"]) }),
  SessionRefusedSchema,
]);
export type SessionToolDetails = typeof SessionToolDetailsSchema.Type;
export type SessionSendDetails = Extract<SessionToolDetails, { readonly tool: "session_send" }>;
export type SessionRefusal = typeof SessionRefusedSchema.Type;

export const decodeSessionToolDetails = Schema.decodeUnknownOption(SessionToolDetailsSchema);
