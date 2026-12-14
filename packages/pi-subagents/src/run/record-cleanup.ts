import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { requestCleanup, settleCleanup, type CleanupRequest, type CleanupAttempt } from "./cleanup-state.ts";
import * as Scope from "effect/Scope";
import { processError, unconfirmedCleanup } from "./errors.ts";
import { runLock, type RunOwner, type RunAccess, type RunRecord } from "./internal.ts";
import type { WriterPools } from "./writer-pool.ts";
import type { BackendDriver, BackendHandle } from "../backend/model.ts";
import type { SubagentCleanupDiagnostic } from "./model.ts";
import { boundedCleanupDiagnostic, cleanupFailureDiagnostic as failureDiagnostic } from "./cleanup-diagnostic.ts";

interface Claim {
  readonly scope: Scope.Closeable;
  readonly attempt: CleanupAttempt;
  readonly verification?: BackendHandle | undefined;
  readonly spawn?: Deferred.Deferred<void> | undefined;
}

const current = (record: RunRecord, claim: Claim) =>
  record.scope === claim.scope &&
  "token" in record.cleanupState &&
  record.cleanupState.token === claim.attempt.token &&
  (!claim.verification || (record.process === claim.verification && record.cleanupRecovery === claim.verification));

const reclaimWithinBound = (record: RunRecord, reclaim: NonNullable<BackendDriver["reclaimRunState"]>) =>
  reclaim({ parentSessionId: record.launch.parentSessionId, runId: record.view.id }).pipe(
    Effect.timeoutOrElse({
      duration: "5 seconds",
      orElse: () =>
        Effect.fail(processError("reclaim private run state", "run_state_reclaim_timeout", "Timed out while reclaiming private subagent run state.")),
    }),
  );

export function recordCleanup(
  dependencies: RunOwner & Pick<RunAccess, "withLock" | "commitView"> & { readonly writerPools: Pick<WriterPools, "completeReleaseLocked"> },
) {
  const { withLock, commitView, ownerScope, writerPools } = dependencies;
  const locked = runLock(withLock);

  // Install settlement before waiting for the permit. A confirmed deletion retires this
  // generation; only installing a new candidate creates fresh private state to reclaim.
  const reclaim = Effect.fn("SubagentRecordCleanup.reclaim")(function* (record: RunRecord, candidate: boolean) {
    const owner = record.driver.reclaimRunState;
    let claim: symbol | undefined;
    yield* Effect.gen(function* () {
      yield* commitView(record, () => {
        claim = record.claimReclaimLocked(candidate);
      });
      if (claim && owner) yield* reclaimWithinBound(record, owner);
    }).pipe(
      Effect.onExit((exit) => {
        const owned = claim;
        if (!owned) return Effect.void;
        const failure = Exit.isFailure(exit) ? failureDiagnostic("backend-scope", exit.cause) : undefined;
        return commitView(record, () => record.settleReclaimLocked(owned, failure)).pipe(
          Effect.andThen(
            Exit.isFailure(exit)
              ? Effect.logWarning("Could not reclaim private subagent run state.").pipe(Effect.annotateLogs("runId", record.view.id))
              : Effect.void,
          ),
        );
      }),
    );
  });

  const markCleanupPending = (record: RunRecord, scope = record.scope) =>
    commitView(record, () => {
      if (record.scope !== scope) return;
      record.markCleanupPendingLocked();
    });

  // Candidate success can be committed without detaching only while no stop has withdrawn handover.
  const cleared = (record: RunRecord, claim: Claim, handover = false) =>
    commitView(record, () => {
      if (!current(record, claim)) return false;
      if (handover && record.cleanupState.phase !== "candidate") return false;
      record.cleanupState = settleCleanup(record.cleanupState, claim.attempt.token, "success");
      record.processClearedLocked(handover);
      return true;
    });

  const quarantine = (record: RunRecord, diagnostic: SubagentCleanupDiagnostic, claim: Claim, recoverableProcess?: BackendHandle) =>
    commitView(record, () => {
      if (!current(record, claim)) return undefined;
      record.writerPool?.quarantineLocked(record.view.id, diagnostic.phase === "writer-lease");
      record.cleanupState = settleCleanup(record.cleanupState, claim.attempt.token, recoverableProcess ? "retryable" : "manual");
      const evidence = boundedCleanupDiagnostic(diagnostic);
      record.quarantineLocked(evidence, recoverableProcess);
      return evidence;
    }).pipe(
      Effect.flatMap((evidence) =>
        evidence
          ? Effect.logWarning("Subagent cleanup remains quarantined.").pipe(Effect.annotateLogs({ runId: record.view.id, cleanupPhase: evidence.phase }))
          : Effect.void,
      ),
    );

  const detachWriterPoolAfterCleanup = Effect.fn("SubagentRecordCleanup.detachWriterPoolAfterCleanup")(function* (record: RunRecord, claim: Claim) {
    const pool = yield* locked.sync(() => (current(record, claim) ? record.writerPool : undefined));
    if (!pool) return;
    if (pool.state === "preparing") yield* Deferred.await(pool.preparationSettled).pipe(Effect.ignore);
    const release = yield* locked.gen(function* () {
      if (!current(record, claim) || record.writerPool !== pool) return undefined;
      if (pool.leaseCleanupUncertain)
        return yield* processError(
          "release writer lease",
          "writer_lease_cleanup_uncertain",
          "Writer lease cleanup is uncertain; its commit cannot be retried.",
          unconfirmedCleanup,
        );
      const releasing = pool.detachAfterCleanupLocked(record.view.id);
      if (!pool.members.has(record.view.id)) record.writerPool = undefined;
      return releasing;
    });
    if (!release) return;
    yield* Scope.close(release, Exit.void);
    yield* locked.sync(() => {
      if (!current(record, claim) || record.writerPool !== pool) return;
      if (writerPools.completeReleaseLocked(pool, record.view.id)) record.writerPool = undefined;
    });
  });

  const scopeFailure = (record: RunRecord, claim: Claim, cause: Cause.Cause<unknown>) => {
    const process = record.process;
    const verifier = process?.cleanupVerifier;
    const diagnostics = Arr.map(cause.reasons, (reason) => verifier?.diagnostic(reason));
    const allAttested = diagnostics.length > 0 && Arr.every(diagnostics, (diagnostic) => diagnostic !== undefined);
    const recoverable =
      allAttested &&
      verifier?.canVerify() === true &&
      Arr.every(
        diagnostics,
        (diagnostic) => diagnostic?.phase === "process-exit" || diagnostic?.phase === "process-group" || diagnostic?.phase === "descendant-groups",
      );
    return quarantine(
      record,
      allAttested && diagnostics[0] ? diagnostics[0] : failureDiagnostic("backend-scope", cause),
      claim,
      recoverable ? process : undefined,
    );
  };

  const perform = Effect.fn("SubagentRecordCleanup.perform")(function* (record: RunRecord, claim: Claim) {
    const { scope, verification, spawn, attempt } = claim;
    if (spawn) yield* Deferred.await(spawn);
    yield* markCleanupPending(record, scope);
    if (verification) {
      const observed = yield* Effect.exit(
        verification.cleanupVerifier?.verify ?? Effect.fail({ phase: "backend-scope" as const, message: "Cleanup verifier is unavailable." }),
      );
      if (Exit.isFailure(observed)) {
        const reason = observed.cause.reasons[0];
        const diagnostic = reason && Cause.isFailReason(reason) ? reason.error : failureDiagnostic("backend-scope", observed.cause);
        const recoverable =
          Arr.every(observed.cause.reasons, Cause.isFailReason) && diagnostic.phase !== "backend-scope" && diagnostic.phase !== "descendant-snapshot";
        return yield* quarantine(record, record.view.cleanup?.diagnostic ?? diagnostic, claim, recoverable ? verification : undefined);
      }
    } else if (attempt.phase !== "releasing") {
      // The first close is the only evidence: a cached Scope.close success cannot lift quarantine.
      const closed = yield* Effect.exit(Scope.close(scope, Exit.void));
      if (Exit.isFailure(closed)) return yield* scopeFailure(record, claim, closed.cause);
      if (attempt.phase === "candidate" && (yield* cleared(record, claim, true))) return undefined;
    }
    const detached = yield* Effect.exit(detachWriterPoolAfterCleanup(record, claim));
    if (Exit.isFailure(detached)) return yield* quarantine(record, failureDiagnostic("writer-lease", detached.cause), claim);
    yield* cleared(record, claim);
    return undefined;
  });

  // Only claim-to-fork is masked, inside the permit. The session cleanup scope outlives
  // operation retirement and leaf-first shutdown, so even the first caller is just a joiner.
  // Shutdown itself waits under its finalizer mask: spawn and preparation settle on owner
  // exit, local process exit/group checks each allow 2s, and private-state reclaim allows
  // 5s. There is no safe overall deadline for a scope finalizer or a filesystem lease
  // commit: abandoning either could make an occupied checkout appear free.
  const runAttempt = Effect.fn("SubagentRecordCleanup.runAttempt")(function* (record: RunRecord, scope: Scope.Closeable, request: CleanupRequest) {
    const attempt = yield* withLock(
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (record.scope !== scope) return undefined;
          const recovery = record.cleanupRecovery;
          if (request === "verify" && (!recovery || recovery !== record.process || record.writerPool?.leaseCleanupUncertain)) return undefined;
          const token = Symbol();
          const next = requestCleanup(record.cleanupState, request, token);
          if (!("token" in next) || next.token !== token) {
            record.cleanupState = next;
            return record.cleanupWorker;
          }
          const claim: Claim = {
            scope,
            attempt: next,
            verification: next.phase === "verifying" ? recovery : undefined,
            spawn: record.backendSpawnAttempt?.scope === scope ? record.backendSpawnAttempt.settled : undefined,
          };
          // Start masked only through installing recovery; perform must take this lock
          // before it can commit. A closed scope returns an already-interrupted fiber
          // without running recovery, so never publish that attempt or replace its waiters.
          const worker = yield* perform(record, claim).pipe(
            Effect.interruptible,
            Effect.onError((cause) => quarantine(record, record.view.cleanup?.diagnostic ?? failureDiagnostic("backend-scope", cause), claim)),
            Effect.forkIn(ownerScope, { uninterruptible: true }),
          );
          if (!worker.pollUnsafe()) {
            record.cleanupState = next;
            if (next.phase === "verifying") record.cleanupSettlement = Deferred.makeUnsafe<"confirmed" | "quarantined">();
            record.cleanupWorker = worker;
          }
          return worker;
        }),
      ),
    );
    if (attempt) yield* Fiber.join(attempt);
  });

  const closeRecordScope = (record: RunRecord, scope = record.scope) => runAttempt(record, scope, "close");
  const closeCandidateScope = (record: RunRecord) => runAttempt(record, record.scope, "candidate");
  const verifyCleanup = (record: RunRecord) => runAttempt(record, record.scope, "verify");

  const closeExitedScope = Effect.fn("SubagentRecordCleanup.closeExitedScope")(function* (record: RunRecord, scope: Scope.Closeable) {
    while (true) {
      const initializing = yield* locked.sync(() =>
        record.scope !== scope || (record.cleanupState.phase !== "idle" && record.cleanupState.phase !== "owed")
          ? ("stale" as const)
          : record.initialization?.settled,
      );
      if (initializing === "stale") return;
      if (!initializing) break;
      yield* Deferred.await(initializing);
    }
    yield* closeRecordScope(record, scope);
  });

  return {
    reclaimRecordRunState: (record: RunRecord) => reclaim(record, false),
    reclaimCandidateRunState: (record: RunRecord) => reclaim(record, true),
    markCleanupPending,
    closeRecordScope,
    closeCandidateScope,
    verifyCleanup,
    closeExitedScope,
  };
}

export type RunRecordCleanup = ReturnType<typeof recordCleanup>;
