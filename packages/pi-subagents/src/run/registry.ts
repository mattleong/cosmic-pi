import { invokeHostCallback } from "pi-cosmic-core/host-session";
import * as Cause from "effect/Cause";
import * as PubSub from "effect/PubSub";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { WriterLeaseService } from "../boundary/writer-lease.ts";
import { runNotFound, type SubagentNotFoundError, type SubagentRuntimeClosedError } from "./errors.ts";
import { peerNotifier } from "./coordination.ts";
import { reportBarrier, type CommitView, type RunRecord, type WithRunLock } from "./internal.ts";
import { sortRuns } from "./projection.ts";
import { projectRunTree } from "./tree.ts";
import { allocateRuntimeNamespace, identityAllocators } from "./identity.ts";
import { sessionClosed } from "./session-owned.ts";
import { WriterPools } from "./writer-pool.ts";
import { emptySessionUsageLedger, retireRunUsageLocked, sessionUsageLocked, takeUnrecordedUsageLocked, type SessionUsageCharge } from "./session-usage.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import type * as Runs from "./model.ts";

/** A single-record change is synchronous; a changed view and its publication cannot be separated by cancellation. */
export const commitViewWith =
  (withLock: WithRunLock, publish: Effect.Effect<void>, isRegistered: (record: RunRecord) => boolean): CommitView =>
  (record, change) =>
    withLock(
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (!isRegistered(record)) return undefined;
          const { view, launch, assignment, warningSlots } = record;
          const result = change();
          if (
            record.view !== view ||
            record.launch.name !== launch.name ||
            record.assignment.epoch !== assignment.epoch ||
            record.warningSlots !== warningSlots
          )
            yield* publish;
          return result;
        }),
      ),
    );

export interface RegistryOptions {
  readonly publish?: (projection: Runs.SubagentProjection) => void;
  /** Subagent usage that earlier runtimes recorded in this session. */
  readonly restoredSessionUsage?: Runs.SubagentUsage | undefined;
  /** Records usage in the session once a run's assignment settles, and at shutdown. */
  readonly recordSessionUsage?: ((charge: SessionUsageCharge) => void) | undefined;
}

const makeRunRegistry = Effect.fn("RunRegistry.make")(function* (options: RegistryOptions) {
  const writerLeases = yield* WriterLeaseService;
  const withLock: WithRunLock = (yield* Semaphore.make(1)).withPermits(1);
  const withCompletionGate = (yield* Semaphore.make(1)).withPermits(1);
  const records = new Map<string, RunRecord>();
  const sessionUsage = emptySessionUsageLedger(options.restoredSessionUsage);
  const recordSessionUsage = (includeActive: boolean) =>
    Effect.sync(() => {
      for (const settled of takeUnrecordedUsageLocked(sessionUsage, records.values(), includeActive))
        invokeHostCallback(() => options.recordSessionUsage?.(settled), undefined);
    });
  const frozenProjection = (revision: number): Runs.SubagentProjection =>
    Object.freeze({ revision, runs: Object.freeze(sortRuns(projectRunTree(records))), sessionUsage: sessionUsageLocked(sessionUsage, records) });
  const projectionRef = yield* SubscriptionRef.make(frozenProjection(0));
  const runtimeNamespace = allocateRuntimeNamespace();
  let closed = false;
  const identities = identityAllocators(runtimeNamespace);
  const publish = Effect.uninterruptible(
    Effect.gen(function* () {
      for (const record of records.values()) {
        const quarantined = record.writerPool?.cleanupQuarantined ? true : undefined;
        if (record.view.writerCleanupQuarantined !== quarantined) record.view = { ...record.view, writerCleanupQuarantined: quarantined };
      }
      if (closed) return;
      const projection = yield* SubscriptionRef.updateAndGet(projectionRef, (current) => frozenProjection(current.revision + 1));
      invokeHostCallback(() => options.publish?.(projection), undefined);
      yield* recordSessionUsage(false);
    }),
  );
  // A direct subscription, not `SubscriptionRef.changes`: that stream turns an interrupted pull into
  // its end, so a cancelled await would surface a stream completion instead of its interruption.
  const waitForRevision = (after: number): Effect.Effect<void, SubagentRuntimeClosedError> =>
    Effect.scoped(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(projectionRef.pubsub);
        while ((yield* PubSub.take(subscription)).revision <= after) {}
      }),
    ).pipe(
      Effect.catchCauseIf(
        (cause) => closed && Cause.hasInterruptsOnly(cause),
        () => Effect.fail(sessionClosed()),
      ),
    );
  const requireRecord = (id: string): Effect.Effect<RunRecord, SubagentNotFoundError> =>
    Effect.suspend(() => {
      const record = records.get(id);
      return record ? Effect.succeed(record) : Effect.fail(runNotFound(id));
    });
  yield* Effect.addFinalizer(() => PubSub.shutdown(projectionRef.pubsub));
  const registered: ReadonlyMap<string, RunRecord> = records;
  return {
    admitLocked: (record: RunRecord, evicted: RunRecord | undefined) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (evicted) {
            retireRunUsageLocked(sessionUsage, evicted);
            records.delete(evicted.view.id);
          }
          records.set(record.view.id, record);
          yield* publish;
        }),
      ),
    context: {
      withLock,
      publish,
      afterReport: reportBarrier(withLock, records),
      commitView: commitViewWith(withLock, publish, (record) => records.get(record.view.id) === record),
      records: registered,
      writerPools: new WriterPools(),
      writerLeases,
      requireRecord,
      sendPeerNotices: peerNotifier(records),
      ...identities,
      sessionUsage,
    },
    runtimeNamespace,
    withCompletionGate,
    waitForRevision,
    currentProjection: () => SubscriptionRef.getUnsafe(projectionRef),
    projection: SubscriptionRef.get(projectionRef),
    isClosed: () => closed,
    retire: withLock(
      Effect.sync(() => {
        closed = true;
      }),
    ),
    flushUsage: withLock(recordSessionUsage(true)),
  };
});

export class RunRegistry extends Context.Service<RunRegistry, Effect.Success<ReturnType<typeof makeRunRegistry>>>()("pi-subagents/run/registry/RunRegistry") {
  static readonly layer = (options: RegistryOptions) => Layer.effect(this, makeRunRegistry(options));
}
