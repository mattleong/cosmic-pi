import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { expect, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Fn from "effect/Function";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Str from "effect/String";
import * as TestClock from "effect/testing/TestClock";
import { issueMessageStyleProblems } from "pi-code-previews/testing";
import { nodeFilePlatformLayer, synchronousRandomHex } from "pi-cosmic-core";
import { afterEach, describe, test, vi } from "vitest";
import { frameMessage, INTERCOM_MESSAGE_TYPE } from "../src/delivery.ts";
import {
  contractEnvelope,
  decodeSessionToolDetails,
  SESSION_TOOL,
  ToolRefusalCodeSchema,
  type SessionToolDetails,
} from "../src/tools/contract.ts";
import { OwnerLiveness } from "../src/registry/store.ts";
import { DESCRIBE_DEADLINE } from "../src/transport/client.ts";
import { IntercomRefused, MAX_MESSAGE_CHARS } from "../src/transport/protocol.ts";
import { IntercomInbound, serveIntercom } from "../src/transport/server.ts";
import {
  listSessions,
  readSession,
  RELOAD_RETRY_DELAY,
  sendToSession,
  SessionToolRefusal,
} from "../src/tools/sessions.ts";
import { refusalIssue, uncertainIssue } from "../src/tools/summary.ts";
import {
  assistantEntry,
  hangingListener,
  harness,
  onlyRecord,
  sessionRuntime,
  sharedAgentDirectory,
  writeForeignRecord,
  type SessionRuntimeServices,
} from "./support/session-harness.ts";
import { listenAt, relay } from "./support/raw-peer.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

// Each test runs several sessions over real sockets, which take seconds on a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

const detailsOf = (result: AgentToolResult<unknown>): SessionToolDetails => {
  const decoded = decodeSessionToolDetails(result.details);
  return Option.getOrThrowWith(decoded, () => new Error("The result has no session tool details."));
};

/** Two sessions of one user: `a` is the caller, `b` the other session. */
const twoSessions = Effect.gen(function* () {
  const shared = yield* sharedAgentDirectory();
  const a = yield* harness({ shared, sessionId: "session-a", sessionName: "api work" });
  yield* a.start();
  const b = yield* harness({ shared, sessionId: "session-b", sessionName: "web work" });
  yield* b.start();
  return { shared, a, b };
});

const unnamedSession = (sessionId: string) => ({ sessionId, name: undefined, cwd: "/project" });

/**
 * A clock whose retry wait reports that it began and lasts until `release` is done; every other
 * sleep, such as a call's deadline, passes through to `base`.
 */
const heldRetryClock = (
  base: Clock.Clock,
  waiting: Deferred.Deferred<void>,
  release: Deferred.Deferred<void>,
): Clock.Clock => ({
  currentTimeMillisUnsafe: () => base.currentTimeMillisUnsafe(),
  currentTimeMillis: base.currentTimeMillis,
  currentTimeNanosUnsafe: () => base.currentTimeNanosUnsafe(),
  currentTimeNanos: base.currentTimeNanos,
  monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
  monotonicTimeNanos: base.monotonicTimeNanos,
  sleep: (duration) =>
    Duration.equals(duration, Duration.fromInputUnsafe(RELOAD_RETRY_DELAY))
      ? Effect.andThen(Deferred.succeed(waiting, undefined), Deferred.await(release))
      : base.sleep(duration),
});

layer(nodeFilePlatformLayer)("intercom session tools", (it) => {
  it.effect("lists other live sessions, marking silent ones and duplicate ids", () =>
    Effect.gen(function* () {
      const { shared, a } = yield* twoSessions;
      yield* writeForeignRecord(a, "silent");
      yield* writeForeignRecord(a, "twin");
      yield* writeForeignRecord(a, "twin");
      yield* writeForeignRecord(a, "dead", { pid: 99_999_999 });

      const twin = yield* harness({ shared, sessionId: "live-twin", sessionName: "twin one" });
      yield* twin.start();
      const other = yield* harness({ shared, sessionId: "live-twin", sessionName: "twin two" });
      yield* other.start();

      const result = yield* a.callTool(SESSION_TOOL.list, {});
      const details = detailsOf(result);

      expect(result.structuredContent).toEqual(details);
      if (details.tool !== SESSION_TOOL.list) throw new Error("Expected a listing.");
      // Only sessions that answered can be addressed, so only they count as duplicates.
      expect(
        Arr.map(details.sessions, ({ sessionId, name, state, duplicate }) => ({
          sessionId,
          name,
          state,
          duplicate,
        })),
      ).toEqual([
        { sessionId: "silent", name: undefined, state: "unreachable", duplicate: false },
        { sessionId: "twin", name: undefined, state: "unreachable", duplicate: false },
        { sessionId: "twin", name: undefined, state: "unreachable", duplicate: false },
        { sessionId: "live-twin", name: "twin one", state: "idle", duplicate: true },
        { sessionId: "live-twin", name: "twin two", state: "idle", duplicate: true },
        { sessionId: "session-b", name: "web work", state: "idle", duplicate: false },
      ]);
    }),
  );

  it.effect("addresses the one session that answers among records sharing its id", () =>
    Effect.gen(function* () {
      const { shared, a, b } = yield* twoSessions;
      // A suspended Pi with the same session id left a record nothing answers for.
      yield* writeForeignRecord(a, "session-b");
      b.setBranch([assistantEntry("The web tests pass.")]);

      const delivered = yield* a.callTool(SESSION_TOOL.send, { to: "session-b", message: "Hi." });
      const read = yield* a.callTool(SESSION_TOOL.read, { to: "session-b" });

      expect(detailsOf(delivered)).toMatchObject({ outcome: "delivered", disposition: "woken" });
      expect(b.sendMessage).toHaveBeenCalledTimes(1);
      expect(detailsOf(read)).toMatchObject({ text: "The web tests pass." });

      // A second session that answers under the same id makes it ambiguous.
      const twin = yield* harness({ shared, sessionId: "session-b", sessionName: "web twin" });
      yield* twin.start();
      const refused = yield* a.callTool(SESSION_TOOL.send, { to: "session-b", message: "Hi." });
      expect(detailsOf(refused)).toMatchObject({ outcome: "refused", code: "session_ambiguous" });
      expect(b.sendMessage).toHaveBeenCalledTimes(1);
      expect(twin.sendMessage).not.toHaveBeenCalled();
    }),
  );

  it.effect("tells sessions that don't answer in time from ones nothing answers for", () =>
    Effect.gen(function* () {
      const paths = yield* Path.Path;
      const shared = yield* sharedAgentDirectory();
      const a = yield* sessionRuntime(unnamedSession("session-a"), "From a.", shared);
      const socket = paths.join(shared.base, "stuck.sock");
      const stuck = yield* hangingListener(socket);
      yield* writeForeignRecord(shared, "stuck", { socket });
      yield* writeForeignRecord(shared, "stuck", { socket });
      yield* writeForeignRecord(shared, "gone");
      // Each call's deadline runs on the test clock, moved once every describe has connected.
      const pastDeadline = <X, E>(
        effect: Effect.Effect<X, E, SessionRuntimeServices>,
        connections: number,
      ) =>
        Effect.gen(function* () {
          const fiber = yield* effect.pipe(
            Effect.provideService(OwnerLiveness, () => Effect.succeed("alive")),
            Effect.provide(a.context),
            Effect.result,
            Effect.forkChild,
          );
          yield* stuck.arrived(connections);
          yield* TestClock.adjust(DESCRIBE_DEADLINE);
          return yield* Fiber.join(fiber);
        });

      const listed = yield* pastDeadline(listSessions(), 2);
      const sent = yield* pastDeadline(sendToSession("stuck", "Hello."), 4);

      expect(
        Arr.map(Result.getOrThrow(listed).sessions, ({ sessionId, state, duplicate }) => ({
          sessionId,
          state,
          duplicate,
        })),
      ).toEqual([
        { sessionId: "gone", state: "unreachable", duplicate: false },
        { sessionId: "stuck", state: "unresponsive", duplicate: false },
        { sessionId: "stuck", state: "unresponsive", duplicate: false },
      ]);
      expect(Result.isFailure(sent) && sent.failure).toMatchObject({
        code: "session_unresponsive",
      });
    }),
  );

  it.effect("asks whether an owner runs only for sessions that don't answer", () =>
    Effect.gen(function* () {
      const shared = yield* sharedAgentDirectory();
      const a = yield* sessionRuntime(unnamedSession("session-a"), "From a.", shared);
      yield* sessionRuntime(unnamedSession("session-b"), "From b.", shared);
      const silentPid = 99_999_998;
      const deadPid = 99_999_999;
      yield* writeForeignRecord(shared, "silent", { pid: silentPid });
      yield* writeForeignRecord(shared, "dead", { pid: deadPid });
      const asked: Array<number> = [];
      const fromA = <X, E>(effect: Effect.Effect<X, E, SessionRuntimeServices>) =>
        effect.pipe(
          Effect.provideService(OwnerLiveness, ({ pid }) =>
            Effect.sync(() => {
              asked.push(pid);
              return pid === deadPid ? "dead" : "alive";
            }),
          ),
          Effect.provide(a.context),
        );

      const listed = yield* fromA(listSessions());
      expect(Arr.map(listed.sessions, ({ sessionId, state }) => ({ sessionId, state }))).toEqual([
        { sessionId: "session-b", state: "idle" },
        { sessionId: "silent", state: "unreachable" },
      ]);
      expect(Arr.sort(asked, Order.Number)).toEqual([silentPid, deadPid]);

      asked.length = 0;
      expect(yield* fromA(sendToSession("session-b", "Hello."))).toMatchObject({
        outcome: "delivered",
      });
      expect(yield* fromA(readSession("session-b"))).toMatchObject({ text: "From b." });
      expect(asked).toEqual([]);

      // A session that seems gone is tried once more after a short wait on the live clock.
      const refusal = yield* fromA(sendToSession("dead", "Hello.")).pipe(
        TestClock.withLive,
        Effect.flip,
      );
      expect(refusal).toBeInstanceOf(SessionToolRefusal);
      expect(refusal).toMatchObject({ code: "session_not_found" });
      expect(Arr.dedupe(asked)).toEqual([deadPid]);
    }),
  );

  it.effect("delivers to and reads from a session that reloads under its id meanwhile", () =>
    Effect.gen(function* () {
      const shared = yield* sharedAgentDirectory();
      const a = yield* sessionRuntime(unnamedSession("session-a"), "From a.", shared);
      const start = (sessionId: string, replyText: string) =>
        sessionRuntime(unnamedSession(sessionId), replyText, shared);

      /**
       * Runs `operation` from `a` while its target reloads: nothing answers for the target until
       * the first attempt has been refused, and `reload` then brings the replacement up.
       */
      const duringReload = <X, E, Y, F>(
        operation: Effect.Effect<X, E, SessionRuntimeServices>,
        reload: Effect.Effect<Y, F, Scope.Scope>,
      ) =>
        Effect.gen(function* () {
          const waiting = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const clock = heldRetryClock(yield* Clock.Clock, waiting, release);
          const fiber = yield* operation.pipe(
            Effect.provideService(OwnerLiveness, () => Effect.succeed("alive")),
            Effect.provide(a.context),
            Effect.provideService(Clock.Clock, clock),
            Effect.result,
            Effect.forkChild,
          );
          // An operation that never waits to retry ends with its first attempt's refusal.
          yield* Effect.raceFirst(Deferred.await(waiting), Fiber.await(fiber));
          const replacement = yield* reload;
          yield* Deferred.succeed(release, undefined);
          return { result: Result.getOrThrow(yield* Fiber.join(fiber)), replacement };
        });

      // The old runtime has removed its record and its replacement hasn't written one yet.
      const replaced = yield* Scope.make();
      const old = yield* start("session-b", "From the old b.").pipe(Scope.provide(replaced));
      yield* Scope.close(replaced, Exit.void);
      const sent = yield* duringReload(
        sendToSession("session-b", "Hello."),
        start("session-b", "From the new b."),
      );
      expect(sent.result).toMatchObject({ outcome: "delivered" });
      expect(old.sendMessage).not.toHaveBeenCalled();
      expect(sent.replacement.sendMessage).toHaveBeenCalledOnce();

      // A record whose listener has already closed, as the old one is during a reload.
      yield* writeForeignRecord(shared, "session-c");
      const read = yield* duringReload(
        readSession("session-c"),
        start("session-c", "From the new c."),
      );
      expect(read.result).toMatchObject({ text: "From the new c." });

      // The old runtime is still listening but closing, so it refuses before it is replaced.
      const closing = yield* Scope.make();
      const leaving = yield* start("session-d", "From the old d.").pipe(Scope.provide(closing));
      yield* leaving.close;
      const resent = yield* duringReload(
        sendToSession("session-d", "Hello again."),
        Scope.close(closing, Exit.void).pipe(Effect.andThen(start("session-d", "From the new d."))),
      );
      expect(resent.result).toMatchObject({ outcome: "delivered" });
      expect(leaving.sendMessage).not.toHaveBeenCalled();
      expect(resent.replacement.sendMessage).toHaveBeenCalledOnce();
    }),
  );

  it.effect("delivers a message that wakes an idle session and queues for a busy one", () =>
    Effect.gen(function* () {
      const { a, b } = yield* twoSessions;

      const woken = yield* a.callTool(SESSION_TOOL.send, {
        to: "session-b",
        message: "Can you rerun the web tests?",
      });

      expect(detailsOf(woken)).toMatchObject({ outcome: "delivered", disposition: "woken" });
      const [sent, options] = b.sendMessage.mock.calls[0] ?? [];
      expect(options).toMatchObject({ triggerTurn: true });
      expect(sent).toMatchObject({
        customType: INTERCOM_MESSAGE_TYPE,
        display: true,
        details: {
          from: { sessionId: "session-a", name: "api work", cwd: a.base },
          text: "Can you rerun the web tests?",
        },
      });
      // The model reads the frame alone; the display text rides in details.
      expect(sent?.content).toBe(
        frameMessage({
          from: { sessionId: "session-a", name: "api work", cwd: a.base },
          messageId: "unused",
          text: "Can you rerun the web tests?",
        }),
      );

      b.setIdle(false);
      const queued = yield* a.callTool(SESSION_TOOL.send, {
        to: "session-b",
        message: "Also lint.",
      });
      expect(detailsOf(queued)).toMatchObject({ outcome: "delivered", disposition: "queued" });
      expect(b.sendMessage.mock.calls[1]?.[1]).toMatchObject({ triggerTurn: false });
    }),
  );

  it.effect("names the addressee as soon as its id resolves, before the call settles", () =>
    Effect.gen(function* () {
      const shared = yield* sharedAgentDirectory();
      const a = yield* sessionRuntime(unnamedSession("session-a"), "From a.", shared);
      yield* sessionRuntime(
        { sessionId: "session-b", name: "web work", cwd: "/project" },
        "From b.",
        shared,
      );
      const resolved: Array<{ readonly sessionId: string; readonly name?: string }> = [];
      const remember = (session: { readonly sessionId: string; readonly name?: string }) => {
        resolved.push(session);
      };

      yield* sendToSession("session-b", "Hello.", remember).pipe(Effect.provide(a.context));
      yield* readSession("session-b", remember).pipe(Effect.provide(a.context));

      expect(resolved).toMatchObject([
        { sessionId: "session-b", name: "web work" },
        { sessionId: "session-b", name: "web work" },
      ]);
    }),
  );

  it.effect("reads another session's latest assistant text without disturbing it", () =>
    Effect.gen(function* () {
      const { a, b } = yield* twoSessions;
      b.setBranch([assistantEntry("The web tests pass.")]);

      const result = yield* a.callTool(SESSION_TOOL.read, { to: "session-b" });

      expect(result.structuredContent).toMatchObject({
        tool: SESSION_TOOL.read,
        session: { sessionId: "session-b", name: "web work" },
        text: "The web tests pass.",
        truncated: false,
        state: "idle",
      });
      expect(b.sendMessage).not.toHaveBeenCalled();
    }),
  );

  it.effect("refuses unknown, duplicate, and unreachable sessions", () =>
    Effect.gen(function* () {
      const { a } = yield* twoSessions;
      yield* writeForeignRecord(a, "twin");
      yield* writeForeignRecord(a, "twin");
      yield* writeForeignRecord(a, "silent");
      const refusal = (tool: string, to: string) =>
        Effect.map(a.callTool(tool, { to, message: "Hello." }), (result) => {
          expect(result.isError).toBe(true);
          const details = detailsOf(result);
          return "code" in details ? details.code : undefined;
        });

      expect(yield* refusal(SESSION_TOOL.send, "session-a")).toBe("session_not_found");
      expect(yield* refusal(SESSION_TOOL.send, "nobody")).toBe("session_not_found");
      // Twins that both stay silent can't be addressed either.
      expect(yield* refusal(SESSION_TOOL.read, "twin")).toBe("session_unreachable");
      expect(yield* refusal(SESSION_TOOL.send, "silent")).toBe("session_unreachable");
      expect(yield* refusal(SESSION_TOOL.read, "silent")).toBe("session_unreachable");
    }),
  );

  it.effect("tells a session that refuses from one nothing answers for", () =>
    Effect.gen(function* () {
      const { a } = yield* twoSessions;
      const paths = yield* Path.Path;
      const socket = paths.join(a.shared.base, "reloading.sock");
      const token = synchronousRandomHex(32);
      const unavailable = Effect.fail(IntercomRefused.make({ code: "session_unavailable" }));
      // Among records sharing an id, each attempt first describes every one of them.
      let described = 0;
      yield* serveIntercom({ socket, token }).pipe(
        Effect.provideService(IntercomInbound, {
          describe: Effect.andThen(
            Effect.sync(() => (described += 1)),
            unavailable,
          ),
          deliver: () => unavailable,
          readLast: unavailable,
        }),
      );
      // Silent twins on both sides of the refusing record, whatever order the listing takes.
      for (let index = 0; index < 3; index += 1) yield* writeForeignRecord(a, "reloading");
      yield* writeForeignRecord(a, "reloading", { socket, token });
      for (let index = 0; index < 3; index += 1) yield* writeForeignRecord(a, "reloading");

      const listed = detailsOf(yield* a.callTool(SESSION_TOOL.list, {}));
      const listedDescribes = described;
      const sent = detailsOf(
        yield* a.callTool(SESSION_TOOL.send, { to: "reloading", message: "Hi." }),
      );
      const read = detailsOf(yield* a.callTool(SESSION_TOOL.read, { to: "reloading" }));

      if (listed.tool !== SESSION_TOOL.list) throw new Error("Expected a listing.");
      expect(
        Arr.sort(
          Arr.map(
            Arr.filter(listed.sessions, ({ sessionId }) => sessionId === "reloading"),
            ({ state }) => state,
          ),
          Order.String,
        ),
      ).toEqual(["unavailable", ...Array.from({ length: 6 }, () => "unreachable")]);
      // A session that keeps refusing is tried once more, then reported.
      expect(sent).toMatchObject({ outcome: "refused", code: "session_unavailable" });
      expect(read).toMatchObject({ outcome: "refused", code: "session_unavailable" });
      expect(described - listedDescribes).toBe(4);
    }),
  );

  it.effect("reports a send whose connection drops mid-request as uncertain", () =>
    Effect.gen(function* () {
      const { a, b } = yield* twoSessions;
      const paths = yield* Path.Path;
      const socket = paths.join(a.shared.base, "drop.sock");
      const recipient = yield* onlyRecord(
        Effect.map(b.records, (records) =>
          Arr.filter(records, ({ sessionId }) => sessionId === "session-b"),
        ),
      );
      // The relay drops both ends once a `Deliver` request goes out, as a recipient dying would.
      yield* relay(
        socket,
        recipient.socket,
        (data) => !Fn.pipe(data, Str.includes('"tag":"Deliver"')),
      );
      yield* writeForeignRecord(a, "flaky", { socket, token: recipient.token });

      const result = yield* a.callTool(SESSION_TOOL.send, { to: "flaky", message: "Hello." });

      expect(result.isError).not.toBe(true);
      expect(detailsOf(result)).toMatchObject({ outcome: "uncertain", reason: "disconnected" });
    }),
  );

  it.effect("refuses a send whose connection drops before the request goes out", () =>
    Effect.gen(function* () {
      const { a } = yield* twoSessions;
      const paths = yield* Path.Path;
      const socket = paths.join(a.shared.base, "early.sock");
      yield* listenAt(socket, (connection) => {
        connection.once("data", () => connection.destroy());
      });
      yield* writeForeignRecord(a, "early", { socket });

      const result = yield* a.callTool(SESSION_TOOL.send, { to: "early", message: "Hello." });

      expect(result.isError).toBe(true);
      expect(detailsOf(result)).toMatchObject({ outcome: "refused", code: "session_unreachable" });
    }),
  );

  it.effect("prepares arguments leniently and refuses an overlong message without cutting it", () =>
    Effect.gen(function* () {
      const { a, b } = yield* twoSessions;
      const prepare = (name: string, args: Readonly<Record<string, string>>) =>
        a.tool(name).prepareArguments?.(args);
      const overlong = {
        to: "session-b",
        message: Fn.pipe("x", Str.repeat(MAX_MESSAGE_CHARS + 1)),
      };
      const longest = { to: "session-b", message: Fn.pipe("y", Str.repeat(MAX_MESSAGE_CHARS)) };

      // Preparation leaves the length to the tool, whose refusal tells the model to shorten it.
      expect(prepare(SESSION_TOOL.send, overlong)).toEqual(overlong);
      const refused = yield* a.callTool(SESSION_TOOL.send, overlong);
      expect(detailsOf(refused)).toMatchObject({ code: "session_message_too_long" });
      expect(b.sendMessage).not.toHaveBeenCalled();
      const delivered = yield* a.callTool(SESSION_TOOL.send, longest);
      expect(detailsOf(delivered)).toMatchObject({ outcome: "delivered" });
      expect(b.sendMessage.mock.calls[0]?.[0].content).toContain(longest.message);

      expect(() => prepare(SESSION_TOOL.send, { sessionId: "session-b", message: "Hi." })).toThrow(
        "sessionId",
      );
      expect(() => prepare(SESSION_TOOL.read, { to: " " })).toThrow();
    }),
  );

  it.effect("keeps session_send out of codemode scripts", () =>
    Effect.gen(function* () {
      const { a } = yield* twoSessions;
      expect(a.tool(SESSION_TOOL.send).exposure).toBe("model-only");
      expect(a.tool(SESSION_TOOL.list).exposure ?? "direct").toBe("direct");
      expect(a.tool(SESSION_TOOL.read).exposure ?? "direct").toBe("direct");
    }),
  );

  it.effect("cancels /intercom list without notifying when the original turn ends", () =>
    Effect.gen(function* () {
      const a = yield* harness();
      yield* a.start();
      const socket = (yield* Path.Path).join(a.base, "stuck.sock");
      const stuck = yield* hangingListener(socket);
      yield* writeForeignRecord(a, "stuck", { socket });

      const command = yield* Effect.fromNullishOr(a.host.commands.get("intercom"));
      const controller = new AbortController();
      const pending = command.handler("list", {
        ...a.ctx,
        get signal() {
          return controller.signal.aborted ? undefined : controller.signal;
        },
      });
      yield* stuck.arrived(1);
      controller.abort();

      // Cancellation settles before the live runtime's describe deadline.
      yield* Effect.promise(() => Promise.resolve(pending)).pipe(
        Effect.timeout("1 second"),
        TestClock.withLive,
      );
      expect(a.notify).not.toHaveBeenCalled();
    }),
  );

  it.effect("lists sessions and toggles receiving from /intercom", () =>
    Effect.gen(function* () {
      const { a, b } = yield* twoSessions;

      yield* a.command("list");
      expect(String(a.notify.mock.calls[0]?.[0])).toContain("web work");

      yield* a.command("receive off");
      // Asking for the state leaves it unchanged.
      yield* a.command("receive");
      const refused = yield* b.callTool(SESSION_TOOL.send, { to: "session-a", message: "Hi." });
      expect(detailsOf(refused)).toMatchObject({ code: "session_receive_disabled" });
      yield* a.command("receive on");
      const delivered = yield* b.callTool(SESSION_TOOL.send, { to: "session-a", message: "Hi." });
      expect(detailsOf(delivered)).toMatchObject({ outcome: "delivered" });
    }),
  );
});

describe("intercom session tool issues", () => {
  test("words every refusal and uncertainty as a short issue", () => {
    const session = { sessionId: "session-b", name: "web work", cwd: "/work/web" };
    const issues = [
      ...Arr.flatMap(ToolRefusalCodeSchema.literals, (code) =>
        Arr.map([SESSION_TOOL.send, SESSION_TOOL.read], (tool) =>
          refusalIssue({
            ...contractEnvelope,
            tool,
            outcome: "refused",
            code,
            to: "session-b",
            session,
          }),
        ),
      ),
      uncertainIssue({
        ...contractEnvelope,
        tool: SESSION_TOOL.send,
        outcome: "uncertain",
        session,
        reason: "timeout",
      }),
    ];
    expect(Arr.flatMap(issues, ({ message }) => issueMessageStyleProblems(message))).toEqual([]);
  });
});
