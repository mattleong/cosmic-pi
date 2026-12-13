import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as Arr from "effect/Array";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import type { SessionWakeDelivery } from "pi-cosmic-core/host-wake";
import type { SubagentNotifier } from "./protocol.ts";
import { ASK_USER_TOOL_NAME, completionContent, completionNoticeDetails, questionContent, questionNoticeDetails } from "./notices.ts";

/** Whether this session can put a subagent's question to the user as a questionnaire. */
export const canAskUser = (pi: Pick<ExtensionAPI, "getActiveTools">): boolean =>
  invokeHostCallback(() => pi.getActiveTools().includes(ASK_USER_TOOL_NAME), false);

export const COMPLETION_MESSAGE_TYPE = "pi-subagents-completed";
export const QUESTION_MESSAGE_TYPE = "pi-subagents-question";

/** Decides whether a notice starts a parent turn, and learns when one was appended without one. */
export interface NoticeDelivery {
  /** Runs `send` once; it starts a turn only when told to. Reports how Pi took the notice. */
  readonly deliver: (send: (startTurn: boolean) => boolean) => SessionWakeDelivery;
}

const STARTS_TURN: NoticeDelivery = { deliver: (send) => (send(true) ? "woken" : "refused") };

interface HostNotifierOptions {
  /** The parent wake policy; without one every notice starts or steers a turn. */
  readonly delivery?: NoticeDelivery;
}

export function hostNotifier(pi: ExtensionAPI, options: HostNotifierOptions = {}): SubagentNotifier {
  const delivery = options.delivery ?? STARTS_TURN;
  return (notification) => {
    let accepted = false;
    const outcome = delivery.deliver((startTurn) => {
      const message =
        notification.type === "completed"
          ? { customType: COMPLETION_MESSAGE_TYPE, content: completionContent(notification.runs), details: completionNoticeDetails(notification.runs) }
          : { customType: QUESTION_MESSAGE_TYPE, details: questionNoticeDetails(notification), content: questionContent(notification, canAskUser(pi)) };
      accepted = invokeHostCallback(() => {
        pi.sendMessage({ ...message, display: true }, { deliverAs: "steer", triggerTurn: startTurn });
        return true;
      }, false);
      return accepted;
    });
    // Completions need the actual send receipt; a question can also be accepted for later.
    if (notification.type === "question") return { actionAccepted: outcome !== "refused" };
    return { deliveredCompletionKeys: accepted ? Arr.map(notification.runs, (run) => `${run.id}:${run.generation}`) : [] };
  };
}
