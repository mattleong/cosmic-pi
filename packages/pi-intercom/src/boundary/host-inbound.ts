import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import { readLatestReply } from "pi-cosmic-core/host-agent-messages";
import { safeTextPrefix } from "pi-cosmic-core/text";
import type { IntercomDelivery } from "../delivery.ts";
import * as Protocol from "../transport/protocol.ts";
import type { IntercomInboundContract } from "../transport/server.ts";

const unavailable = () => Protocol.IntercomRefused.make({ code: "session_unavailable" });

const sessionState = (ctx: ExtensionContext): Protocol.SessionState => (ctx.isIdle() ? "idle" : "busy");

/**
 * Answers peers from the live host session. Each read and delivery happens only while `isCurrent` holds, in the same synchronous callback, so a replaced or
 * shut-down runtime never answers for its successor. Logs name only the disposition or refusal code.
 */
export const hostIntercomInbound = (ctx: ExtensionContext, isCurrent: () => boolean, delivery: Pick<IntercomDelivery, "deliver">): IntercomInboundContract => {
  const read = <A>(evaluate: () => A) =>
    Effect.suspend(() => {
      const value = invokeHostCallback(() => (isCurrent() ? evaluate() : undefined), undefined);
      return value === undefined ? Effect.fail(unavailable()) : Effect.succeed(value);
    });

  const describe = read((): Protocol.Description => {
    const name = ctx.sessionManager.getSessionName();
    return {
      sessionId: safeTextPrefix(ctx.sessionManager.getSessionId(), Protocol.MAX_IDENTITY_CHARS),
      ...(name !== undefined && { name: safeTextPrefix(name, Protocol.MAX_IDENTITY_CHARS) }),
      cwd: safeTextPrefix(ctx.cwd, Protocol.MAX_CWD_CHARS),
      state: sessionState(ctx),
    };
  });

  const readLast = read((): Protocol.LastMessage => readLatestReply(ctx, Protocol.MAX_READ_BYTES));

  const deliver = (message: Protocol.InboundMessage) =>
    Effect.suspend(() => {
      const outcome = invokeHostCallback(() => delivery.deliver(message, isCurrent), Result.fail("session_unavailable" as const));
      return Result.isSuccess(outcome)
        ? Effect.logDebug("Took a message from another session.").pipe(Effect.annotateLogs({ disposition: outcome.success }), Effect.as(outcome.success))
        : Effect.logDebug("Refused a message from another session.").pipe(
            Effect.annotateLogs({ refusal: outcome.failure }),
            Effect.andThen(Effect.fail(Protocol.IntercomRefused.make({ code: outcome.failure }))),
          );
    });

  return { describe, readLast, deliver };
};
