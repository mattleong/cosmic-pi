import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, getCurrentSystemMessage, getCurrentTools } from "@earendil-works/pi-ai";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { extensionContextFixture, modelFixture, recordingExtensionHost, temporaryDirectory } from "pi-cosmic-core/testing";
import { registerForkPrefix } from "../src/boundary/fork-prefix.ts";
import { createForkedSession } from "../src/boundary/child-process.ts";
import { backendLaunch } from "./fixtures/backend-launch.ts";
import { nodeFsPromises as fs } from "./support/node-builtins.ts";
import * as Arr from "effect/Array";

const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const tool = { name: "parent_only", description: "parent capability", parameters: { type: "object" } };

const forkRequest = (directory: string, parent: SessionManager) =>
  backendLaunch({
    cwd: directory,
    context: "fork",
    parentSessionId: parent.getSessionId(),
    parentSessionFile: parent.getSessionFile()!,
    parentLeafId: parent.getLeafId()!,
  });

describe("forked Pi transcript", () => {
  it.live("replays the historical tool prefix only on compatible requests, never as executable child state", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory("pi-fork-prefix-");
      const parent = SessionManager.create(directory, directory);
      const model = modelFixture({
        provider: "anthropic",
        id: "same",
        api: "anthropic-messages",
        compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
      });
      const target = `${model.provider}/${model.id}`;
      parent.appendMessage({
        role: "system",
        content: "",
        sections: { preamble: "parent private", tools: "parent tools", rules: "parent rules", addendum: "parent private", project_context: "parent private" },
        toolsAdded: [tool],
        timestamp: 1,
      });
      parent.appendMessage({ role: "user", content: "prior work", timestamp: 2 });
      parent.appendMessage(fauxAssistantMessage("prior result"));
      const request = { ...forkRequest(directory, parent), parentModel: target, model: target };
      const child = SessionManager.open(yield* createForkedSession(request, directory));
      expect(toJson(child.getBranch())).not.toContain("parent private");
      const childTool = { ...tool, name: "child_only" };
      const sections = { preamble: "child", tools: "child tools", rules: "child rules", addendum: "child role" };
      child.appendMessage({ role: "system", content: "", sections, toolsAdded: [childTool], timestamp: 3 });
      child.appendMessage({ role: "user", content: "assignment", timestamp: 4 });
      const { pi, modelContext } = recordingExtensionHost();
      registerForkPrefix(pi);
      const stored = child.buildSessionContext().messages;
      expect(getCurrentTools(stored)).toEqual([childTool]);
      expect(toJson(stored)).not.toContain("parent_only");
      const project = (selected: typeof model) =>
        Effect.promise(() => modelContext(extensionContextFixture({ model: selected, sessionManager: child }), stored));
      const sent = yield* project(model);
      expect(getCurrentTools(sent.slice(0, 1))).toEqual([tool]);
      expect(getCurrentTools(sent)).toEqual([childTool]);
      expect(getCurrentSystemMessage(sent)?.sections).toEqual(sections);
      expect(yield* project({ ...model, id: "changed" })).toEqual(stored);
      expect(yield* project({ ...model, compat: {} })).toEqual(stored);
      const mixed = SessionManager.open(yield* createForkedSession({ ...request, model: "another/model" }, directory));
      expect(toJson(mixed.getBranch())).not.toContain("parent_only");
    }),
  );
  it.live("restores plaintext from encrypted checkpoints without reviving ordinary compacted history", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory("pi-fork-encrypted-");
      const parent = SessionManager.create(directory, directory);
      parent.appendMessage({ role: "system", content: "parent private instructions", timestamp: 1 });
      parent.appendMessage({ role: "user", content: "already summarized history", timestamp: 2 });
      const retained = parent.appendMessage({ role: "user", content: "retained question", timestamp: 3 });
      parent.appendCompaction("ordinary summary", retained, 100);
      const answer = parent.appendMessage(fauxAssistantMessage("retained answer"));
      const encrypted = parent.appendCompaction(
        "opaque checkpoint placeholder",
        answer,
        100,
        { type: "pi-better-openai.compaction.v1", checkpoint: { output: [{ type: "compaction", encrypted_content: "parent encrypted payload" }] } },
        true,
      );
      parent.appendMessage({ role: "user", content: "next question", timestamp: 4 });
      const last = parent.appendMessage(fauxAssistantMessage("next answer"));
      const newest = parent.appendCompaction(
        "opaque checkpoint placeholder",
        last,
        100,
        { type: "pi-better-openai.compaction.v1", checkpoint: { output: [{ type: "compaction", encrypted_content: "new parent encrypted payload" }] } },
        true,
      );
      const original = yield* Effect.promise(() => fs.readFile(parent.getSessionFile()!, "utf8"));
      const childFile = yield* createForkedSession(forkRequest(directory, parent), directory);
      const child = SessionManager.open(childFile);
      const context = toJson(child.buildSessionContext().messages);
      for (const content of ["ordinary summary", "retained question", "retained answer", "next question", "next answer"]) expect(context).toContain(content);
      expect(context).not.toMatch(/already summarized history|parent private instructions|opaque checkpoint placeholder|encrypted payload/);
      expect(child.getEntry(encrypted)).toMatchObject({ type: "custom", id: encrypted });
      expect(child.getEntry(newest)).toMatchObject({ type: "custom", id: newest });
      expect(child.getLeafId()).toBe(newest);
      expect(toJson(child.getBranch())).not.toContain("encrypted_content");
      expect(yield* Effect.promise(() => fs.readFile(parent.getSessionFile()!, "utf8"))).toBe(original);
    }),
  );
  for (const version of [3, 2]) {
    it.live(`preserves version ${version} parent bytes without a final newline`, () =>
      Effect.gen(function* () {
        const directory = yield* temporaryDirectory("pi-fork-");
        const parent = SessionManager.create(directory, directory);
        const retainedId = parent.appendMessage({ role: "user", content: "retained conversation", timestamp: 1 });
        parent.appendMessage(fauxAssistantMessage("retained answer"));
        const compactionId = parent.appendCompaction("retained summary", retainedId, 42);
        const leafId = parent.appendLabelChange(retainedId, "parent bookmark");
        const entries = Arr.map(parent.getBranch(), (entry) => {
          if (entry.type !== "compaction") return entry;
          const { systemMessage: _systemMessage, ...compactionWithoutSystemMessage } = entry;
          return compactionWithoutSystemMessage;
        });
        const hookEntry = {
          type: "message",
          id: "legacy-hook",
          parentId: retainedId,
          timestamp: "2026-01-01T00:00:00.000Z",
          message: {
            role: version === 2 ? "hookMessage" : "custom",
            customType: "retained-hook",
            content: "retained custom conversation",
            display: true,
            timestamp: 2,
          },
        };
        const fixtureEntries = [
          entries[0],
          hookEntry,
          ...Arr.map(entries.slice(1), (entry, index) => (index === 0 ? Object.assign({}, entry, { parentId: hookEntry.id }) : entry)),
        ];
        const original = Buffer.from(
          Arr.join(
            Arr.map(
              [{ type: "session", version, id: parent.getSessionId(), cwd: directory, timestamp: "2026-01-01T00:00:00.000Z" }, ...fixtureEntries],
              (entry) => toJson(entry),
            ),
            "\n",
          ),
        );
        yield* Effect.promise(() => fs.writeFile(parent.getSessionFile()!, original));
        const childFile = yield* createForkedSession(forkRequest(directory, parent), directory);
        expect(yield* Effect.promise(() => fs.readFile(parent.getSessionFile()!))).toEqual(original);
        const child = SessionManager.open(childFile);
        expect(child.getLeafId()).toBe(leafId);
        expect(child.getEntry(leafId)).toMatchObject({ type: "custom", customType: "pi-subagents-fork-anchor", parentId: compactionId });
        expect(child.getEntry(compactionId)).toMatchObject({ firstKeptEntryId: retainedId });
        expect(child.getEntry(compactionId)).not.toHaveProperty("systemMessage");
        const context = child.buildSessionContext().messages;
        expect(Arr.map(context, (message) => message.role)).toEqual(["compactionSummary", "user", "custom", "assistant"]);
        for (const text of ["retained conversation", "retained answer", "retained custom conversation"]) expect(toJson(context)).toContain(text);
      }),
    );
  }
  it.live("removes parent prompt authority without losing a system compaction anchor", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory("pi-fork-");
      const parent = SessionManager.create(directory, directory);
      parent.appendMessage({ role: "system", content: "opaque parent secret", toolsAdded: [tool], timestamp: 1 });
      parent.appendMessage({ role: "user", content: "summarized conversation", timestamp: 2 });
      const systemId = parent.appendMessage({
        role: "system",
        content: "",
        sections: { parent_section: "parent section secret" },
        toolsRemoved: [{ name: "read" }],
        timestamp: 3,
      });
      const labelId = parent.appendLabelChange(systemId, "parent bookmark");
      parent.appendMessage({ role: "user", content: "retained conversation", timestamp: 4 });
      parent.appendMessage({
        ...fauxAssistantMessage("retained answer"),
        content: [
          { type: "thinking", thinking: "signed private reasoning", thinkingSignature: "signature" },
          { type: "text", text: "retained answer" },
        ],
      });
      const compactionId = parent.appendCompaction("retained summary", systemId, 42, { ownedDetail: "preserve" }, true);
      parent.appendMessage({ role: "system", content: "post-compaction parent secret", toolsAdded: [tool], timestamp: 5 });
      const original = yield* Effect.promise(() => fs.readFile(parent.getSessionFile()!, "utf8"));
      const parentEntries = parent.getBranch();
      expect(parent.getEntry(compactionId)).toHaveProperty("systemMessage");
      const childFile = yield* createForkedSession(forkRequest(directory, parent), directory);
      const child = SessionManager.open(childFile);
      const entries = child.getBranch();
      expect(Arr.map(entries, ({ id, parentId, timestamp }) => ({ id, parentId, timestamp }))).toEqual(
        Arr.map(parentEntries, ({ id, parentId, timestamp }) => ({ id, parentId, timestamp })),
      );
      expect(child.getEntry(systemId)).toMatchObject({ type: "custom", customType: "pi-subagents-fork-anchor" });
      expect(child.getEntry(labelId)).toMatchObject({ type: "custom", customType: "pi-subagents-fork-anchor" });
      expect(child.getEntry(compactionId)).toMatchObject({ summary: "retained summary", details: { ownedDetail: "preserve" }, firstKeptEntryId: systemId });
      expect(child.getEntry(compactionId)).not.toHaveProperty("systemMessage");
      const context = child.buildSessionContext().messages;
      expect(Arr.map(context, (message) => message.role)).toEqual(["compactionSummary", "user", "assistant"]);
      // Pi sends thinking only to the model that produced it.
      for (const text of ["retained conversation", "retained answer", "signed private reasoning"]) expect(toJson(context)).toContain(text);
      expect(toJson(entries)).not.toMatch(/parent secret|parent section secret|parent_only/);
      expect(yield* Effect.promise(() => fs.readFile(parent.getSessionFile()!, "utf8"))).toBe(original);
      child.appendMessage({ role: "system", content: "child-owned prompt", toolsAdded: [{ ...tool, name: "child_only" }], timestamp: 6 });
      const resumed = SessionManager.open(childFile).buildSessionContext().messages;
      expect(resumed.at(-1)).toMatchObject({ role: "system", content: "child-owned prompt", toolsAdded: [{ name: "child_only" }] });
    }),
  );
});
