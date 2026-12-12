import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Str from "effect/String";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import {
  agentMessageContent,
  type AgentCaller,
  type AgentListResult,
  type AgentMainCapabilities,
  type AgentMainReadout,
  type AgentReadResult,
  type AgentSender,
  type AgentSendResult,
  MAIN_AGENT_ID,
  MAIN_AGENT_SENDER,
  mainListEntry,
  mainReadout,
  MAX_AGENT_TARGETS,
  messageSizeError,
  planRunMessage,
  planUserMessage,
  runListEntry,
  runReadout,
  runSender,
  startingTargetRefusal,
  unavailableMainReadout,
  validateMessageText,
} from "./agent-messaging.ts";
import {
  agentMessageRefusal,
  callerNotRegistered,
  invalidRequest,
  type InvalidSubagentRequestError,
  type SubagentError,
  type SubagentRuntimeClosedError,
  withGuidanceClause,
} from "./errors.ts";
import { runLock, snapshotRun, type RunContext, type RunRecord } from "./internal.ts";
import type { controlOperations } from "./control.ts";
import { requireControlExpectation } from "./control-admission.ts";
import type { AgentMessageWatches } from "./message-watches.ts";
import type { AgentMessageResume } from "./resume.ts";
import {
  type SubagentControlExpectation,
  type SubagentRunView,
  type SubagentSendDelivery,
} from "./model.ts";
import { sortRuns } from "./projection.ts";
import { appendMessageSessionEvent, userNotice } from "./session-events.ts";
import { runSessionOwned } from "./session-owned.ts";
import { projectRunTree } from "./tree.ts";

interface AgentMessageDependencies extends Pick<
  RunContext,
  "ownerScope" | "withLock" | "publish" | "records"
> {
  readonly main?: AgentMainCapabilities | undefined;
  readonly deliverToRun: ReturnType<typeof controlOperations>["deliver"];
  readonly resume: (
    id: string,
    agentMessage: AgentMessageResume,
  ) => Effect.Effect<SubagentRunView, SubagentError>;
  readonly allocateMessageId: () => string;
  /** The published projection's revision; every run state change publishes a newer one. */
  readonly revision: Effect.Effect<number>;
  readonly waitForRevision: (after: number) => Effect.Effect<void, SubagentRuntimeClosedError>;
  /** Waits that a message to their caller ends. */
  readonly messageWatches: Pick<AgentMessageWatches, "recordLocked">;
}

/** How long a message waits for its target to leave `starting` before it is refused. */
const STARTING_TARGET_WAIT = Duration.seconds(5);

// IDs are trimmed like the call headings that show them, so " main" still names main.
const validateTargets = (
  ids: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<string>, InvalidSubagentRequestError> => {
  const unique = [...new Set(Arr.map(ids, (id) => Str.trim(id)))];
  return unique.length > MAX_AGENT_TARGETS
    ? Effect.fail(
        invalidRequest(
          "too_many_targets",
          `Name at most ${MAX_AGENT_TARGETS} agents at once, or omit the IDs to list every agent.`,
        ),
      )
    : Effect.succeed(unique);
};

const recordMessageLocked = (
  record: RunRecord,
  direction: "in" | "out",
  peer: string,
  text: string,
  now: number,
) => {
  record.view = {
    ...record.view,
    lastActivityAt: now,
    sessionEvents: appendMessageSessionEvent(record.view.sessionEvents, direction, peer, text, now),
    messageCount: Math.min(Number.MAX_SAFE_INTEGER, (record.view.messageCount ?? 0) + 1),
  };
};

// Guidance that steers a turn blocked on the run's own question waits behind that question.
const parked = (delivery: SubagentSendDelivery, run: SubagentRunView): boolean =>
  delivery === "guided" && run.state === "waiting_for_parent";

type ClaimedSend =
  | { readonly kind: "main"; readonly sender: AgentSender; readonly main: AgentMainCapabilities }
  | { readonly kind: "resume"; readonly sender: AgentSender }
  | {
      readonly kind: "answer" | "guide";
      /** The sending agent, or undefined for the user, whose messages arrive as bare text. */
      readonly sender: AgentSender | undefined;
      /** The run as the user saw it; the message applies only while it is unchanged. */
      readonly expected?: SubagentControlExpectation | undefined;
    };

/** A claim either admits the message or finds its target still starting. */
type SendClaim = ClaimedSend | { readonly kind: "starting" };

/**
 * `agent_*` messaging: any authenticated agent reaches every agent in the root tree plus `main`.
 * Messages are delivered when sent; nothing waits in a mailbox.
 */
export function agentMessageOperations(dependencies: AgentMessageDependencies) {
  const { ownerScope, withLock, publish, records, main } = dependencies;
  const locked = runLock(withLock);

  // Only the root binds the caller, so a run cannot speak as another agent.
  const resolveSenderLocked = (
    caller: AgentCaller,
  ): Effect.Effect<AgentSender, InvalidSubagentRequestError> => {
    if (caller.kind === "main") return Effect.succeed(MAIN_AGENT_SENDER);
    const record = records.get(caller.runId);
    return record
      ? Effect.succeed(runSender(snapshotRun(record)))
      : Effect.fail(callerNotRegistered(caller.runId));
  };

  const readMain = (): AgentMainReadout | undefined =>
    main
      ? invokeHostCallback<AgentMainReadout | undefined>(() => main.read(), undefined)
      : undefined;

  const list = Effect.fn("SubagentMessages.list")(function* (
    caller: AgentCaller,
  ): Effect.fn.Return<AgentListResult, SubagentError> {
    const mainState = readMain()?.state ?? "unavailable";
    return yield* locked.gen(function* () {
      const sender = yield* resolveSenderLocked(caller);
      const runs = Arr.map(sortRuns(projectRunTree(records)), (view) =>
        runListEntry(view, sender.id),
      );
      return { agents: [mainListEntry(mainState, sender.id), ...runs] };
    });
  });

  // Reads never claim or consume a report, so the parent's delivery is unaffected.
  const read = Effect.fn("SubagentMessages.read")(function* (
    caller: AgentCaller,
    ids: ReadonlyArray<string>,
  ): Effect.fn.Return<AgentReadResult, SubagentError> {
    const selected = yield* validateTargets(ids);
    if (selected.length === 0)
      return yield* invalidRequest("agent_ids_required", "Name at least one agent to read.");
    const mainRead = selected.includes(MAIN_AGENT_ID) ? readMain() : undefined;
    return yield* locked.gen(function* () {
      yield* resolveSenderLocked(caller);
      const views = new Map(Arr.map(projectRunTree(records), (view) => [view.id, view] as const));
      const agents: Array<AgentReadResult["agents"][number]> = [];
      const missingIds: string[] = [];
      for (const id of selected) {
        const record = id === MAIN_AGENT_ID ? undefined : records.get(id);
        const view = views.get(id);
        if (record && view) agents.push(runReadout(record, view));
        else if (id === MAIN_AGENT_ID)
          agents.push(mainRead ? mainReadout(mainRead) : unavailableMainReadout);
        else missingIds.push(id);
      }
      return { agents, missingIds };
    });
  });

  const requireTargetLocked = (to: string) => {
    const record = records.get(to);
    return record
      ? Effect.succeed(record)
      : Effect.fail(
          agentMessageRefusal(
            "agent_not_found",
            withGuidanceClause(
              `Agent ${to} is not in this session`,
              "call agent_read without agentIds for current agent IDs.",
            ),
          ),
        );
  };

  // A run that is starting takes messages once it runs, so a send waits a few seconds for it
  // instead of refusing at once. The revision is read before the state, so a change between them
  // still wakes the wait. The wait holds nothing and ends when the sender is interrupted.
  const waitWhileStarting = Effect.fn("SubagentMessages.waitWhileStarting")(
    function* (id: string) {
      while (true) {
        const observed = yield* dependencies.revision;
        if (!(yield* locked.sync(() => records.get(id)?.view.state === "starting"))) return;
        yield* dependencies.waitForRevision(observed);
      }
    },
    Effect.timeoutOption(STARTING_TARGET_WAIT),
    Effect.asVoid,
  );

  const claimSend = (caller: AgentCaller, to: string, text: string) =>
    locked.gen(function* (): Effect.fn.Return<SendClaim, SubagentError> {
      const sender = yield* resolveSenderLocked(caller);
      if (to === sender.id)
        return yield* agentMessageRefusal(
          "agent_self_target",
          withGuidanceClause(
            "An agent cannot message itself",
            "name another agent from agent_read.",
          ),
        );
      if (to === MAIN_AGENT_ID) {
        if (!main)
          return yield* agentMessageRefusal(
            "agent_unavailable",
            "The main agent cannot receive agent messages in this session.",
          );
        const tooLarge = messageSizeError("main", text);
        if (tooLarge) return yield* tooLarge;
        return { kind: "main", sender, main };
      }
      const record = yield* requireTargetLocked(to);
      const plan = planRunMessage(records, record, sender.id);
      if (plan.kind === "refuse") return yield* agentMessageRefusal(plan.code, plan.message);
      const tooLarge = messageSizeError(plan.kind, text);
      if (tooLarge) return yield* tooLarge;
      if (plan.kind === "starting") return plan;
      return { kind: plan.kind, sender };
    });

  const claimUserSend = (
    to: string,
    expected: SubagentControlExpectation | undefined,
    text: string,
  ) =>
    locked.gen(function* (): Effect.fn.Return<SendClaim, SubagentError> {
      const record = yield* requireTargetLocked(to);
      yield* requireControlExpectation(record, expected);
      const plan = planUserMessage(records, record);
      if (plan.kind === "refuse") return yield* agentMessageRefusal(plan.code, plan.message);
      const tooLarge = messageSizeError(plan.kind, text);
      if (tooLarge) return yield* tooLarge;
      if (plan.kind === "starting") return plan;
      return { kind: plan.kind, sender: undefined, expected };
    });

  // Recorded once delivered, so a wait it ends returns with the message already at its recipient.
  const recordDeliveredLocked = Effect.fn("SubagentMessages.recordDeliveredLocked")(function* (
    sender: AgentSender,
    to: string,
    text: string,
    now: number,
  ) {
    const record = sender.id === MAIN_AGENT_ID ? undefined : records.get(sender.id);
    if (record) recordMessageLocked(record, "out", to, text, now);
    const watched = dependencies.messageWatches.recordLocked(to, sender.id, sender.name, text);
    if (record || watched) yield* publish;
  });

  const commitSend = Effect.fn("SubagentMessages.commitSend")(function* (
    claimed: ClaimedSend,
    to: string,
    text: string,
    messageId: string,
  ): Effect.fn.Return<AgentSendResult, SubagentError> {
    let delivered: Omit<AgentSendResult, "messageId" | "to">;
    if (claimed.kind === "main") {
      const { sender } = claimed;
      const frame = {
        messageId,
        from: sender.id,
        fromName: sender.name,
        to,
        content: agentMessageContent(sender, text),
        text,
      };
      const mainState = yield* Effect.sync(() =>
        invokeHostCallback(() => claimed.main.deliver(frame), "unavailable" as const),
      );
      if (mainState === "unavailable")
        return yield* agentMessageRefusal(
          "agent_unavailable",
          "The main agent's session is no longer accepting messages.",
        );
      delivered = { name: MAIN_AGENT_ID, disposition: "guided", mainState };
    } else if (claimed.kind === "resume") {
      const { sender } = claimed;
      const run = yield* dependencies.resume(to, {
        prompt: agentMessageContent(sender, text),
        recordNoticeLocked: (record, now) =>
          recordMessageLocked(record, "in", sender.id, text, now),
      });
      delivered = { name: run.name, disposition: "resumed", run };
    } else {
      const { sender, kind, expected } = claimed;
      const { run, delivery } = yield* dependencies.deliverToRun(
        to,
        {
          ...(kind === "answer" && { answer: text }),
          guidance: sender ? agentMessageContent(sender, text) : text,
          recordNoticeLocked: (received, applied, now) => {
            if (sender) recordMessageLocked(received, "in", sender.id, text, now);
            else
              received.view = userNotice(
                received.view,
                applied === "answered" ? "Reply" : "Guidance",
                text,
                now,
              );
          },
        },
        expected,
      );
      delivered = {
        name: run.name,
        disposition: delivery,
        ...(parked(delivery, run) && { parked: true }),
        run,
      };
    }
    const { sender } = claimed;
    if (sender) {
      const now = yield* Clock.currentTimeMillis;
      yield* withLock(recordDeliveredLocked(sender, to, text, now));
    }
    return { messageId, to, ...delivered };
  });

  // The claim admits the message under the run lock, so a send that would be refused is refused
  // before any wait; once admitted, delivery commits in the session scope so a cancelled sender
  // never abandons it halfway.
  const deliver = Effect.fn("SubagentMessages.deliver")(function* (
    message: string,
    to: string,
    claim: (text: string) => Effect.Effect<SendClaim, SubagentError>,
  ): Effect.fn.Return<AgentSendResult, SubagentError> {
    const text = yield* validateMessageText(message);
    let claimed = yield* claim(text);
    if (claimed.kind === "starting") {
      yield* waitWhileStarting(to);
      claimed = yield* claim(text);
    }
    if (claimed.kind === "starting") return yield* startingTargetRefusal(to);
    return yield* runSessionOwned(ownerScope, Effect.succeed(claimed), (admitted) =>
      commitSend(admitted, to, text, dependencies.allocateMessageId()),
    );
  });

  return {
    list,
    read,
    send: (caller: AgentCaller, rawTo: string, message: string) => {
      const to = Str.trim(rawTo);
      return deliver(message, to, (text) => claimSend(caller, to, text));
    },
    // The user's Activity message is bare text, never a resume, and checks the captured run.
    sendFromUser: (id: string, message: string, expected?: SubagentControlExpectation) =>
      deliver(message, id, (text) => claimUserSend(id, expected, text)),
  };
}
