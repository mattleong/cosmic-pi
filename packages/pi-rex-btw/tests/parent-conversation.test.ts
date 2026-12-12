import { it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fn from "effect/Function";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { getTextContent } from "pi-code-previews";
import { createToolPresentationHarness } from "pi-code-previews/testing";
import { nodeFilePlatformLayer } from "pi-cosmic-core";
import { extensionContextFixture, recordingExtensionHost } from "pi-cosmic-core/testing";
import { describe, expect, vi } from "vitest";
import { registerParentConversation } from "../src/parent/application.ts";
import {
  conversationText,
  countedMessages,
  PARENT_TOOL,
  type ParentReadFailure,
} from "../src/parent/contract.ts";
import { failureIssue } from "../src/parent/presentation.ts";
import { ParentTranscript } from "../src/parent/reader.ts";
import {
  MAX_PARENT_MESSAGES,
  parentMessageCount,
  scanParentConversation,
} from "../src/parent/transcript.ts";
import { registerParentReference } from "../src/parent-reference.ts";

const PARENT_ID = "019fd4cd-4c88-7564-8b67-3b917b42df51";

let entryCount = 0;
/** A session entry's fields beyond its id, parent, and time, as Pi writes them. */
type EntryFields = { readonly [key: string]: Schema.Json };

const entry = (parentId: string | null, fields: EntryFields) => {
  entryCount++;
  const id = `e${entryCount}`;
  return {
    id,
    line: JSON.stringify({ id, parentId, timestamp: "2026-11-04T06:18:36.000Z", ...fields }),
  };
};
const message = (parentId: string | null, body: EntryFields) =>
  entry(parentId, { type: "message", message: body });
const user = (parentId: string | null, text: string) =>
  message(parentId, { role: "user", content: text });
const assistant = (parentId: string | null, content: Array<EntryFields>) =>
  message(parentId, { role: "assistant", content });

const jsonl = (entries: ReadonlyArray<{ readonly line: string }>) =>
  Arr.join(
    [
      JSON.stringify({ type: "session", id: PARENT_ID, cwd: "/project" }),
      ...Arr.map(entries, (item) => item.line),
    ],
    "\n",
  ) + "\n";

/** A parent that asked, answered with a tool call, then branched back and asked again. */
const branchedSession = () => {
  const model = entry(null, { type: "model_change", provider: "p", modelId: "m" });
  const first = user(model.id, "Deploy the cart service?");
  const call = assistant(first.id, [
    { type: "text", text: "Checking the tests." },
    { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "pnpm test" } },
  ]);
  const result = message(call.id, {
    role: "toolResult",
    toolCallId: "call-1",
    toolName: "bash",
    content: [{ type: "text", text: "FAIL cart.test.ts" }],
    isError: true,
  });
  const abandoned = user(result.id, "An abandoned branch");
  const retry = user(result.id, "Fix the failing test first");
  const note = entry(retry.id, {
    type: "custom_message",
    customType: "pi-intercom-message",
    content: "A message from another session",
    display: true,
  });
  const hidden = entry(note.id, { type: "custom", customType: "state", data: {} });
  const answer = assistant(hidden.id, [{ type: "text", text: "Fixed `cart.test.ts`." }]);
  return { entries: [model, first, call, result, abandoned, retry, note, hidden, answer] };
};

const utf8 = new TextEncoder();
const parentConversation = (text: string, requested = 15, truncated = false) => {
  const scan = scanParentConversation(PARENT_ID, requested);
  scan.readBlock(utf8.encode(text), !truncated);
  return scan.finish();
};

describe("parent conversation", () => {
  it("follows the parent's current branch, oldest first, with each tool's outcome", () => {
    const conversation = parentConversation(jsonl(branchedSession().entries));
    expect(Arr.map(conversation.items, (item) => item.role)).toEqual([
      "user",
      "assistant",
      "user",
      "note",
      "assistant",
    ]);
    expect(
      Arr.join(
        Arr.map(conversation.items, (item) => item.text),
        "\n",
      ),
    ).not.toContain("abandoned");
    expect(conversation.items[1]?.tools).toEqual([
      expect.objectContaining({
        name: "bash",
        subject: "pnpm test",
        outcome: "failed",
        output: "FAIL cart.test.ts",
      }),
    ]);
    expect(conversation.earlier).toBe(false);
  });

  it("looks past the requested count only until another message on the same branch", () => {
    const previous = user("outside", "Previous question");
    const hidden = entry(previous.id, { type: "model_change" });
    const abandoned = user(hidden.id, "Abandoned question");
    const latest = user(hidden.id, "Latest question");
    const scan = scanParentConversation(PARENT_ID, 1);
    const readBlock = (line: string) => scan.readBlock(utf8.encode(`\n${line}`), false);
    expect(readBlock(latest.line)).toBe(false);
    expect(readBlock(`${hidden.line}\n${abandoned.line}`)).toBe(false);
    expect(readBlock(previous.line)).toBe(true);
    expect(scan.finish()).toMatchObject({ earlier: true, items: [{ text: "Latest question" }] });
  });

  it("rejoins split Unicode, ignores off-branch results and recognizes a metadata-only root", () => {
    const root = entry(null, { type: "model_change" });
    const call = assistant(root.id, [
      { type: "thinking", text: "not shown", id: "not a tool" },
      { type: "text", text: "Checking 🧪" },
      { type: "toolCall", id: "test", name: "bash" },
    ]);
    const result = message(call.id, { role: "toolResult", toolCallId: "test", content: "✓" });
    const abandoned = message(call.id, {
      role: "toolResult",
      toolCallId: "test",
      content: "wrong",
    });
    const tip = entry(result.id, { type: "custom" });
    const bytes = utf8.encode(
      Arr.join([root.line, call.line, result.line, abandoned.line, tip.line], "\r\n"),
    );
    const scan = scanParentConversation(PARENT_ID, 1);
    for (let i = bytes.length - 1; i >= 0; i--) {
      if (scan.readBlock(bytes.subarray(i, i + 1), i === 0)) break;
    }
    expect(scan.finish()).toMatchObject({
      earlier: false,
      items: [{ text: "Checking 🧪", tools: [{ outcome: "done", output: "✓" }] }],
    });
  });

  it("names each call by the argument a person recognizes, even when its input is clipped", () => {
    const long = `pnpm test ${Fn.pipe("x", Str.repeat(300))}`;
    const call = assistant(null, [
      {
        type: "toolCall",
        id: "c1",
        name: "edit",
        arguments: { oldText: "a", newText: "b", path: "src/cart.ts" },
      },
      { type: "toolCall", id: "c2", name: "bash", arguments: { command: long } },
      { type: "toolCall", id: "c3", name: "custom", arguments: { limit: 3, topic: "deploys" } },
      { type: "toolCall", id: "c4", name: "noargs", arguments: {} },
    ]);
    const tools = parentConversation(jsonl([call])).items[0]?.tools ?? [];
    const subjects = Arr.map(tools, (tool) => tool.subject);
    expect(subjects[0]).toBe("src/cart.ts");
    expect(subjects[1]).toMatch(/^pnpm test x+…$/u);
    expect(subjects[2]).toBe("deploys");
    expect(subjects[3]).toBe("");
  });

  it("reads only the latest messages and says earlier ones exist", () => {
    const conversation = parentConversation(jsonl(branchedSession().entries), 2);
    expect(Arr.map(conversation.items, (item) => item.role)).toEqual(["note", "assistant"]);
    expect(conversation.earlier).toBe(true);
    expect(conversation.trimmedForSize).toBe(false);
    expect(conversationText(conversation)).toMatch(/larger messages count/u);
  });

  it("says older messages didn't fit, not to ask for more, when the size budget cut the read", () => {
    const entries: Array<{ readonly id: string; readonly line: string }> = [];
    let parentId: string | null = null;
    for (let index = 0; index < 20; index++) {
      const next = user(parentId, `${index} ${Fn.pipe("x", Str.repeat(5_000))}`);
      entries.push(next);
      parentId = next.id;
    }
    const conversation = parentConversation(jsonl(entries));
    expect(countedMessages(conversation)).toBeLessThan(15);
    expect(conversation.earlier).toBe(true);
    expect(conversation.trimmedForSize).toBe(true);
    expect(conversationText(conversation)).not.toMatch(/larger messages count/u);
  });

  it("stops at a compaction and starts with its summary", () => {
    const first = user(null, "Old question");
    const compaction = entry(first.id, {
      type: "compaction",
      summary: "The user asked about deploys.",
      firstKeptEntryId: first.id,
      tokensBefore: 1000,
    });
    const latest = user(compaction.id, "New question");
    const conversation = parentConversation(jsonl([first, compaction, latest]), 1);
    expect(Arr.map(conversation.items, (item) => item.role)).toEqual(["summary", "user"]);
    expect(conversation.compacted).toBe(true);
    expect(conversation.earlier).toBe(true);
  });

  it("returns as many messages as asked beside a branch summary", () => {
    const first = user(null, "First question");
    const second = user(first.id, "Second question");
    const summary = entry(second.id, {
      type: "branch_summary",
      fromId: second.id,
      summary: "An abandoned attempt at the deploy.",
    });
    const third = user(summary.id, "Third question");
    const conversation = parentConversation(jsonl([first, second, summary, third]), 2);
    expect(Arr.map(conversation.items, (item) => item.role)).toEqual(["user", "summary", "user"]);
    expect(countedMessages(conversation)).toBe(2);
    expect(conversation.earlier).toBe(true);
  });

  it("skips a cut first line and malformed lines, and notes the branch continues before the window", () => {
    const { entries } = branchedSession();
    const text = jsonl(entries);
    const cut = Option.getOrElse(Fn.pipe(text, Str.indexOf(entries[5]?.line ?? "")), () => 0) + 10;
    const window = Fn.pipe(text, Str.slice(cut));
    const conversation = parentConversation(`${window}not json\n`, 15, true);
    expect(Arr.map(conversation.items, (item) => item.role)).toEqual(["note", "assistant"]);
    expect(conversation.earlier).toBe(true);
    // A larger count can't reach past the read window.
    expect(conversationText(conversation)).not.toMatch(/larger messages count/u);
  });

  it("reads the default count when the request is absent or not positive, and caps large ones", () => {
    expect(parentMessageCount(undefined)).toBe(15);
    expect(parentMessageCount(0)).toBe(15);
    expect(parentMessageCount(-3)).toBe(15);
    expect(parentMessageCount(7.8)).toBe(7);
    expect(parentMessageCount(500)).toBe(MAX_PARENT_MESSAGES);
  });
});

/** A temporary parent session file, removed when the test's scope closes. */
const parentFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "rex-btw-parent-" });
  const file = path.join(root, "parent.jsonl");
  yield* fs.writeFileString(file, jsonl(branchedSession().entries));
  return { root, file, fs, path };
});

describe("parent transcript file", () => {
  const read = (path: string) =>
    ParentTranscript.use((transcript) => transcript.read({ id: PARENT_ID, path }, 15)).pipe(
      Effect.provide(ParentTranscript.layer),
    );

  it.effect("follows long records across blocks but never beyond the last 16 MiB", () =>
    Effect.gen(function* () {
      const { file, fs } = yield* parentFile;
      const old = user(null, "Outside the window");
      const question = user(old.id, "Question");
      const large = entry(question.id, {
        type: "custom",
        data: Fn.pipe("x", Str.repeat(256 * 1024)),
      });
      const latest = assistant(large.id, [{ type: "text", text: "Reply" }]);
      yield* fs.writeFileString(file, jsonl([old]));
      yield* fs.truncate(file, 16 * 1024 * 1024);
      yield* fs.writeFileString(file, `\n${question.line}\n${large.line}\n${latest.line}`, {
        flag: "a",
      });
      expect(yield* read(file)).toMatchObject({
        items: [{ text: "Question" }, { text: "Reply" }],
        earlier: true,
      });
    }).pipe(Effect.scoped, Effect.provide(nodeFilePlatformLayer)),
  );

  it.effect("reads a regular file and refuses a moved file or a link", () =>
    Effect.gen(function* () {
      const { root, file, fs, path } = yield* parentFile;
      const link = path.join(root, "link.jsonl");
      yield* fs.symlink(file, link);
      expect((yield* read(file)).items.length).toBe(5);
      expect((yield* Effect.flip(read(link))).reason).toBe("unreadable");
      expect((yield* Effect.flip(read(path.join(root, "gone.jsonl")))).reason).toBe("missing");
    }).pipe(Effect.scoped, Effect.provide(nodeFilePlatformLayer)),
  );
});

const child = (flags: Record<string, string | boolean | undefined>) => {
  const notify = vi.fn();
  const setWidget = vi.fn();
  const host = recordingExtensionHost(
    {},
    { registerFlag() {}, getFlag: (name: string) => flags[name] },
  );
  registerParentReference(host.pi);
  registerParentConversation(host.pi, { loadSettings: () => Promise.resolve() });
  const ctx = extensionContextFixture({
    cwd: "/project",
    mode: "tui" as const,
    hasUI: true,
    ui: { notify, setWidget },
  });
  const start = () => host.emit("session_start", ctx);
  const shutdown = () => host.emit("session_shutdown", ctx);
  return {
    notify,
    setWidget,
    tools: host.tools,
    start,
    shutdown,
    /** Starts the session and shuts it down when the test's scope closes, even after a failure. */
    started: Effect.acquireRelease(Effect.promise(start), () => Effect.promise(shutdown)),
  };
};

describe("BTW child registration", () => {
  it.effect(
    "gives a child with a parent the read-only tool and tells the user what the pane is",
    () =>
      Effect.gen(function* () {
        const { file } = yield* parentFile;
        const h = child({
          "rex-btw": true,
          "rex-btw-parent": PARENT_ID,
          "rex-btw-parent-file": file,
        });
        yield* h.started;
        // A widget, not a notice: Pi replaces a notice with the next one.
        expect(h.setWidget).toHaveBeenCalledOnce();
        expect(h.notify).not.toHaveBeenCalled();
        const tool = h.tools.get(PARENT_TOOL);
        expect(tool).toBeDefined();
        const result = yield* Effect.promise(() =>
          Promise.resolve(
            tool!.execute(
              "call",
              { messages: 2 },
              undefined,
              undefined,
              extensionContextFixture({}),
            ),
          ),
        );
        expect(getTextContent(result.content)).toContain("Fixed `cart.test.ts`.");
        expect(getTextContent(result.content)).not.toContain(file);
      }).pipe(Effect.scoped, Effect.provide(nodeFilePlatformLayer)),
  );

  it.effect("distinguishes an empty conversation from a read window with no messages", () =>
    Effect.gen(function* () {
      const { fs, file } = yield* parentFile;
      const h = child({
        "rex-btw": true,
        "rex-btw-parent": PARENT_ID,
        "rex-btw-parent-file": file,
      });
      yield* h.started;
      const tool = h.tools.get(PARENT_TOOL)!;
      const read = Effect.promise(() =>
        Promise.resolve(
          tool.execute("call", {}, undefined, undefined, extensionContextFixture({})),
        ),
      );
      yield* fs.writeFileString(file, jsonl([]));
      const empty = yield* read;
      expect(empty.isError).not.toBe(true);
      expect(empty.details).toMatchObject({ items: [], earlier: false });

      const large = user(null, Fn.pipe("x", Str.repeat(16 * 1024 * 1024)));
      yield* fs.writeFileString(file, jsonl([large]));
      const limited = yield* read;
      const failure = { failure: "windowLimit", requested: 15 } satisfies ParentReadFailure;
      expect(limited.isError).toBe(true);
      expect(limited.details).toEqual(failure);
      expect(getTextContent(limited.content)).toMatch(/read-only/u);
      const issue = failureIssue(failure);
      const frames = createToolPresentationHarness(tool, { width: 180 }).cycle({}, limited, {
        overrides: () => ({ isError: true }),
      });
      for (const frame of frames) expect(frame.text).toContain(issue.message);

      // A complete metadata entry is not proof that the branch contains no messages either.
      const metadata = entry(large.id, { type: "model_change" });
      yield* fs.writeFileString(file, `${metadata.line}\n`, { flag: "a" });
      expect((yield* read).details).toEqual(failure);
    }).pipe(Effect.scoped, Effect.provide(nodeFilePlatformLayer)),
  );

  it.effect(
    "orients a child that can't see its parent and registers nothing for other sessions",
    () =>
      Effect.gen(function* () {
        const blind = child({ "rex-btw": true });
        yield* Effect.promise(blind.start);
        expect(blind.setWidget).toHaveBeenCalledOnce();
        expect(blind.tools.has(PARENT_TOOL)).toBe(false);
        yield* Effect.promise(blind.shutdown);
        // Pi clears widgets when it replaces the session, so the next start shows the line again.
        yield* Effect.promise(blind.start);
        expect(blind.setWidget).toHaveBeenCalledTimes(2);
        yield* Effect.promise(blind.shutdown);

        const ordinary = child({});
        yield* ordinary.started;
        expect(ordinary.setWidget).not.toHaveBeenCalled();
        expect(ordinary.notify).not.toHaveBeenCalled();
        expect(ordinary.tools.has(PARENT_TOOL)).toBe(false);
      }),
  );
});
