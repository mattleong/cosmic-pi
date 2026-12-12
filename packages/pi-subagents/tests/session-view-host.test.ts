import { initTheme, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { stripAnsi } from "pi-cosmic-core";
import { extensionApiFixture, piKeybindingsFixture, yieldUntil } from "pi-cosmic-core/testing";
import { fakeCustomSurfaceHost } from "pi-cosmic-ui/testing";
import { beforeAll } from "vitest";
import { openSubagentSessionView } from "../src/boundary/host-session-view.ts";
import { invalidRequest } from "../src/run/errors.ts";
import type { SubagentProjection, SubagentRunView } from "../src/run/model.ts";
import { SubagentService, type SubagentServiceContract } from "../src/run/service.ts";
import type { SubagentTranscriptListener } from "../src/run/transcript.ts";
import { view as runView } from "./fixtures/run-view.ts";
import {
  askParent,
  completeLocalRun,
  localServiceFixture,
  request,
  runView as currentRun,
  withService,
} from "./run/fixtures/service-harness.ts";
import { subagentServiceDouble } from "./tools/fixtures/subagent-service-double.ts";

beforeAll(() => initTheme("dark", false));

const ESC = "\u001b";
const RECOVER = "\u001b[1;3A";
const KEYS = new Map([
  ["app.interrupt", ESC],
  ["app.message.dequeue", RECOVER],
]);
const userMessage = (text: string) => ({ role: "user" as const, content: text, timestamp: 0 });

const fixture = (initial: Partial<SubagentRunView>, controls?: SubagentServiceContract) =>
  Effect.gen(function* () {
    const runId = initial.id ?? "run";
    let projection: SubagentProjection = {
      revision: 1,
      runs: [runView({ id: runId, ...initial })],
    };
    const subscribers = new Set<() => void>();
    const watches: Array<{ readonly listener: SubagentTranscriptListener; closed: boolean }> = [];
    const calls: string[] = [];
    let sendFailure:
      | { readonly message: string; readonly code: string; readonly before: () => void }
      | undefined;
    const stub = subagentServiceDouble({
      watchTranscript: (_id, listener) =>
        Effect.gen(function* () {
          const watch = { listener, closed: false };
          watches.push(watch);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              watch.closed = true;
            }),
          );
        }),
      send: (id, message) => {
        calls.push(`send:${message}`);
        if (sendFailure === undefined)
          return Effect.succeed({
            messageId: "m",
            to: id,
            name: id,
            disposition: "guided" as const,
          });
        sendFailure.before();
        return Effect.fail(invalidRequest(sendFailure.code, sendFailure.message));
      },
      resume: (_id, message) => {
        calls.push(`resume:${message ?? ""}`);
        return Effect.succeed(runView({ id: "run" }));
      },
      interrupt: () => {
        calls.push("interrupt");
        return Effect.succeed(runView({ id: "run", state: "paused" }));
      },
    });
    const service = controls ? { ...controls, watchTranscript: stub.watchTranscript } : stub;
    const keybindings: KeybindingsManager = piKeybindingsFixture({
      matches: (data, id) => KEYS.get(id) === data,
    });
    const surface = fakeCustomSurfaceHost({ columns: 80, rows: 24, keybindings });
    const opened = yield* openSubagentSessionView({
      ctx: surface.ctx,
      events: extensionApiFixture({}).events,
      runId,
      projection: () => projection,
      subscribeProjection: (listener) => {
        subscribers.add(listener);
        return () => subscribers.delete(listener);
      },
      isCurrent: () => true,
      messageRenderer: () => undefined,
      childToolRenderers: () => undefined,
    }).pipe(Effect.provideService(SubagentService, service), Effect.forkScoped);
    yield* yieldUntil(() => surface.pendingMounts === 1);
    surface.mount();
    yield* yieldUntil(() => watches.length === 1);
    const screen = () => surface.overlays.at(-1);
    return {
      opened,
      watches,
      calls,
      subscribers,
      // A gap requests another watch in the same queue, behind all actions submitted so far.
      drain: () => {
        const count = watches.length;
        watches.at(-1)!.listener({ type: "gap" });
        return yieldUntil(() => watches.length > count);
      },
      text: () => stripAnsi(Arr.join(screen()?.render(80) ?? [], "\n")),
      key: (key: string) => screen()?.handleInput?.(key),
      type: (text: string) => {
        for (const key of text) screen()?.handleInput?.(key);
      },
      publish: (run: Partial<SubagentRunView>) => {
        projection = {
          revision: projection.revision + 1,
          runs: [runView({ id: runId, ...run })],
        };
        for (const listener of subscribers) listener();
      },
      /** Refuses sends from now on, after running `before`, such as the run finishing first. */
      failSends: (
        message: string,
        before: () => void = () => undefined,
        code = "agent_unavailable",
      ) => {
        sendFailure = { message, before, code };
      },
    };
  });

describe("a subagent's session view", () => {
  it.effect("watches again when the run gets a new process, and only the new watch draws", () =>
    Effect.gen(function* () {
      const h = yield* fixture({ state: "completed", sessionFile: "/tmp/s.jsonl" });
      h.watches[0]!.listener({
        type: "snapshot",
        messages: [userMessage("first task")],
        live: false,
      });
      expect(h.text()).toContain("first task");

      h.publish({ state: "running", pid: 7 });
      yield* yieldUntil(() => h.watches.length === 2);
      expect(h.watches[0]!.closed).toBe(true);
      h.watches[0]!.listener({ type: "snapshot", messages: [userMessage("stale")], live: false });
      h.watches[1]!.listener({ type: "snapshot", messages: [userMessage("resumed")], live: true });
      expect(h.text()).toContain("resumed");
      expect(h.text()).not.toContain("stale");

      // The same process needs no new watch, and a gap asks for one.
      h.publish({ state: "running", pid: 7, progress: "reading" });
      h.watches[1]!.listener({ type: "gap" });
      yield* yieldUntil(() => h.watches.length === 3);
    }),
  );

  it.effect("keeps queued guidance out of a new question and restores an editable draft", () => {
    const { layer, fake, projections } = localServiceFixture();
    return withService(layer, function* (service) {
      const run = yield* service.start(request());
      const h = yield* fixture(run, service);
      const child = fake.controls[0]!;
      yield* askParent(child, projections, "new-question");
      const waiting = yield* currentRun(service, run.id);

      // Enter sees the old projection. The view updates before the queue drains.
      h.type("Check the tests\r");
      h.publish(waiting);
      yield* h.drain();
      expect(child.sentIpc("parent_reply")).toBe(false);
      expect(child.sent("steer")).toBe(false);
      expect((yield* currentRun(service, run.id)).question).toEqual(waiting.question);

      h.type(" first\r");
      yield* h.drain();
      expect((yield* currentRun(service, run.id)).userGuidance?.latest).toBe(
        "Check the tests first",
      );
    });
  });

  it.effect("does not steer or interrupt a replacement assignment in the same session", () => {
    const { layer, fake } = localServiceFixture();
    return withService(layer, function* (service) {
      const run = yield* service.start(request());
      const h = yield* fixture(run, service);
      yield* service.interrupt(run.id);
      const next = yield* service.resume(run.id);
      h.type("Review the original files\r");
      h.type(ESC);
      h.type("New draft");
      h.publish(next);
      yield* h.drain();
      expect(fake.controls[0]!.sent("steer")).toBe(false);
      expect((yield* currentRun(service, run.id)).state).toBe("running");
      expect(h.text()).toContain("New draft");
      expect(h.text()).not.toContain("the original files");

      // Browsing back to the refused guidance must leave the newer draft intact.
      h.key("\u001b[A");
      h.key("\u001b[A");
      expect(h.text()).toContain("the original files");
      expect(h.text()).not.toContain("New draft");
      h.key("\u001b[B");
      h.type("\r");
      yield* h.drain();
      expect((yield* currentRun(service, run.id)).userGuidance?.latest).toBe("New draft");
    });
  });

  for (const finished of ["same", "later"] as const)
    it.effect(
      `queued guidance reaches the next turn only after the same assignment finishes (${finished})`,
      () => {
        const { layer, fake } = localServiceFixture();
        return withService(layer, function* (service) {
          const run = yield* service.start(request());
          const h = yield* fixture(run, service);
          if (finished === "later") {
            yield* service.interrupt(run.id);
            yield* service.resume(run.id);
          }
          yield* completeLocalRun(service, fake.controls[0]!, run.id, "Finished");
          const completed = yield* currentRun(service, run.id);
          h.type("Verify auth\r");
          h.publish(completed);
          yield* h.drain();
          const latest = yield* currentRun(service, run.id);
          if (finished === "same") {
            expect(latest.state).toBe("running");
            expect(latest.userGuidance?.latest).toBe("Verify auth");
          } else {
            expect(latest.state).toBe("completed");
            expect(h.text()).toContain("Verify auth");
          }
        });
      },
    );

  it.effect(
    "rechecks both automatic and explicit resumes against a newer finished assignment",
    () => {
      const { layer, fake } = localServiceFixture();
      return withService(layer, function* (service) {
        const run = yield* service.start(request());
        const h = yield* fixture(run, service);
        yield* completeLocalRun(service, fake.controls[0]!, run.id, "First");
        const first = yield* currentRun(service, run.id);
        yield* service.resume(run.id);
        yield* completeLocalRun(service, fake.controls[1]!, run.id, "Second");

        // Both the running and finished projections on screen still belong to the first turn.
        h.type("Old guidance\r");
        h.publish(first);
        h.type("Old resume\r");
        yield* h.drain();
        expect((yield* currentRun(service, run.id)).state).toBe("completed");
      });
    },
  );

  it.effect("sends by the run's state, and resumes a run that finished as the message left", () =>
    Effect.gen(function* () {
      const h = yield* fixture({ state: "running", pid: 7 });
      h.type("look at auth\r");
      yield* yieldUntil(() => h.calls.length === 1);

      // The run finishes between the view reading its state and the send reaching it.
      h.failSends("Agent run finished; resume it.", () =>
        h.publish({ state: "completed", sessionFile: "/tmp/s.jsonl" }),
      );
      h.type("and the tests\r");
      yield* yieldUntil(() => h.calls.length === 3);
      h.type("one more\r");
      yield* yieldUntil(() => h.calls.length === 4);
      expect(h.calls).toEqual([
        "send:look at auth",
        "send:and the tests",
        "resume:and the tests",
        "resume:one more",
      ]);
    }),
  );

  it.effect(
    "never resends a message whose acknowledgement was lost, even if the writer then finishes",
    () =>
      Effect.gen(function* () {
        const h = yield* fixture({ state: "running", pid: 7, writeIntent: "writer" });
        h.failSends(
          "Delivery not confirmed",
          () => h.publish({ state: "completed", sessionFile: "/tmp/s.jsonl" }),
          "guidance_outcome_uncertain",
        );
        h.type("please verify\r");
        yield* yieldUntil(() => Fn.pipe(h.text(), Str.includes("Delivery not confirmed")));
        expect(h.calls).toEqual(["send:please verify"]);
      }),
  );

  it.effect("says why a message wasn't delivered and gives the text back", () =>
    Effect.gen(function* () {
      const h = yield* fixture({ state: "running", pid: 7 });
      h.failSends("Agent run is stopping.");
      h.type("too late\r");
      yield* yieldUntil(() => Fn.pipe(h.text(), Str.includes("Agent run is stopping.")));
      expect(h.text()).toContain("too late");
      expect(h.text()).not.toContain("Steering:");
    }),
  );

  it.effect("retires pending steering on confirmed interruption even through a watch gap", () =>
    Effect.gen(function* () {
      const h = yield* fixture({ state: "running", pid: 7 });
      h.type("please review\r");
      yield* h.drain();
      h.watches.at(-1)!.listener({ type: "snapshot", messages: [], live: true });
      expect(h.text()).toContain("please review");
      h.type(ESC);
      yield* h.drain();
      h.publish({ state: "paused", pid: 7 });
      expect(h.text()).not.toContain("please review");
      expect(h.calls).toEqual(["send:please review", "interrupt"]);
      h.key(RECOVER);
      yield* h.drain();
      expect(h.calls).toEqual(["send:please review", "interrupt"]);
      h.type(" again\r");
      yield* h.drain();
      expect(h.calls.at(-1)).toBe("resume:please review again");
    }),
  );

  it.effect("recovers a queue clear only in the owning view, even across a watch restart", () =>
    Effect.gen(function* () {
      const h = yield* fixture({ id: "first", state: "running", pid: 7 });
      const other = yield* fixture({ id: "other", state: "running", pid: 8 });
      h.type("original\r");
      other.type("unrelated\r");
      yield* h.drain();
      h.watches.at(-1)!.listener({ type: "queue_cleared" });
      yield* h.drain();
      h.watches.at(-1)!.listener({ type: "queue_cleared" });
      h.key(RECOVER);
      h.type(" edited\r");
      other.key(RECOVER);
      other.type("draft\r");
      yield* h.drain();
      yield* other.drain();
      expect(h.calls).toEqual(["send:original", "send:original edited"]);
      expect(other.calls).toEqual(["send:unrelated", "send:draft"]);
      expect(other.text()).toContain("unrelated");
    }),
  );

  it.effect("interrupts a working run in place, and leaving ends the watch", () =>
    Effect.gen(function* () {
      const h = yield* fixture({ state: "running", pid: 7 });
      h.type(ESC);
      yield* yieldUntil(() => h.calls.length === 1);
      expect(h.calls).toEqual(["interrupt"]);
      h.publish({ state: "paused", pid: 7 });
      h.type(ESC);
      yield* Fiber.join(h.opened);
      expect(h.watches.at(-1)!.closed).toBe(true);
      expect(h.subscribers.size).toBe(0);
    }),
  );
});
