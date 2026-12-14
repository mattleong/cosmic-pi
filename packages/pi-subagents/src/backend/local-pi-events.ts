import { toolOutputPreview } from "./tool-output-preview.ts";
import { agentToolActivity, decodeAgentToolResult } from "../tools/activity-preview.ts";
import { isCoordinationTool } from "../run/tool-policy.ts";
import * as Effect from "effect/Effect";
import * as Fn from "effect/Function";
import type * as Schema from "effect/Schema";
import type { ChildProcessHandle } from "../boundary/child-process.ts";
import { notSent, processError, type SubagentError } from "../run/errors.ts";
import { boundOutputText, MAX_ERROR_CHARS, sanitizeDiagnosticText } from "../run/state.ts";
import { assistantModel, assistantText, decodeAssistantMessage, type LocalPiContact, type RpcChildEnvelope } from "./local-pi-protocol.ts";
import type { BackendEvent } from "./model.ts";

type LocalPiContactAck = Extract<LocalPiContact, { readonly type: "parent_reply_ack" | "proxy_notification_ack" | "turn_input_barrier_ack" }>;

export const normalizeRpcEvent = Effect.fnUntraced(function* (
  envelope: RpcChildEnvelope,
  assignmentEpoch: number,
): Effect.fn.Return<BackendEvent | undefined, Schema.SchemaError> {
  switch (envelope.type) {
    case "agent_start":
      return { type: "run_started", assignmentEpoch };
    case "agent_settled":
      return { type: "run_settled", assignmentEpoch };
    case "message_update":
      return { type: "activity", assignmentEpoch };
    case "message_end": {
      const message = yield* decodeAssistantMessage(envelope.message);
      if (!message) return undefined;
      // Bounded once here, to the archive cap: the run keeps less in memory and archives up to
      // this much of a final report.
      const { text, originalSize } = boundOutputText(assistantText(message));
      const model = assistantModel(message);
      return {
        type: "assistant_message",
        assignmentEpoch,
        ...(text && { text, ...(originalSize && { originalSize }) }),
        ...(model && { model }),
        terminal: {
          stopReason: message.stopReason,
          text,
          ...(originalSize && { originalSize }),
          ...(message.errorMessage && { errorMessage: sanitizeDiagnosticText(message.errorMessage, MAX_ERROR_CHARS) }),
        },
      };
    }
    case "tool_execution_start": {
      const { toolCallId, toolName, args } = envelope;
      return { type: "tool_started", assignmentEpoch, toolCallId, toolName, args };
    }
    case "tool_execution_end": {
      // An owned agent tool's content is a delivery envelope for the model; Activity shows its
      // phrased result instead.
      const { toolName, toolCallId, result, isError } = envelope;
      const activity = agentToolActivity(toolName, decodeAgentToolResult(result), isError);
      return {
        type: "tool_finished",
        assignmentEpoch,
        toolCallId,
        toolName,
        isError,
        ...(isCoordinationTool(toolName) ? activity && { activity } : { outputPreview: toolOutputPreview(result) }),
      };
    }
    case "extension_error":
      return { type: "warning", message: envelope.error };
    case "agent_end":
    case "extension_ui_request":
    case "ignored":
    case "message_start":
    case "response":
      return undefined;
  }
  return Fn.absurd(envelope);
});

export const parentContactAckOutcome = (contact: LocalPiContactAck): Effect.Effect<void, SubagentError> =>
  contact.type === "turn_input_barrier_ack" || contact.ok
    ? Effect.void
    : Effect.fail(
        contact.type === "parent_reply_ack"
          ? processError(
              "deliver parent reply to",
              "question_ownership_mismatch",
              "Subagent no longer owns the parent question, so the reply was not applied.",
              { delivery: { status: "question-closed" } },
            )
          : processError(
              "deliver descendant notification to",
              "transport_not_sent",
              "Subagent rejected a descendant notification before queueing it.",
              notSent,
            ),
      );

export const normalizeParentContact = (
  contact: Exclude<LocalPiContact, LocalPiContactAck>,
  assignmentEpoch: number,
  child: Pick<ChildProcessHandle, "sendContactControl">,
): BackendEvent => {
  if (contact.type === "user_input") return { type: "user_input", assignmentEpoch, text: contact.text };
  const { requestId, type } = contact;
  switch (type) {
    case "contact_request":
      return { type: "supervisor_contact", assignmentEpoch, requestId, kind: contact.kind, message: contact.message };
    case "contact_cancel":
      return { type: "parent_question_cancelled", assignmentEpoch, requestId };
    case "proxy_request":
      return {
        type,
        requestId,
        tool: contact.tool,
        argumentsJson: contact.argumentsJson,
        respond: (ok, payloadJson) => child.sendContactControl({ channel: "pi-subagents", type: "proxy_response", requestId, ok, payloadJson }),
      };
    case "proxy_cancel":
      return { type, requestId };
  }
  return Fn.absurd(contact);
};
