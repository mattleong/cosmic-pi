import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Str from "effect/String";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import * as Messages from "./policy.ts";
import {
  agentMessageRefusal,
  callerNotRegistered,
  invalidRequest,
  type InvalidSubagentRequestError,
  type SubagentError,
  type SubagentRuntimeClosedError,
  withGuidanceClause,
} from "../run/errors.ts";
import { runLock, snapshotRun, type RunContext, type RunRecord } from "../run/internal.ts";
import type { controlOperations } from "../run/control.ts";
import { requireControlExpectation } from "../run/control-admission.ts";
import type { AgentMessageWatches } from "./watches.ts";
import type { AgentMessageResume } from "../run/resume.ts";
import { type SubagentControlExpectation, type SubagentRunView, type SubagentSendDelivery } from "../run/model.ts";
import { sortRuns } from "../run/projection.ts";
import { appendMessageSessionEvent, userNotice } from "../run/session-events.ts";
import { runSessionOwned } from "../run/session-owned.ts";
import { projectRunTree } from "../run/tree.ts";

interface AgentMessageDependencies extends Pick<RunContext, "ownerScope" | "withLock" | "publish" | "records" | "afterReport"> {
  readonly main?: Messages.AgentMainCapabilities | undefined;
  readonly deliverToRun: ReturnType<typeof controlOperations>["deliver"];
  readonly resume: (id: string, agentMessage: AgentMessageResume) => Effect.Effect<SubagentRunView, SubagentError>;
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
const validateTargets = (ids: ReadonlyArray<string>): Effect.Effect<ReadonlyArray<string>, InvalidSubagentRequestError> => {
  const unique = [...new Set(Arr.map(ids, (id) => Str.trim(id)))];
  return unique.length > Messages.MAX_AGENT_TARGETS
    ? Effect.fail(invalidRequest("too_many_targets", `Name at most ${Messages.MAX_AGENT_TARGETS} agents at once, or omit the IDs to list every agent.`))
    : Effect.succeed(unique);
};

const recordMessageLocked = (record: RunRecord, direction: "in" | "out", peer: string, text: string, now: number) => {
  record.view = {
    ...record.view,
    lastActivityAt: now,
    sessionEvents: appendMessageSessionEvent(record.view.sessionEvents, direction, peer, text, now),
    messageCount: Math.min(Number.MAX_SAFE_INTEGER, (record.view.messageCount ?? 0) + 1),
  };
};

// Guidance that steers a turn blocked on the run's own question waits behind that question.
const parked = (delivery: SubagentSendDelivery, run: SubagentRunView): boolean => delivery === "guided" && run.state === "waiting_for_parent";

/** `agent_*` messaging: any authenticated agent reaches every agent in the root tree plus `main`. Messages are delivered when sent; nothing waits in a mailbox. */
export function agentMessageOperations(dependencies: AgentMessageDependencies) {
  const { ownerScope, withLock, publish, records, main } = dependencies;
  const locked = runLock(withLock);

  // Only the root binds the caller, so a run cannot speak as another agent.
  const resolveSenderLocked = (caller: Messages.AgentCaller): Effect.Effect<Messages.AgentSender, InvalidSubagentRequestError> => {
    if (caller.kind === "main") return Effect.succeed(Messages.MAIN_AGENT_SENDER);
    const record = records.get(caller.runId);
    return record ? Effect.succeed(Messages.runSender(snapshotRun(record))) : Effect.fail(callerNotRegistered(caller.runId));
  };

  const readMain = (): Messages.AgentMainReadout | undefined =>
    main ? invokeHostCallback<Messages.AgentMainReadout | undefined>(() => main.read(), undefined) : undefined;

  const list = Effect.fn("SubagentMessages.list")(function* (caller: Messages.AgentCaller): Effect.fn.Return<Messages.AgentListResult, SubagentError> {
    const mainState = readMain()?.state ?? "unavailable";
    return yield* locked.gen(function* () {
      const sender = yield* resolveSenderLocked(caller);
      const runs = Arr.map(sortRuns(projectRunTree(records)), (view) => Messages.runListEntry(view, sender.id));
      return { agents: [Messages.mainListEntry(mainState, sender.id), ...runs] };
    });
  });

  // Reads never claim or consume a report, so the parent's delivery is unaffected.
  const read = Effect.fn("SubagentMessages.read")(function* (
    caller: Messages.AgentCaller,
    ids: ReadonlyArray<string>,
  ): Effect.fn.Return<Messages.AgentReadResult, SubagentError> {
    const selected = yield* validateTargets(ids);
    if (selected.length === 0) return yield* invalidRequest("agent_ids_required", "Name at least one agent to read.");
    const mainRead = selected.includes(Messages.MAIN_AGENT_ID) ? readMain() : undefined;
    return yield* locked.gen(function* () {
      yield* resolveSenderLocked(caller);
      const views = new Map(Arr.map(projectRunTree(records), (view) => [view.id, view] as const));
      const agents: Array<Messages.AgentReadResult["agents"][number]> = [];
      const missingIds: string[] = [];
      for (const id of selected) {
        const record = id === Messages.MAIN_AGENT_ID ? undefined : records.get(id);
        const view = views.get(id);
        if (record && view) agents.push(Messages.runReadout(record, view));
        else if (id === Messages.MAIN_AGENT_ID) agents.push(mainRead ? Messages.mainReadout(mainRead) : Messages.unavailableMainReadout);
        else missingIds.push(id);
      }
      return { agents, missingIds };
    });
  });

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

  const claimSend = (to: string, text: string, caller?: Messages.AgentCaller, expected?: SubagentControlExpectation) =>
    dependencies.afterReport(to).gen(function* () {
      const sender = caller && (yield* resolveSenderLocked(caller));
      if (to === sender?.id)
        return yield* agentMessageRefusal("agent_self_target", withGuidanceClause("An agent cannot message itself", "name another agent from agent_read."));
      if (sender && to === Messages.MAIN_AGENT_ID) {
        if (!main) return yield* agentMessageRefusal("agent_unavailable", "The main agent cannot receive agent messages in this session.");
        const tooLarge = Messages.messageSizeError("main", text);
        if (tooLarge) return yield* tooLarge;
        return { kind: "main" as const, sender, main };
      }
      const record = records.get(to);
      if (!record)
        return yield* agentMessageRefusal(
          "agent_not_found",
          withGuidanceClause(`Agent ${to} is not in this session`, "call agent_read without agentIds for current agent IDs."),
        );
      if (!sender) yield* requireControlExpectation(record, expected);
      const plan = Messages.planRunMessage(records, record, sender);
      if (!("kind" in plan)) return yield* plan;
      const tooLarge = Messages.messageSizeError(plan.kind, text);
      if (tooLarge) return yield* tooLarge;
      return { ...plan, expected };
    });

  type ClaimedSend = Exclude<Effect.Success<ReturnType<typeof claimSend>>, { kind: "starting" }>;

  // Recorded once delivered, so a wait it ends returns with the message already at its recipient.
  const recordDeliveredLocked = Effect.fn("SubagentMessages.recordDeliveredLocked")(function* (
    sender: Messages.AgentSender,
    to: string,
    text: string,
    now: number,
  ) {
    const record = sender.id === Messages.MAIN_AGENT_ID ? undefined : records.get(sender.id);
    if (record) recordMessageLocked(record, "out", to, text, now);
    const watched = dependencies.messageWatches.recordLocked(to, sender.id, sender.name, text);
    if (record || watched) yield* publish;
  });

  const commitSend = Effect.fn("SubagentMessages.commitSend")(function* (
    claimed: ClaimedSend,
    to: string,
    text: string,
    messageId: string,
  ): Effect.fn.Return<Messages.AgentSendResult, SubagentError> {
    let delivered: Omit<Messages.AgentSendResult, "messageId" | "to">;
    if (claimed.kind === "main") {
      const { sender } = claimed;
      const frame = { messageId, from: sender.id, fromName: sender.name, to, content: Messages.agentMessageContent(sender, text), text };
      const mainState = yield* Effect.sync(() => invokeHostCallback(() => claimed.main.deliver(frame), "unavailable" as const));
      if (mainState === "unavailable") return yield* agentMessageRefusal("agent_unavailable", "The main agent's session is no longer accepting messages.");
      delivered = { name: Messages.MAIN_AGENT_ID, disposition: "guided", mainState };
    } else if (claimed.kind === "resume") {
      const { sender } = claimed;
      const run = yield* dependencies.resume(to, {
        prompt: Messages.agentMessageContent(sender, text),
        recordNoticeLocked: (record, now) => recordMessageLocked(record, "in", sender.id, text, now),
      });
      delivered = { name: run.name, disposition: "resumed", run };
    } else {
      const { sender, kind, expected } = claimed;
      const { run, delivery } = yield* dependencies.deliverToRun(
        to,
        {
          ...(kind === "answer" && { answer: text }),
          guidance: sender ? Messages.agentMessageContent(sender, text) : text,
          recordNoticeLocked: (received, applied, now) => {
            if (sender) recordMessageLocked(received, "in", sender.id, text, now);
            else received.view = userNotice(received.view, applied === "answered" ? "Reply" : "Guidance", text, now);
          },
        },
        expected,
      );
      delivered = { name: run.name, disposition: delivery, ...(parked(delivery, run) && { parked: true }), run };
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
    caller?: Messages.AgentCaller,
    expected?: SubagentControlExpectation,
  ): Effect.fn.Return<Messages.AgentSendResult, SubagentError> {
    const text = yield* Messages.validateMessageText(message);
    const claim = claimSend(to, text, caller, expected);
    let claimed = yield* claim;
    if (claimed.kind === "starting") {
      yield* waitWhileStarting(to);
      claimed = yield* claim;
    }
    if (claimed.kind === "starting") return yield* Messages.startingTargetRefusal(to);
    return yield* runSessionOwned(ownerScope, Effect.succeed(claimed), (admitted) => commitSend(admitted, to, text, dependencies.allocateMessageId()));
  });

  return {
    list,
    read,
    send: (caller: Messages.AgentCaller, to: string, message: string) => deliver(message, Str.trim(to), caller),
    // The user's Activity message is bare text, never a resume, and checks the captured run.
    sendFromUser: (id: string, message: string, expected?: SubagentControlExpectation) => deliver(message, id, undefined, expected),
  };
}
