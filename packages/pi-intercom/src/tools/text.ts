import * as Arr from "effect/Array";
import * as Str from "effect/String";
import {
  agentMessageDeliveryText,
  agentMessageRecipientState,
} from "pi-cosmic-core/host-agent-messages";
import { countLabel, formatBytes, formatCount } from "pi-cosmic-core/display";
import { sanitizeTerminalLine } from "pi-cosmic-core/security";
import { MAX_MESSAGE_CHARS, MAX_READ_BYTES } from "../transport/protocol.ts";
import type {
  ListedSession,
  SessionListContract,
  SessionReadContract,
  SessionRefusal,
  SessionSendDetails,
  SessionView,
  ToolRefusalCode,
} from "./contract.ts";

/** How the model and the user name a session: its name and id, or just its id. */
export const sessionLabel = (session: SessionView): string => {
  const id = sanitizeTerminalLine(session.sessionId);
  const name = session.name === undefined ? "" : sanitizeTerminalLine(session.name);
  return name ? `session ${JSON.stringify(name)} (${id})` : `session ${id}`;
};

const listedLine = (session: ListedSession): string => {
  const name = session.name === undefined ? "" : sanitizeTerminalLine(session.name);
  return Arr.join(
    [
      `- ${sanitizeTerminalLine(session.sessionId)}`,
      name && ` ${JSON.stringify(name)}`,
      ` in ${sanitizeTerminalLine(session.cwd)}: ${session.state}`,
      session.duplicate ? " (duplicate id; can't be addressed)" : "",
    ],
    "",
  );
};

/** Explanations for the states a session can't describe itself in; a listing explains only those it shows. */
const SILENT_STATE_TEXT = [
  [
    "unavailable",
    "An unavailable session refused to answer and may be reloading or shutting down.",
  ],
  ["unresponsive", "An unresponsive session didn't answer in time and may be busy or stuck."],
  ["unreachable", "An unreachable session may have exited."],
] as const;

export const listText = (result: SessionListContract): string => {
  if (result.sessions.length === 0)
    return "No other live Pi sessions of this user are registered on this machine.";
  const total = result.sessions.length + result.omitted;
  const shown = Arr.filter(SILENT_STATE_TEXT, ([state]) =>
    Arr.some(result.sessions, (session) => session.state === state),
  );
  return Arr.join(
    [
      `${countLabel(total, "other live session")}:`,
      ...Arr.map(result.sessions, listedLine),
      ...(result.omitted > 0 ? [`- and ${result.omitted} more`] : []),
      Arr.join(
        [
          "Message one with session_send using its sessionId.",
          ...Arr.map(shown, ([, text]) => text),
        ],
        " ",
      ),
    ],
    "\n",
  );
};

export const UNCERTAIN_TEXT: Record<
  Extract<SessionSendDetails, { readonly outcome: "uncertain" }>["reason"],
  string
> = {
  timeout: "the session didn't answer in time",
  disconnected: "the connection ended before the session answered",
  protocol: "the session's answer couldn't be read",
};

export const sendText = (result: SessionSendDetails): string =>
  result.outcome === "delivered"
    ? `Delivered to ${sessionLabel(result.session)}. ${agentMessageDeliveryText(agentMessageRecipientState(result.disposition), "It")} A reply, if any, arrives as a message from that session; don't wait for it in a loop.`
    : `The message to ${sessionLabel(result.session)} may or may not have been delivered: ${UNCERTAIN_TEXT[result.reason]}. Don't resend it. Use session_read later to see whether the session responded.`;

export const readText = (result: SessionReadContract): string => {
  const label = Str.capitalize(sessionLabel(result.session));
  if (result.text === undefined) return `${label} is ${result.state} and has no reply yet.`;
  const cut = result.truncated ? ` (cut to the first ${formatBytes(MAX_READ_BYTES)})` : "";
  return `${label} is ${result.state}. Its latest assistant message${cut}:\n\n${result.text}`;
};

const REFUSAL_TEXT: Record<ToolRefusalCode, (to: string, id: string) => string> = {
  session_not_found: (_to, id) =>
    `No other live session has id ${JSON.stringify(id)}. Use session_list to see the sessions you can reach.`,
  session_ambiguous: (_to, id) =>
    `More than one live session has id ${JSON.stringify(id)}, so it can't be addressed. Ask the user to close the duplicate.`,
  session_unreachable: (to) => `Couldn't reach ${to}; it may have exited. Nothing was delivered.`,
  session_unresponsive: (to) =>
    `${to} didn't answer in time; it may be busy or stuck. Nothing was delivered; try again later.`,
  session_unavailable: (to) => `${to} is shutting down or being replaced. Nothing was delivered.`,
  session_receive_disabled: (to) =>
    `${to} has turned off messages from other sessions. Nothing was delivered.`,
  session_message_too_long: () =>
    `The message is longer than ${formatCount(MAX_MESSAGE_CHARS)} characters. Shorten it and send again.`,
};

export const refusalText = (refusal: SessionRefusal): string => {
  const id = sanitizeTerminalLine(refusal.to);
  const label = refusal.session ? sessionLabel(refusal.session) : `session ${id}`;
  return Str.capitalize(REFUSAL_TEXT[refusal.code](label, id));
};
