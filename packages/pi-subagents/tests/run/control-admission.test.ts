import { describe, expect, it } from "@effect/vitest";
import { backendEventHandler } from "../../src/run/events.ts";
import { reportBarrier, snapshotRun } from "../../src/run/internal.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import { yieldUntil } from "pi-cosmic-core/testing";
import { controlOperations, type RunControlMessage } from "../../src/run/control.ts";
import { captureSubagentControlExpectation } from "../../src/run/model.ts";
import { processControlOperations } from "../../src/run/process-lifecycle.ts";
import { resumeOperations } from "../../src/run/resume.ts";
import { DEFAULT_SUBAGENT_NESTING_POLICY } from "../../src/config/schema.ts";
import { subtreeStopper } from "../../src/run/subtree-stop.ts";
import { turnInputGates } from "../../src/run/turn-input.ts";
import { view } from "../fixtures/run-view.ts";
import { backendHandleFixture, makeRunContext, runningAssignment, runRecordFixture, quietDelivery, testSettlement } from "./fixtures/run-context.ts";
import { localServiceFixture, request, runView, withService } from "./fixtures/service-harness.ts";

const userMessage = (text: string): RunControlMessage => ({ answer: text, guidance: text, recordNoticeLocked: () => undefined });

const fixture = Effect.gen(function* () {
  const deliveries: string[] = [];
  const handle = yield* backendHandleFixture();
  const record = yield* runRecordFixture({
    view: view(),
    assignment: runningAssignment(1),
    process: {
      ...handle,
      controls: {
        ...handle.controls,
        reply: (id, message) => Effect.sync(() => void deliveries.push(`${id}: ${message}`)),
        steer: () => Effect.sync(() => void deliveries.push("guidance")),
        interrupt: Effect.sync(() => void deliveries.push("interrupt")),
      },
    },
  });
  const context = yield* makeRunContext({ records: new Map([[record.view.id, record]]) });
  const waiting = yield* Deferred.make<void>();
  const withLock: typeof context.withLock = (effect) => Deferred.succeed(waiting, undefined).pipe(Effect.andThen(context.withLock(effect)));
  const controls = controlOperations({
    ...context,
    withLock,
    afterReport: reportBarrier(withLock, context.records),
    ...turnInputGates(withLock),
    processControls: processControlOperations({ withLock, records: context.records }),
    closeRecordScope: () => Effect.sync(() => void deliveries.push("stop")),
    verifyCleanup: () => Effect.void,
    settle: () => Effect.die("Unexpected settlement"),
    handOnTakenByLocked: () => undefined,
  });
  return { context, controls, deliveries, record, waiting, withLock };
});

describe("captured fleet control authority", () => {
  for (const action of ["reply", "guide", "interrupt", "stop"] as const)
    it.effect(`cancels ${action} before admission without claiming the run`, () =>
      Effect.gen(function* () {
        const { context, controls, deliveries, record, waiting } = yield* fixture;
        const question = { requestId: "question", message: "Proceed?" };
        if (action === "reply") record.activityLocked({ state: "waiting_for_parent", question });
        const queued =
          action === "reply" || action === "guide"
            ? controls.deliver(record.view.id, userMessage("Yes")).pipe(Effect.asVoid)
            : controls[action](record.view.id).pipe(Effect.asVoid);
        const cancel = Effect.gen(function* () {
          const fiber = yield* queued.pipe(Effect.forkScoped({ startImmediately: true }));
          yield* Deferred.await(waiting);
          fiber.interruptUnsafe();
          yield* yieldUntil(() => fiber.pollUnsafe() !== undefined);
        });
        if (action === "reply" || action === "interrupt") {
          const report = yield* Deferred.make<void>();
          record.reportPending = report;
          yield* cancel.pipe(
            Effect.ensuring(
              Effect.sync(() => {
                record.reportPending = undefined;
                Deferred.doneUnsafe(report, Effect.void);
              }),
            ),
          );
        } else yield* context.withLock(cancel);
        expect(deliveries).toEqual([]);
        expect(record.replyPendingRequestId).toBeUndefined();
        expect(record.view.question).toEqual(action === "reply" ? question : undefined);
        expect(record.pauseRequested).toBe(false);
        expect((yield* controls.interrupt(record.view.id)).state).toBe("paused");
      }),
    );

  it.effect("does not reserve an interrupt or answer after the owner retires while queued", () =>
    Effect.gen(function* () {
      const ownerScope = yield* Scope.make();
      const { context, controls, deliveries, record, waiting } = yield* fixture.pipe(Effect.provideService(Scope.Scope, ownerScope));
      const question = { requestId: "question", message: "Proceed?" };
      record.activityLocked({ state: "waiting_for_parent", question });
      const pending = yield* context.withLock(
        Effect.gen(function* () {
          const interrupt = yield* controls.interrupt(record.view.id).pipe(Effect.flip, Effect.forkScoped);
          yield* Deferred.await(waiting);
          yield* Scope.close(ownerScope, Exit.void);
          return interrupt;
        }),
      );
      expect(yield* Fiber.join(pending)).toMatchObject({ _tag: "SubagentRuntimeClosedError" });
      expect(record.pauseRequested).toBe(false);
      expect(yield* controls.deliver(record.view.id, userMessage("Yes")).pipe(Effect.flip)).toMatchObject({ _tag: "SubagentRuntimeClosedError" });
      expect(record.replyPendingRequestId).toBeUndefined();
      expect(record.view.question).toEqual(question);
      expect(deliveries).toEqual([]);
    }),
  );

  it.effect("a late acknowledgement cannot release another reply with the same transport ID", () =>
    Effect.gen(function* () {
      const { record, controls, context } = yield* fixture;
      let identity = 0;
      const receive = backendEventHandler({
        settlement: testSettlement(context),
        allocateQuestionId: () => String(++identity),
        queueQuestionLocked: () => undefined,
        onProxyEvent: () => Effect.void,
      });
      const replyGate = Effect.gen(function* () {
        const sent = yield* Deferred.make<void>();
        const ack = yield* Deferred.make<void>();
        return { sent, ack, reply: Deferred.succeed(sent, undefined).pipe(Effect.andThen(Deferred.await(ack))) };
      });
      const a = yield* replyGate;
      const b = yield* replyGate;
      const handle = yield* backendHandleFixture();
      record.process = { ...handle, controls: { ...handle.controls, reply: (_, text) => (text === "First?" ? a : b).reply } };
      const pendingReply = (message: string, { sent, ack }: typeof a) =>
        Effect.gen(function* () {
          yield* receive(record, { type: "supervisor_contact", assignmentEpoch: 1, kind: "question", requestId: "same", message });
          const replying = yield* controls.deliver(record.view.id, userMessage(message)).pipe(Effect.forkScoped);
          yield* Deferred.await(sent);
          return { acknowledge: Deferred.succeed(ack, undefined).pipe(Effect.andThen(Fiber.join(replying))) };
        });
      const first = yield* pendingReply("First?", a);
      yield* receive(record, { type: "parent_question_cancelled", assignmentEpoch: 1, requestId: "same" });
      const second = yield* pendingReply("Second?", b);
      yield* first.acknowledge;
      const duplicate = yield* controls.deliver(record.view.id, userMessage("Duplicate")).pipe(Effect.result);
      yield* second.acknowledge;
      expect(duplicate).toMatchObject({ _tag: "Failure", failure: { code: "reply_in_flight" } });
    }),
  );

  it.effect("rejects a reply when another question replaces it while admission waits", () =>
    Effect.gen(function* () {
      const { context, controls, deliveries, record, waiting } = yield* fixture;
      record.activityLocked({ state: "waiting_for_parent", question: { requestId: "old-question", message: "Change directory A?" } });
      const expected = captureSubagentControlExpectation(snapshotRun(record));
      const pending = yield* context.withLock(
        Effect.gen(function* () {
          const replying = yield* controls.deliver(record.view.id, userMessage("Yes"), expected).pipe(Effect.flip, Effect.forkScoped);
          yield* Deferred.await(waiting);
          record.activityLocked({ question: { requestId: "new-question", message: "Delete directory B?" } });
          return replying;
        }),
      );
      expect(yield* Fiber.join(pending)).toMatchObject({ code: "run_control_changed" });
      expect(deliveries).toEqual([]);
      expect(record.replyPendingRequestId).toBeUndefined();
      expect(record.view.question?.requestId).toBe("new-question");

      yield* controls.deliver(record.view.id, userMessage("No"), captureSubagentControlExpectation(snapshotRun(record)));
      expect(deliveries).toEqual(["new-question: No"]);
    }),
  );

  for (const action of ["send", "interrupt", "rename", "stop", "stop subtree"] as const)
    it.effect(`rejects queued ${action} after a new assignment takes over`, () =>
      Effect.gen(function* () {
        const { context, controls, deliveries, record, waiting, withLock } = yield* fixture;
        const expected = captureSubagentControlExpectation(snapshotRun(record));
        const stopSubtree = subtreeStopper({ ...context, withLock, stopRun: controls.stop });
        const control = Match.value(action).pipe(
          Match.when("send", () => controls.deliver(record.view.id, userMessage("Old guidance"), expected)),
          Match.when("rename", () => controls.rename(record.view.id, "Old name", expected)),
          Match.when("stop subtree", () => stopSubtree(record.view.id, expected)),
          Match.orElse((other) => controls[other](record.view.id, expected)),
        );
        const pending = yield* context.withLock(
          Effect.gen(function* () {
            const queued = yield* control.pipe(Effect.flip, Effect.forkScoped);
            yield* Deferred.await(waiting);
            record.assignment = runningAssignment(2);
            return queued;
          }),
        );
        expect(yield* Fiber.join(pending)).toMatchObject({ code: "run_control_changed" });
        expect(deliveries).toEqual([]);
        expect(record.view.state).toBe("running");
        expect(record.launch.name).toBe("auth-review");
        expect(record.pauseRequested).toBe(false);
        expect(record.stoppedByParent).toBe(false);
        expect(record.cleanupState.disposition).toBe("none");
      }),
    );

  for (const checkpoint of ["dispatch", "acknowledgement"] as const)
    it.effect(`does not interrupt a successor when the same process resumes before ${checkpoint}`, () =>
      Effect.gen(function* () {
        const context = yield* makeRunContext();
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const gate = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)));
        const deliveries: number[] = [];
        const handle = yield* backendHandleFixture();
        const record = yield* context.newRecord({ view: view(), assignment: runningAssignment(1) });
        const send = Effect.sync(() => void deliveries.push(record.assignment.epoch));
        record.attachProcessLocked({
          ...handle,
          controls: { ...handle.controls, interrupt: checkpoint === "dispatch" ? send : send.pipe(Effect.andThen(gate), Effect.uninterruptible) },
        });
        const processControls = processControlOperations(context);
        const settlement = testSettlement(context, { delivery: quietDelivery });
        const controls = controlOperations({
          ...context,
          ...turnInputGates(context.withLock),
          processControls: {
            ...processControls,
            // Hold the old RPC at either side of the transport's admission check, even
            // after settlement has won the race and requested its cancellation.
            interrupt: (target, claim) => {
              const rpc = processControls.interrupt(target, claim);
              return checkpoint === "dispatch" ? gate.pipe(Effect.andThen(rpc), Effect.uninterruptible) : rpc;
            },
          },
          closeRecordScope: () => Effect.void,
          verifyCleanup: () => Effect.void,
          settle: settlement.settle,
          handOnTakenByLocked: () => undefined,
        });
        const pausing = yield* controls.interrupt(record.view.id).pipe(Effect.forkScoped);
        yield* Deferred.await(entered);
        yield* Effect.gen(function* () {
          yield* settlement.runSettledFromBackend(record, 1, { stopReason: "aborted" });
          expect(record.view.state).toBe("paused");
          yield* context.commitView(record, () => {
            record.beginAssignmentLocked("successor", 1, false);
            record.assignment = runningAssignment(2);
            record.runningLocked(2);
          });
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
        expect(yield* Fiber.join(pausing)).toMatchObject({ state: "paused", assignmentEpoch: 1 });
        expect(deliveries).toEqual(checkpoint === "dispatch" ? [] : [1]);
        expect(snapshotRun(record)).toMatchObject({ state: "running", assignmentEpoch: 2 });
        expect(record.pauseRequested).toBe(false);
      }),
    );

  it.effect("cancels a prepared writer resume waiting to claim its next assignment", () =>
    Effect.gen(function* () {
      const context = yield* makeRunContext();
      const paused = view({ state: "paused", writeIntent: "writer" });
      const cwd = yield* context.writerLeases.canonicalize(paused.cwd);
      const record = yield* context.newRecord({ view: paused, canonicalWriterCwd: cwd });
      record.launch = { ...record.launch, resumeToken: {} };
      const preparing = yield* Deferred.make<void>();
      const prepared = yield* Deferred.make<void>();
      const waiting = yield* Deferred.make<void>();
      const { resume } = resumeOperations({
        ...context,
        writerLeases: {
          ...context.writerLeases,
          canonicalize: () => Deferred.succeed(preparing, undefined).pipe(Effect.andThen(Deferred.await(prepared)), Effect.as(cwd)),
        },
        withLock: (effect) =>
          Effect.suspend(() => {
            if (Deferred.isDoneUnsafe(prepared)) Deferred.doneUnsafe(waiting, Effect.void);
            return context.withLock(effect);
          }),
        currentNesting: Effect.succeed(DEFAULT_SUBAGENT_NESTING_POLICY),
        allocateAssignmentAttemptToken: () => "successor",
        delivery: quietDelivery,
        assignment: { submitPrompt: () => Effect.die("Unexpected prompt"), retainUncertainAssignment: () => Effect.void },
        settlement: testSettlement(context),
        closeRecordScope: () => Effect.void,
        initializeProcess: () => Effect.die("Unexpected spawn"),
        workspaces: { invalidateForResume: () => Effect.succeed(() => undefined), heldLaunchSlots: () => ({ tree: 0, direct: 0 }) },
      });
      const resuming = yield* resume(record.view.id).pipe(Effect.forkScoped);
      yield* Deferred.await(preparing);
      yield* context.withLock(
        Effect.gen(function* () {
          yield* Deferred.succeed(prepared, undefined);
          yield* Deferred.await(waiting);
          resuming.interruptUnsafe();
          yield* yieldUntil(() => resuming.pollUnsafe() !== undefined);
        }),
      );
      expect(snapshotRun(record)).toMatchObject({ state: "paused", assignmentEpoch: 1 });
    }),
  );

  it.effect("rejects a stale resume even after the same process returns to paused", () => {
    const { layer } = localServiceFixture();
    return withService(layer, function* (service) {
      const run = yield* service.start(request());
      const paused = yield* service.interrupt(run.id);
      const expected = captureSubagentControlExpectation(paused);
      const resumed = yield* service.resume(run.id, undefined, expected);
      expect(resumed.assignmentEpoch).toBeGreaterThan(paused.assignmentEpoch);
      const pausedAgain = yield* service.interrupt(run.id);
      expect(pausedAgain.sessionId).toBe(paused.sessionId);
      expect(pausedAgain.reportGeneration).toBe(paused.reportGeneration);
      expect(yield* service.resume(run.id, "Stale input", expected).pipe(Effect.flip)).toMatchObject({ code: "run_control_changed" });
      expect((yield* runView(service, run.id)).state).toBe("paused");
      expect((yield* service.resume(run.id)).state).toBe("running");
    });
  });
});
