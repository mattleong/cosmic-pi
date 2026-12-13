import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Scheduler from "effect/Scheduler";
import { expect, it, vi } from "vitest";
import { ASYNC_MESSAGE_TYPE, ASYNC_RECEIPT_TYPE, acceptsAsyncMessage, captureHistoricalDeliveries, hostAsyncDelivery } from "../src/boundary/host-delivery.ts";
import type { AsyncQuestionnaireSnapshot } from "../src/questionnaire/async-model.ts";
import { extensionApiFixture, extensionContextFixture } from "pi-cosmic-core/testing";
import { AskUserHostError } from "../src/questionnaire/errors.ts";
import { hostile } from "./support/questionnaire.ts";

const throwSecret = () => {
  throw new Error("secret-raw-error");
};
const entry = (id: string) => ({ id, parentId: null, timestamp: "2026-01-01T00:00:00.000Z" });

const message = (generation: string, deliveryId: string) => ({ role: "custom", customType: ASYNC_MESSAGE_TYPE, details: { generation, deliveryId } });
const snapshot: AsyncQuestionnaireSnapshot = {
  requestId: "r",
  deliveryId: "r-answer",
  independentWork: "Inspect",
  blockedWork: "Implement",
  status: "submitted",
  delivery: "sending",
  outcome: { outcome: "submitted", answers: [{ key: "k", kind: "custom", text: "safe\u001b[31m", note: "note\u001b[31m" }] },
};

it("retains historical answers on the active branch while rejecting late old queued messages", () => {
  const ctx = extensionContextFixture({
    sessionManager: {
      getBranch: () => [
        { ...entry("receipt"), type: "custom", customType: ASYNC_RECEIPT_TYPE, data: { version: 1, generation: "old", deliveryId: "valid" } },
        {
          ...entry("foreign"),
          type: "custom_message",
          customType: "other",
          content: "",
          display: false,
          details: { generation: "old", deliveryId: "foreign" },
        },
      ],
    },
  });
  const historical = captureHistoricalDeliveries(ctx);
  expect(acceptsAsyncMessage(message("old", "valid"), "new", historical)).toBe(true);
  expect(acceptsAsyncMessage(message("different", "valid"), "new", historical)).toBe(false);
  expect(acceptsAsyncMessage(message("old", "queued-late"), "new", historical)).toBe(false);
  expect(acceptsAsyncMessage(message("new", "current"), "new", historical)).toBe(true);
  expect(acceptsAsyncMessage({ role: "custom", customType: "other" }, "new", historical)).toBe(true);
  expect(acceptsAsyncMessage({ role: "assistant" }, "new", historical)).toBe(true);
});

it("malformed metadata and unavailable historical branch reads fail closed", () => {
  const ctx = extensionContextFixture({
    sessionManager: {
      getBranch: () => {
        throw new Error("unavailable");
      },
    },
  });
  const historical = captureHistoricalDeliveries(ctx);
  expect(acceptsAsyncMessage(message("old", "valid"), undefined, historical)).toBe(false);
  expect(acceptsAsyncMessage({ role: "custom", customType: ASYNC_MESSAGE_TYPE, details: { generation: "new" } }, "new", historical)).toBe(false);
  expect(acceptsAsyncMessage({ role: "custom", customType: ASYNC_MESSAGE_TYPE, details: hostile({}, "generation") }, "new", historical)).toBe(false);
});

effectIt.effect("the host message uses stable correlation, strips controls, and is revoked before publication", () =>
  Effect.gen(function* () {
    const sendMessage = vi.fn<ExtensionAPI["sendMessage"]>();
    const pi = extensionApiFixture({ sendMessage, appendEntry: vi.fn() });
    let active = true;
    const send = hostAsyncDelivery(pi, "generation", () => active);
    yield* send(snapshot);
    expect(sendMessage.mock.calls[0]?.[0]).toMatchObject({
      customType: ASYNC_MESSAGE_TYPE,
      details: { generation: "generation", deliveryId: snapshot.deliveryId, requestId: snapshot.requestId },
    });
    expect(sendMessage.mock.calls[0]?.[0].content).not.toContain("\u001b");
    expect(sendMessage.mock.calls[0]?.[1]).toEqual({ deliverAs: "steer", triggerTurn: true });
    active = false;
    const revoked = yield* Effect.flip(send(snapshot));
    expect(revoked).toBeInstanceOf(AskUserHostError);
    expect(revoked).toMatchObject({ operation: "deliver" });
    expect(sendMessage).toHaveBeenCalledOnce();
  }),
);

effectIt.effect("does not send into a replacement if the receipt write retires the session", () =>
  Effect.gen(function* () {
    let active = true;
    const sendMessage = vi.fn<ExtensionAPI["sendMessage"]>();
    const pi = extensionApiFixture({
      sendMessage,
      appendEntry: () => {
        active = false;
      },
    });
    expect(yield* Effect.flip(hostAsyncDelivery(pi, "generation", () => active)(snapshot))).toBeInstanceOf(AskUserHostError);
    expect(sendMessage).not.toHaveBeenCalled();
  }),
);

effectIt.effect.each(["appendEntry", "sendMessage"] as const)("a throwing %s produces a redacted typed failure", (failing) =>
  Effect.gen(function* () {
    const sendMessage = vi.fn<ExtensionAPI["sendMessage"]>();
    const pi = extensionApiFixture({
      appendEntry: failing === "appendEntry" ? throwSecret : vi.fn(),
      sendMessage: failing === "sendMessage" ? throwSecret : sendMessage,
    });
    const error = yield* Effect.flip(hostAsyncDelivery(pi, "generation", () => true)(snapshot));
    expect(error).toBeInstanceOf(AskUserHostError);
    expect(error).toMatchObject({ operation: "deliver" });
    expect(`${error.message} ${error.operation}`).not.toContain("secret-raw-error");
    if (failing === "appendEntry") expect(sendMessage).not.toHaveBeenCalled();
  }),
);

it("retirement at any scheduler yield cannot let an authorized delivery reach the host", () => {
  const tasks: Array<() => void> = [];
  let resumed = false;
  // Yield before every operation after the first. A resumed fiber spends one operation unwinding
  // its yield, so each queued task advances exactly one real operation.
  const scheduler: Scheduler.Scheduler = {
    executionMode: "async",
    shouldYield: (fiber) => fiber.currentOpCount > (resumed ? 2 : 1),
    makeDispatcher: () => ({ scheduleTask: (task) => tasks.push(task), flush: () => undefined }),
  };
  let active = true;
  let checked = false;
  const hostCalls: Array<{ readonly call: string; readonly active: boolean }> = [];
  const pi = extensionApiFixture({
    appendEntry: () => hostCalls.push({ call: "receipt", active }),
    sendMessage: () => hostCalls.push({ call: "message", active }),
  });
  const send = hostAsyncDelivery(pi, "generation", () => {
    checked = true;
    return active;
  });
  const fiber = Effect.runFork(send(snapshot), { scheduler });
  resumed = true;
  if (checked) active = false;
  for (let task = tasks.shift(), steps = 0; task && steps < 1_000; task = tasks.shift(), steps++) {
    task();
    if (checked) active = false;
  }
  // Retirement immediately follows the authority check, so delivery must complete in that step.
  expect(hostCalls).toEqual([
    { call: "receipt", active: true },
    { call: "message", active: true },
  ]);
  const exit = fiber.pollUnsafe();
  expect(exit !== undefined && Exit.isSuccess(exit)).toBe(true);
});
