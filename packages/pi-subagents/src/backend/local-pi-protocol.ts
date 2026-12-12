import { contentText } from "pi-cosmic-core/message-text";
import { decodeUnknownOrUndefined } from "pi-cosmic-core/schema/decode";
import * as Predicate from "effect/Predicate";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import type { OversizedLine } from "../boundary/bounded-line-parser.ts";
import { jsonPrefixScalars } from "../boundary/json-prefix.ts";
import { omittedOutputPreview } from "./driver-shared.ts";
import { SUBAGENT_EFFORTS } from "../domain/routing.ts";
import { isSafeNativeModelSelector } from "../profiles/model.ts";
import { MAX_PARENT_MESSAGE_CHARS, MAX_PROTOCOL_ID_CHARS } from "../run/limits.ts";

const MAX_PROTOCOL_NAME_CHARS = 256;
const MAX_PROTOCOL_ERROR_CHARS = 64 * 1024;
const MAX_PROXY_PAYLOAD_CHARS = 2 * 1024 * 1024;

const boundedText = (max: number) =>
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max));
const ProtocolIdSchema = boundedText(MAX_PROTOCOL_ID_CHARS);
const ProtocolNameSchema = boundedText(MAX_PROTOCOL_NAME_CHARS);
const ProtocolErrorSchema = Schema.String.check(Schema.isMaxLength(MAX_PROTOCOL_ERROR_CHARS));
const ParentMessageSchema = boundedText(MAX_PARENT_MESSAGE_CHARS);

const piSubagentsMessage = <const Type extends string, const Fields extends Schema.Struct.Fields>(
  type: Type,
  fields: Fields,
) =>
  Schema.Struct({ channel: Schema.Literal("pi-subagents"), type: Schema.Literal(type), ...fields });

const RpcResponseSchema = Schema.Struct({
  type: Schema.Literal("response"),
  id: Schema.optional(ProtocolIdSchema),
  command: ProtocolNameSchema,
  success: Schema.Boolean,
  data: Schema.optional(Schema.Json),
  error: Schema.optional(ProtocolErrorSchema),
});

const request = { requestId: ProtocolIdSchema };
const ack = { ...request, ok: Schema.Boolean };
const payload = Schema.String.check(Schema.isMaxLength(MAX_PROXY_PAYLOAD_CHARS));
const outboundText = Schema.String.check(Schema.isMaxLength(MAX_PARENT_MESSAGE_CHARS));
/** The child's renderer decodes the display receipt carried beside the model-facing notice. */
const notice = { message: outboundText, details: Schema.optionalKey(Schema.Json) };

const LocalPiContactSchema = Schema.Union([
  piSubagentsMessage("contact_request", {
    ...request,
    kind: Schema.Literals(["progress", "question", "warning"]),
    message: ParentMessageSchema,
  }),
  /** What the user typed into the child's own session, where a Rex-hosted child shows one. */
  piSubagentsMessage("user_input", { text: outboundText }),
  piSubagentsMessage("contact_cancel", request),
  piSubagentsMessage("parent_reply_ack", ack),
  piSubagentsMessage("proxy_request", {
    ...request,
    tool: ProtocolNameSchema,
    argumentsJson: payload,
  }),
  piSubagentsMessage("proxy_cancel", request),
  piSubagentsMessage("proxy_notification_ack", ack),
  piSubagentsMessage("turn_input_barrier_ack", request),
]);
const LocalPiParentControlSchema = Schema.Union([
  piSubagentsMessage("parent_reply", {
    ...request,
    ackId: ProtocolIdSchema,
    message: outboundText,
  }),
  piSubagentsMessage("peer_notice", notice),
  piSubagentsMessage("proxy_response", { ...ack, payloadJson: payload }),
  // The key identifies a completion or question generation across delivery retries.
  piSubagentsMessage("proxy_notification", { ...request, key: ProtocolIdSchema, ...notice }),
  piSubagentsMessage("turn_input_barrier", request),
]);
export type LocalPiContact = typeof LocalPiContactSchema.Type;
export type LocalPiParentControl = typeof LocalPiParentControlSchema.Type;
export const decodeLocalPiContactOption = Schema.decodeUnknownOption(LocalPiContactSchema);
export const decodeLocalPiParentControlOption = Schema.decodeUnknownOption(
  LocalPiParentControlSchema,
);

const RpcDiscriminantSchema = Schema.Struct({ type: Schema.String });
const rpcEvent = <const Type extends string, const Fields extends Schema.Struct.Fields>(
  type: Type,
  fields: Fields,
) => Schema.Struct({ type: Schema.Literal(type), ...fields });
const tool = { toolCallId: ProtocolIdSchema, toolName: ProtocolNameSchema };
const RpcEventSchema = Schema.Union([
  RpcResponseSchema,
  rpcEvent("agent_start", {}),
  rpcEvent("agent_end", { willRetry: Schema.optional(Schema.Boolean) }),
  rpcEvent("agent_settled", {}),
  rpcEvent("message_update", {
    assistantMessageEvent: Schema.Struct({ type: ProtocolNameSchema }),
  }),
  rpcEvent("message_end", { message: Schema.Json }),
  rpcEvent("message_start", { message: Schema.Struct({ role: Schema.String }) }),
  rpcEvent("tool_execution_start", { ...tool, args: Schema.Unknown }),
  rpcEvent("tool_execution_end", { ...tool, result: Schema.Unknown, isError: Schema.Boolean }),
  rpcEvent("extension_error", { error: ProtocolErrorSchema }),
  rpcEvent("extension_ui_request", { id: ProtocolIdSchema, method: ProtocolNameSchema }),
]);
const RPC_EVENT_TYPES: ReadonlySet<string> = new Set(
  Arr.map(RpcEventSchema.members, (member) => member.fields.type.literal),
);
export type RpcResponse = typeof RpcResponseSchema.Type;
export type RpcChildEnvelope =
  | typeof RpcEventSchema.Type
  | { readonly type: "ignored"; readonly eventType: string };

export const decodeRpcEnvelope = Effect.fnUntraced(function* (
  value: Schema.Json,
): Effect.fn.Return<RpcChildEnvelope, Schema.SchemaError> {
  const { type } = yield* Schema.decodeUnknownEffect(RpcDiscriminantSchema)(value);
  if (RPC_EVENT_TYPES.has(type)) return yield* Schema.decodeUnknownEffect(RpcEventSchema)(value);
  return { type: "ignored" as const, eventType: type };
});

const OversizedRpcFieldsSchema = Schema.Struct({
  type: ProtocolNameSchema,
  toolCallId: Schema.optional(ProtocolIdSchema),
  toolName: Schema.optional(ProtocolNameSchema),
  "message.role": Schema.optional(ProtocolNameSchema),
});
const decodeOversizedRpcFields = decodeUnknownOrUndefined(OversizedRpcFieldsSchema);
// Pi writes `isError` after the tool result, optionally followed by `durationMs`.
const TOOL_END_ERROR_SUFFIX = /"isError":(true|false)(?:,"durationMs":[\d.eE+-]+)?\}$/;

/**
 * Pi repeats whole messages and tool results in aggregate, session, and tool events, so one large
 * image can push a line past the limit. The subagent needs none of those payloads. It keeps what
 * the leading fields identify and leaves every other oversized event a protocol error.
 */
export const oversizedRpcEnvelope = (line: OversizedLine): RpcChildEnvelope | undefined => {
  const fields = decodeOversizedRpcFields(Rec.fromEntries(jsonPrefixScalars(line.prefix)));
  if (!fields) return undefined;
  const { type, toolCallId, toolName, "message.role": role } = fields;
  switch (type) {
    case "agent_end":
      return { type };
    case "turn_end":
    case "entry_appended":
    case "tool_execution_update":
      return { type: "ignored", eventType: type };
    case "message_start":
    case "message_end":
      return role === undefined || role === "assistant"
        ? undefined
        : { type: "ignored", eventType: type };
    case "tool_execution_end":
      return toolCallId === undefined || toolName === undefined
        ? undefined
        : {
            type,
            toolCallId,
            toolName,
            isError: TOOL_END_ERROR_SUFFIX.exec(line.suffix)?.[1] === "true",
            result: omittedOutputPreview(line.bytes),
          };
  }
  return undefined;
};

const OversizedRpcResponseSchema = Schema.Struct({
  type: Schema.Literal("response"),
  id: Schema.optional(ProtocolIdSchema),
  command: Schema.Literal("get_entries"),
});
const decodeOversizedRpcResponse = decodeUnknownOrUndefined(OversizedRpcResponseSchema);

/**
 * The request an oversized `get_entries` reply answers. A transcript snapshot can outgrow the
 * transport, but only its watcher needs it; the run doesn't.
 */
export const oversizedEntriesResponse = (
  line: OversizedLine,
): typeof OversizedRpcResponseSchema.Type | undefined =>
  decodeOversizedRpcResponse(Rec.fromEntries(jsonPrefixScalars(line.prefix)));

const RpcStateDataSchema = Schema.Struct({
  thinkingLevel: Schema.Literals(SUBAGENT_EFFORTS),
  model: Schema.optional(
    Schema.Union([
      boundedText(512),
      Schema.Struct({ provider: ProtocolNameSchema, id: ProtocolNameSchema }),
    ]),
  ),
  sessionFile: Schema.optional(Schema.String.check(Schema.isMaxLength(64 * 1024))),
  sessionId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(MAX_PROTOCOL_ID_CHARS)),
});

type RpcStateData = typeof RpcStateDataSchema.Type;

export const decodeRpcStateData = Schema.decodeUnknownEffect(RpcStateDataSchema);

export const decodeRpcPromptData = Schema.decodeUnknownEffect(
  Schema.Struct({ disposition: Schema.Literals(["started", "queued", "handled"]) }),
);

export const rpcStateModelId = (model: RpcStateData["model"]): string | undefined =>
  Predicate.isString(model) ? model : model ? `${model.provider}/${model.id}` : undefined;

const AssistantMessageSchema = Schema.Struct({
  role: Schema.Literal("assistant"),
  provider: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  content: Schema.Array(Schema.Unknown),
  stopReason: Schema.optional(Schema.Literals(["stop", "length", "toolUse", "error", "aborted"])),
  errorMessage: Schema.optional(ProtocolErrorSchema),
});
const MessageDiscriminantSchema = Schema.Struct({ role: Schema.optional(Schema.String) });

export const decodeAssistantMessage = Effect.fnUntraced(function* (value: Schema.Json) {
  const discriminant = yield* Schema.decodeUnknownEffect(MessageDiscriminantSchema)(value);
  if (discriminant.role !== "assistant") return undefined;
  return yield* Schema.decodeUnknownEffect(AssistantMessageSchema)(value);
});

/** The `provider/model` selector a reply came from; extensions can switch it mid-run. */
export const assistantModel = (message: typeof AssistantMessageSchema.Type): string | undefined => {
  const selector = `${message.provider ?? ""}/${message.model ?? ""}`;
  return message.provider && message.model && isSafeNativeModelSelector(selector)
    ? selector
    : undefined;
};

export const assistantText = (message: typeof AssistantMessageSchema.Type): string =>
  Str.trim(contentText(message.content));

const command = { id: Schema.optional(Schema.String) };
/** The parent writes these commands; a Rex-hosted child accepts the same protocol. */
export const CorrelatedRpcCommand = Schema.Union([
  rpcEvent("get_state", command),
  rpcEvent("get_session_stats", command),
  rpcEvent("prompt", {
    ...command,
    message: Schema.String,
    streamingBehavior: Schema.optional(Schema.Literal("steer")),
  }),
  rpcEvent("clear_queue", command),
  // A session entry ID; the reply holds only the entries appended after it.
  rpcEvent("get_entries", { ...command, since: Schema.optional(Schema.String) }),
  rpcEvent("abort", command),
]);

export type RpcCommand =
  | typeof CorrelatedRpcCommand.Type
  /** For a Rex-hosted run's launcher: leave the session alive, waiting on the root's socket. */
  | {
      readonly type: "pi_subagents_park";
      readonly id?: string | undefined;
      readonly socket: string;
      readonly token: string;
    }
  | { readonly type: "extension_ui_response"; readonly id: string; readonly cancelled: true };
