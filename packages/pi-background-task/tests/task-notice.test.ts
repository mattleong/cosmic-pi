import type {
  AgentBeforeSettleEvent,
  AgentBeforeSettleEventResult,
  BeforeAgentStartEvent,
  BoundaryContextPreview,
  ExtensionAPI,
  SessionBoundaryDraft,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { it as effectIt } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fn from "effect/Function";
import * as Predicate from "effect/Predicate";
import * as Str from "effect/String";
import { applyPresentationSettings } from "pi-code-previews/testing";
import {
  agentBeforeSettleEventFixture,
  extensionContextFixture,
  keybindingHintsFixture,
  plainTheme,
  recordingExtensionHost,
} from "pi-cosmic-core/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  registerSubagentTaskNoticeDelivery,
  taskNoticeContent,
  taskNoticeMessage,
} from "../src/boundary/host-notice.ts";
import { LogBuffer, readLogBuffer } from "../src/task/log-buffer.ts";
import type { BackgroundTaskNotice, BackgroundTaskStatus } from "../src/task/model.ts";
import { combinedLogOutput, recentOutput } from "../src/tools/log-page.ts";
import {
  TASK_NOTICE_MESSAGE_TYPE,
  taskNoticeDetails,
  type TaskNoticeDetails,
} from "../src/task/notice.ts";
import { renderTaskNotice } from "../src/ui/notice-message.ts";
import { taskLogSlice, taskStatus } from "./support/task-service-double.ts";

type ContextMessage = BoundaryContextPreview["contextMessages"][number];

const failed = taskStatus({
  id: "task-0000000001",
  name: "tests",
  command: "API_KEY=FAKE_SECRET_123 pnpm test",
  state: "failed",
  startedAt: 1_000,
  endedAt: 124_000,
  exitCode: 1,
  failureCause: "FAIL tests/auth.test.ts > rejects expired tokens",
});

const failedNotice: BackgroundTaskNotice = {
  task: failed,
  recent: taskLogSlice(failed.id, "failed", [
    { stream: "stdout", text: "token=FAKE_SECRET_456\n" },
    { stream: "stderr", text: " FAIL tests/auth.test.ts > rejects expired tokens\n" },
  ]),
  retained: true,
};

let restore = () => {};
afterEach(() => restore());

describe("background task exit notices", () => {
  it("names the task, how it ended, and its newest output, without credentials", () => {
    const content = taskNoticeContent(failedNotice);
    for (const fact of [failed.id, "tests", "exit code 1", "2m 3s", "[stderr]  FAIL", "logs"])
      expect(content).toContain(fact);
    expect(content).not.toContain("FAKE_SECRET");
  });

  it("redacts before clipping a long output line and before storing notice metadata", () => {
    const logs = new LogBuffer()
      .append("stderr", "password=", 1, 16_000)
      .append("stderr", Fn.pipe("x", Str.repeat(5_000)), 2, 16_000)
      .append("stderr", "FAKE_SECRET_789\n", 3, 16_000);
    const recent = readLogBuffer(failed.id, logs, "failed", { tailLines: 20 });
    const message = taskNoticeMessage({
      ...failedNotice,
      task: { ...failed, name: "token=FAKE_SECRET_NAME", cwd: "/tmp/password=FAKE_SECRET_DIR" },
      recent,
    });
    expect(message.details.tail).toContain("password=");
    expect(message.details.task.command).toContain("pnpm test");
    expect(JSON.stringify(message)).not.toContain("FAKE_SECRET");
    // Explicit reads and waits still return the actual output.
    expect(combinedLogOutput(recent.events)).toContain("FAKE_SECRET_789");
    expect(recentOutput(recent)).toContain("FAKE_SECRET_789");
  });

  it("withholds an evicted line's suffix but keeps the following output", () => {
    const logs = new LogBuffer()
      .append("stdout", "password=", 1, 4_096)
      .append("stdout", "FAKE_SECRET_PARTIAL\nready\n", 2, 4_096)
      .dropOldest();
    const recent = readLogBuffer(failed.id, logs, "failed", { tailLines: 20 });
    const message = taskNoticeMessage({ ...failedNotice, recent });
    expect(message.content).toContain("ready");
    expect(message.details.tail).toContain("ready");
    expect(JSON.stringify(message)).not.toContain("FAKE_SECRET");
  });

  it("points to logs only while the task's record is still listed", () => {
    const readLogs = `action "logs"`;
    expect(taskNoticeContent(failedNotice)).toContain(readLogs);
    const cleared = taskNoticeContent({ ...failedNotice, retained: false });
    expect(cleared).not.toContain(readLogs);
    expect(cleared).toContain("rejects expired tokens");
  });
});

// Stored details, including shapes this renderer can't read.
type StoredNoticeDetails =
  | TaskNoticeDetails
  | { readonly task: Pick<TaskNoticeDetails["task"], "id"> }
  | string
  | undefined;

const renderNotice = (details: StoredNoticeDetails, expanded: boolean, content: string) =>
  Arr.join(
    renderTaskNotice(
      {
        role: "custom",
        timestamp: 0,
        customType: TASK_NOTICE_MESSAGE_TYPE,
        display: true,
        content,
        details,
      },
      { ...keybindingHintsFixture, expanded, outputPad: 0 },
      plainTheme,
    )?.render(120) ?? [],
    "\n",
  );

describe("background task notice rendering", () => {
  it.each(["compact", "preview"] as const)(
    "renders a %s notice whose details can't be read, keeping its message for expansion",
    (style) => {
      restore = applyPresentationSettings({ toolCallCollapsedStyle: style });
      const content = taskNoticeContent(failedNotice);
      for (const details of [undefined, { task: { id: failed.id } }, "not details"]) {
        const collapsed = renderNotice(details, false, content);
        expect(collapsed).not.toBe("");
        expect(collapsed).not.toContain("rejects expired tokens");
        expect(renderNotice(details, true, content)).toContain("rejects expired tokens");
      }
      expect(renderNotice(taskNoticeDetails(failed, ""), false, content)).toContain("tests");
    },
  );

  it.each(["compact", "preview"] as const)(
    "expands a %s notice to its output and task, never the agent's next step or credentials",
    (style) => {
      restore = applyPresentationSettings({ toolCallCollapsedStyle: style });
      const message = taskNoticeMessage(failedNotice);
      // The agent reads exactly the notice text; display output rides in details.
      expect(message.content).toBe(taskNoticeContent(failedNotice));
      expect(message.details.tail).toContain("rejects expired tokens");
      expect(message.details.tail).not.toContain("FAKE_SECRET");
      const expanded = renderNotice(message.details, true, message.content);
      for (const fact of ["rejects expired tokens", failed.id, failed.cwd])
        expect(expanded).toContain(fact);
      // The notice tells the agent how to read more output; the user never sees that step.
      expect(expanded).not.toContain(`action "logs"`);
      expect(expanded).not.toContain("FAKE_SECRET");
    },
  );

  it("expands a notice stored without display output to the text the agent read", () => {
    const content = taskNoticeContent(failedNotice);
    const { tail: _tail, ...stored } = taskNoticeMessage(failedNotice).details;
    expect(renderNotice(stored, true, content)).toContain("Cause: FAIL");
  });
});

const contextNotice = (): ContextMessage => ({
  role: "custom",
  customType: TASK_NOTICE_MESSAGE_TYPE,
  content: "A task finished.",
  display: true,
  timestamp: 0,
});

const settleEvent = (
  contextMessages: ReadonlyArray<ContextMessage>,
  pendingMessages: ReadonlyArray<ContextMessage> = [],
  outcome: AgentBeforeSettleEvent["outcome"] = "completed",
) => agentBeforeSettleEventFixture({ contextMessages, pendingMessages, outcome });

const userPrompt: BeforeAgentStartEvent = {
  type: "before_agent_start",
  messageType: "user",
  prompt: "Next assignment.",
  systemPrompt: "",
  systemPromptOptions: {
    cwd: "/project",
    selectedTools: [],
    hiddenTools: [],
    toolSnippets: {},
    toolGuidelines: {},
    promptGuidelines: [],
    appendSystemPrompt: "",
    sections: {},
    contextFiles: [],
    skills: [],
  },
};

const subagentHarness = (activeTasks: () => ReadonlyArray<BackgroundTaskStatus>) => {
  const sendMessage = vi.fn<ExtensionAPI["sendMessage"]>();
  const host = recordingExtensionHost({}, { sendMessage });
  const deliver = registerSubagentTaskNoticeDelivery(host.pi, { activeTasks });
  const ctx = extensionContextFixture({});
  /** The handler's own return, before Pi awaits it. */
  const settleResult = (event: AgentBeforeSettleEvent) =>
    host.handlers.get("agent_before_settle")[0]?.(event, ctx);
  const settle = (event: AgentBeforeSettleEvent) =>
    Effect.promise(() => Promise.resolve(settleResult(event)));
  const prompt = Effect.promise(() => host.emit("before_agent_start", ctx, userPrompt));
  return { sendMessage, deliver, settleResult, settle, prompt };
};

const entryText = (result: AgentBeforeSettleEventResult | void): string =>
  Arr.join(
    Arr.flatMap(result?.entries ?? [], (entry) =>
      entry.type === "custom_message" && Predicate.isString(entry.content) ? [entry.content] : [],
    ),
    "\n",
  );

describe("background task notices in a subagent session", () => {
  effectIt.effect(
    "never starts a turn, but continues a settling run until the notice is answered",
    () =>
      Effect.gen(function* () {
        const test = subagentHarness(() => []);
        test.deliver(failedNotice, () => true);
        test.deliver(failedNotice, () => false);
        expect(test.sendMessage).toHaveBeenCalledTimes(1);
        const [message, options] = test.sendMessage.mock.calls[0] ?? [];
        expect(message).toMatchObject({
          customType: TASK_NOTICE_MESSAGE_TYPE,
          details: { task: { id: failed.id } },
        });
        expect(options?.triggerTurn).toBe(false);

        const reply = fauxAssistantMessage("Done.");
        const notice = contextNotice();
        expect(yield* test.settle(settleEvent([reply], [notice]))).toMatchObject({
          continue: true,
        });
        expect(yield* test.settle(settleEvent([reply, notice]))).toMatchObject({ continue: true });
        expect(yield* test.settle(settleEvent([notice, reply]))).toBeUndefined();
        expect(yield* test.settle(settleEvent([reply, notice], [], "aborted"))).toBeUndefined();
      }),
  );

  effectIt.effect(
    "reminds a settling run once per prompt of the running tasks its end would stop",
    () =>
      Effect.gen(function* () {
        const server = taskStatus({ id: "task-0000000002", name: "dev server", state: "running" });
        const stopping = taskStatus({ id: "task-0000000003", state: "stopping" });
        let active: ReadonlyArray<BackgroundTaskStatus> = [server, stopping];
        const test = subagentHarness(() => active);
        const report = settleEvent([fauxAssistantMessage("Report.")]);
        const earlier: SessionBoundaryDraft = { type: "custom", customType: "earlier" };

        const reminded = yield* test.settle({ ...report, entries: [earlier] });
        expect(reminded).toMatchObject({ continue: true });
        expect(reminded?.entries?.[0]).toBe(earlier);
        expect(entryText(reminded)).toContain(server.id);
        expect(entryText(reminded)).not.toContain(stopping.id);
        // A run that keeps its tasks after the reminder still settles and reports.
        expect(yield* test.settle(report)).toBeUndefined();

        yield* test.prompt;
        expect(yield* test.settle(settleEvent([], [], "aborted"))).toBeUndefined();
        expect(entryText(yield* test.settle(report))).toContain(server.id);

        yield* test.prompt;
        active = [stopping];
        expect(yield* test.settle(report)).toBeUndefined();
        active = [];
        expect(yield* test.settle(report)).toBeUndefined();
        const notice = settleEvent([fauxAssistantMessage("Report."), contextNotice()]);
        expect(yield* test.settle(notice)).toEqual({ entries: [], continue: true });
      }),
  );

  it("decides without waiting, so a pause during the boundary can't keep the reminder", () => {
    // Pi commits a settle handler's entries before it checks whether the run was aborted, and
    // gives the handler no abort signal. A pause arrives as host I/O, which can't run between a
    // decision that never yields and that commit.
    const server = taskStatus({ id: "task-0000000002", state: "running" });
    const test = subagentHarness(() => [server]);
    const result = test.settleResult(settleEvent([fauxAssistantMessage("Report.")]));
    expect(Predicate.isPromiseLike(result)).toBe(false);
    expect(entryText(Predicate.isPromiseLike(result) ? undefined : result)).toContain(server.id);
  });
});
