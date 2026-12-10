import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Fn from "effect/Function";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { nodeFilePlatformLayer } from "pi-cosmic-core";
import { findOrUndefined } from "pi-cosmic-core/array";
import type { AskUserOutcome } from "../src/questionnaire/model.ts";
import { SCRIPTED_AWAIT_REFUSAL } from "../src/tools/ask-user-async.ts";
import { withoutRelayMarker } from "./support/extension.ts";
import { makeTuiHost, waitMounted } from "./support/host.ts";
import { installedCodemodeSession } from "./support/installed-session.ts";
import { nativeCodemodeSession } from "./support/native-codemode-session.ts";
import {
  acquireService,
  asyncRequest,
  keyedRequest,
  submitted as submittedOutcome,
} from "./support/questionnaire.ts";

const decodeOutput = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeScripted = Schema.decodeUnknownSync(
  Schema.Struct({ requestId: Schema.String, refusal: Schema.String, status: Schema.String }),
);
const decodeInstalled = Schema.decodeUnknownSync(
  Schema.Struct({ reached: Schema.Boolean, refusal: Schema.String, status: Schema.String }),
);
const literal = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const output = (text: string) => {
  const line = findOrUndefined(Str.split(text, "\n"), Str.startsWith("WORKFLOW_RESULT "));
  expect(line, text).toBeDefined();
  return decodeOutput(Fn.pipe(line!, Str.slice("WORKFLOW_RESULT ".length)));
};
const print = (expression: string) => `text('WORKFLOW_RESULT ' + JSON.stringify(${expression}));`;
const submitted = submittedOutcome({
  key: "choice",
  kind: "choices",
  values: ["a"],
  labels: ["A"],
});

// Opens every questionnaire; "choice" settles with `answer`, any other key stays open.
const answeringService = (answer: Deferred.Deferred<AskUserOutcome>, seen: string[]) =>
  acquireService((input, presence) =>
    Effect.gen(function* () {
      const key = input.questions[0]!.key;
      seen.push(key);
      if (presence) yield* Deferred.succeed(presence.opened, undefined);
      return yield* key === "choice" ? Deferred.await(answer) : Effect.never;
    }),
  );

withoutRelayMarker();

describe("native scripted questionnaire boundary", () => {
  it.live(
    "holds in the session Pi loads from the package entry",
    () =>
      Effect.gen(function* () {
        const host = makeTuiHost();
        const h = yield* installedCodemodeSession(host.ctx.ui);
        // The tools are there for the model, so the script's failures below come from the boundary.
        expect(h.session.getActiveToolNames()).toEqual(
          expect.arrayContaining(["ask_user", "ask_user_async", "ask_user_async_control"]),
        );
        const running = yield* h
          .run(
            `
          let reached;
          try { await tools.ask_user(${literal(keyedRequest("choice"))}); reached = true; }
          catch { reached = false; }
          const admitted = await tools.ask_user_async(${literal(asyncRequest)});
          const requestId = admitted.request.requestId;
          let refusal;
          try { await tools.ask_user_async_control({ action: 'await', requestId }); }
          catch (error) { refusal = String(error?.message ?? error); }
          const cancelled = await tools.ask_user_async_control({ action: 'cancel', requestId });
          ${print("{ reached, refusal, status: cancelled.requests[0].status }")}
        `,
          )
          .pipe(Effect.forkScoped);
        // Admission returns once the questionnaire is on screen.
        yield* waitMounted(host);
        host.mount!();
        const scripted = yield* Fiber.join(running);
        expect(scripted.isError, scripted.text).toBe(false);
        const { reached, refusal, status } = decodeInstalled(output(scripted.text));
        expect(reached).toBe(false);
        expect(refusal).toContain(SCRIPTED_AWAIT_REFUSAL);
        expect(status).toBe("cancelled");
      }).pipe(Effect.provide(nodeFilePlatformLayer)),
    15_000,
  );

  it.live(
    "keeps ask_user out of scripts while the model's own call still asks",
    () =>
      Effect.gen(function* () {
        const seen: string[] = [];
        const answer = yield* Deferred.make<AskUserOutcome>();
        yield* Deferred.succeed(answer, submitted);
        const h = yield* nativeCodemodeSession(yield* answeringService(answer, seen));
        const scripted = yield* h.run(`
          let reached;
          try { await tools.ask_user(${literal(keyedRequest("choice"))}); reached = true; }
          catch { reached = false; }
          ${print("reached")}
        `);
        expect(output(scripted.text)).toBe(false);
        expect(seen).toEqual([]);

        const direct = yield* h.call("ask_user", keyedRequest("choice"));
        expect(direct.isError, direct.text).toBe(false);
        expect(direct.message.details).toEqual(submitted);
        expect(seen).toEqual(["choice"]);
      }).pipe(Effect.provide(nodeFilePlatformLayer)),
    15_000,
  );

  it.live(
    "lets a script admit, inspect, and cancel async questionnaires but refuses its await",
    () =>
      Effect.gen(function* () {
        const seen: string[] = [];
        const answer = yield* Deferred.make<AskUserOutcome>();
        const h = yield* nativeCodemodeSession(yield* answeringService(answer, seen));
        const scripted = yield* h.run(`
          const admitted = await tools.ask_user_async(${literal(asyncRequest)});
          const requestId = admitted.request.requestId;
          let refusal;
          try { await tools.ask_user_async_control({ action: 'await', requestId }); }
          catch (error) { refusal = String(error?.message ?? error); }
          const status = await tools.ask_user_async_control({ action: 'status', requestId });
          ${print("{ requestId, refusal, status: status.requests[0].status }")}
        `);
        expect(scripted.isError, scripted.text).toBe(false);
        const { requestId, refusal, status } = decodeScripted(output(scripted.text));
        expect(refusal).toContain(SCRIPTED_AWAIT_REFUSAL);
        expect(status).toBe("pending");

        // The refused await left the questionnaire open for the model to await directly.
        const awaiting = yield* h
          .call("ask_user_async_control", { action: "await", requestId })
          .pipe(Effect.forkScoped);
        yield* Deferred.succeed(answer, submitted);
        const awaited = yield* Fiber.join(awaiting);
        expect(awaited.isError, awaited.text).toBe(false);
        expect(awaited.message.details).toMatchObject({
          requests: [{ requestId, status: "submitted", outcome: submitted }],
        });

        const cancelling = yield* h.run(`
          const admitted = await tools.ask_user_async(${literal({ ...asyncRequest, ...keyedRequest("later") })});
          const cancelled = await tools.ask_user_async_control({ action: 'cancel', requestId: admitted.request.requestId });
          ${print("cancelled.requests[0].status")}
        `);
        expect(output(cancelling.text)).toBe("cancelled");
        expect(seen).toEqual(["choice", "later"]);
      }).pipe(Effect.provide(nodeFilePlatformLayer)),
    15_000,
  );
});
