import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { invalidRequest } from "../../src/run/errors.ts";
import { proxyExecutionHandler } from "../../src/run/proxy-execution.ts";
import { runRecordFixture } from "./fixtures/run-context.ts";

type Executor = NonNullable<Parameters<typeof proxyExecutionHandler>[0]["executeProxy"]>;

const decodeFailure = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ code: Schema.String, message: Schema.NonEmptyString })));

const request = (executeProxy: Executor, send: () => Effect.Effect<void> = () => Effect.void) =>
  Effect.gen(function* () {
    const ownerScope = yield* Effect.scope;
    const executions = yield* FiberMap.make<string, void, never>();
    const record = yield* runRecordFixture({ scope: yield* Scope.fork(ownerScope) });
    const handle = proxyExecutionHandler({ ownerScope, executions, executeProxy });
    const responses: Array<{ ok: boolean; payloadJson: string }> = [];
    yield* handle(record, {
      type: "proxy_request",
      tool: "agent_read",
      argumentsJson: "{}",
      requestId: "request",
      respond(ok, payloadJson) {
        responses.push({ ok, payloadJson });
        return send();
      },
    });
    yield* FiberMap.awaitEmpty(executions);
    return responses;
  });

for (const mode of ["throw", "defect"] as const)
  it.effect(`settles a proxy executor ${mode} once without disclosing diagnostics or replaying work`, () =>
    Effect.gen(function* () {
      let attempts = 0;
      const responses = yield* request(() => {
        attempts++;
        const privateError = new Error("private payload".repeat(1000));
        if (mode === "throw") throw privateError;
        return Effect.yieldNow.pipe(Effect.andThen(Effect.die(privateError)));
      });
      expect(attempts).toBe(1);
      expect(responses).toMatchObject([{ ok: false }]);
      const { payloadJson } = responses[0]!;
      expect(decodeFailure(payloadJson).code).toBe("proxy_execution_failed");
      expect(payloadJson).not.toContain("private payload");
      expect(payloadJson.length).toBeLessThan(512);
    }),
  );

it.effect("keeps named proxy refusals distinct from cancellation", () =>
  Effect.gen(function* () {
    const refusal = invalidRequest("agent_unavailable", "The agent is no longer available.");
    const responses = yield* request(() => Effect.fail(refusal));
    expect(responses).toMatchObject([{ ok: false }]);
    expect(decodeFailure(responses[0]!.payloadJson)).toEqual({ code: refusal.code, message: refusal.message });
    expect(yield* request(() => Effect.interrupt)).toEqual([]);
  }),
);

it.effect("never sends a second response when delivery defects after the first send", () =>
  Effect.gen(function* () {
    const responses = yield* request(
      () => Effect.succeed({ content: [] }),
      () => Effect.die(new Error("delivery unconfirmed")),
    );
    expect(responses).toMatchObject([{ ok: true }]);
  }),
);
