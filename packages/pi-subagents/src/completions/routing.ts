import { hasObjectRuntimeType } from "pi-cosmic-core/runtime-values";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import type * as Notifier from "./protocol.ts";
import * as Notices from "./notices.ts";
import { indentQuestionLines } from "../tools/format.ts";
import type { NoticeDetails } from "../messaging/notice-details.ts";
import { formatRunBlock, withInlineReports } from "../tools/run-block.ts";
import { ancestorCompletionKey, completionNotificationKey, deliveredCompletionKeys } from "./claims.ts";
import { isOutcomeUncertain } from "../run/errors.ts";
import type { TurnInputGates } from "../run/turn-input.ts";
import { runLock, type RunAccess, type RunRecord } from "../run/internal.ts";
import { MAX_PARENT_MESSAGE_CHARS } from "../run/limits.ts";
import type { NotificationHandoff } from "./handoff.ts";
import { isActiveRunState, SUBAGENT_ROOT_RUN_ID } from "../run/model.ts";
import { sanitizeOutputText } from "../run/state.ts";

interface RunNotificationRoutingDependencies
  extends Pick<RunAccess, "records" | "withLock" | "afterReport">, Pick<TurnInputGates, "admitTurnInput" | "releaseTurnInput"> {
  readonly handoff: NotificationHandoff;
  readonly notifyHost: (notification: Notifier.SubagentNotification) => Notifier.SubagentNotificationDelivery | undefined | void;
}

const ancestorQuestionMessage = (notification: Extract<Notifier.SubagentNotification, { readonly type: "question" }>): string =>
  sanitizeOutputText(
    `Descendant ${notification.name} (${notification.id}) is waiting for a reply.\n\nQuestion:\n${indentQuestionLines(notification.message, "  ")}\n\nIf it isn't answered yet, answer with agent_send({ to: "${notification.id}", message: "..." }).`,
    32 * 1024,
  );

// The same bounded block a root notice shows, so it always fits the parent message, and the
// whole report when it fits too.
const ancestorCompletionMessage = (run: Notifier.SubagentCompletionNotification): string =>
  sanitizeOutputText(
    withInlineReports(
      `Descendant subagent ${run.outcome === "failed" ? "failed" : "reported"}.\n\n${formatRunBlock(Notices.completionBlock(run))}\n\nUse agent_read for the full run record.`,
      [Notices.inlineCompletionReport(run)],
      MAX_PARENT_MESSAGE_CHARS,
    ),
    MAX_PARENT_MESSAGE_CHARS,
  );

/** Whether the run can take notices once any pending pause request is refused. */
export const keepsTakingNotifications = (record: RunRecord): boolean =>
  isActiveRunState(record.view.state) &&
  record.view.state !== "paused" &&
  record.view.state !== "stopping" &&
  !record.stoppedByParent &&
  record.process?.controls.deliverNotification !== undefined;

const canAcceptNotification = (record: RunRecord): boolean => !record.pauseRequested && keepsTakingNotifications(record);

/** Ancestors that can take a notification about `sourceRunId`, nearest first. */
const notifiableAncestors = (records: ReadonlyMap<string, RunRecord>, sourceRunId: string): ReadonlyArray<RunRecord> => {
  let parentRunId = records.get(sourceRunId)?.view.parentRunId ?? SUBAGENT_ROOT_RUN_ID;
  const candidates: RunRecord[] = [];
  while (parentRunId !== SUBAGENT_ROOT_RUN_ID) {
    const parent = records.get(parentRunId);
    if (!parent) break;
    if (canAcceptNotification(parent)) candidates.push(parent);
    parentRunId = parent.view.parentRunId ?? SUBAGENT_ROOT_RUN_ID;
  }
  return candidates;
};

/** The run that a question from `sourceRunId` reaches first; undefined for the root session. */
export const questionRecipientRunId = (records: ReadonlyMap<string, RunRecord>, sourceRunId: string): string | undefined =>
  notifiableAncestors(records, sourceRunId)[0]?.view.id;

export function notificationRouter(dependencies: RunNotificationRoutingDependencies) {
  const { records, withLock, handoff, admitTurnInput, releaseTurnInput, notifyHost } = dependencies;
  const locked = runLock(withLock);

  const notifyRoot = (notification: Notifier.SubagentNotification): Notifier.SubagentNotificationDelivery | undefined => {
    const delivered = invokeHostCallback<Notifier.SubagentNotificationDelivery | undefined | void>(
      () => notifyHost(notification),
      notification.type === "completed" ? { deliveredCompletionKeys: [] } : { actionAccepted: false },
    );
    return hasObjectRuntimeType(delivered) && delivered !== null ? delivered : undefined;
  };
  // The ancestor that took the notice, false when none did, or "uncertain". Once the root retires,
  // every ancestor is about to stop, so none is tried; a send still waiting for its acknowledgement
  // is abandoned and, like an uncertain one, falls through to the root.
  const deliverToNearestAncestor = (
    sourceRunId: string,
    message: string,
    key: string,
    // The display receipt a nested parent shows for the notice; the message stays what it reads.
    details: NoticeDetails,
    takeLocked?: (recipient: RunRecord) => void,
  ): Effect.Effect<RunRecord | false | "uncertain"> =>
    Effect.suspend(() => {
      const candidates = handoff.isRetiring() ? [] : notifiableAncestors(records, sourceRunId);
      const attempt = (index: number): Effect.Effect<RunRecord | false | "uncertain"> => {
        const candidate = candidates[index];
        if (!candidate || handoff.isRetiring()) return Effect.succeed(false);
        return Effect.acquireUseRelease(
          dependencies.afterReport(candidate).sync(() => {
            const current = records.get(candidate.view.id);
            const deliverNotification = current?.process?.controls.deliverNotification;
            if (current !== candidate || !deliverNotification || !canAcceptNotification(current)) return undefined;
            admitTurnInput(current);
            return { record: current, deliverNotification };
          }),
          (admission) =>
            admission
              ? Effect.raceFirst(
                  Effect.suspend(() => admission.deliverNotification(message, key, details)).pipe(
                    // Recorded while its turn input is still admitted, so it precedes the
                    // recipient's settlement.
                    Effect.tap(() => (takeLocked ? locked.sync(() => takeLocked(admission.record)) : Effect.void)),
                    Effect.as(true),
                  ),
                  handoff.retired.pipe(Effect.as(false)),
                )
              : Effect.succeed(false),
          (admission) => (admission ? releaseTurnInput(admission.record) : Effect.void),
        ).pipe(
          Effect.flatMap((delivered) => (delivered ? Effect.succeed(candidate) : attempt(index + 1))),
          Effect.catchTag("SubagentProcessError", (error) =>
            isOutcomeUncertain(error) && !handoff.isRetiring() ? Effect.succeed("uncertain" as const) : attempt(index + 1),
          ),
          // A defective transport may already have sent the notice. Keep the generation
          // unacknowledged and retry its same deduplication key, not a different recipient.
          Effect.catchDefect(() => Effect.logWarning("Subagent notification delivery failed.").pipe(Effect.as("uncertain" as const))),
          // `attempt` cannot fail, so this only sees the remaining delivery errors.
          Effect.catch(() => attempt(index + 1)),
        );
      };
      return attempt(0);
    });
  return (notification: Notifier.SubagentNotification): Effect.Effect<Notifier.SubagentNotificationDelivery | undefined> => {
    if (
      notification.type === "completed" &&
      Arr.every(notification.runs, (run) => (records.get(run.id)?.view.parentRunId ?? SUBAGENT_ROOT_RUN_ID) === SUBAGENT_ROOT_RUN_ID)
    )
      return Effect.sync(() => notifyRoot(notification));
    if (notification.type === "question")
      return deliverToNearestAncestor(
        notification.id,
        ancestorQuestionMessage(notification),
        `${notification.id}:question:${notification.generation}`,
        Notices.questionNoticeDetails(notification),
      ).pipe(
        Effect.map((delivered) =>
          delivered === "uncertain"
            ? { actionAccepted: false }
            : delivered
              ? { actionAccepted: true, recipientRunId: delivered.view.id }
              : // A retiring root stops the asking run next and names it in the stopped-runs
                // notice, so asking the root to answer it would be misleading.
                handoff.isRetiring()
                ? { actionAccepted: true }
                : notifyRoot(notification),
        ),
      );
    return Effect.forEach(
      notification.runs,
      (run) =>
        deliverToNearestAncestor(run.id, ancestorCompletionMessage(run), ancestorCompletionKey(run), Notices.completionNoticeDetails([run]), (recipient) =>
          handoff.takeReportLocked(recipient, run.id, run.generation),
        ).pipe(
          Effect.map((delivered) => {
            const key = completionNotificationKey(run.id, run.generation);
            // An uncertain send stays unacknowledged for retry, while that ancestor still takes it.
            if (delivered === "uncertain") return undefined;
            if (delivered) return key;
            const runs = [run];
            const rootDelivery = notifyRoot({ type: "completed", runs });
            return deliveredCompletionKeys(rootDelivery, runs).has(key) ? key : undefined;
          }),
        ),
      { concurrency: 4 },
    ).pipe(Effect.map((keys) => ({ deliveredCompletionKeys: Arr.filter(keys, Predicate.isNotUndefined) })));
  };
}
