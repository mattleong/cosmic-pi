import { describe, expect, it } from "@effect/vitest";
import { vi } from "vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ExtensionCommand, ExtensionSubcommand } from "pi-cosmic-core";
import {
  deferredPromise,
  extensionContextFixture,
  recordingExtensionHost,
  settle,
  toolSchemaPortabilityProblems,
} from "pi-cosmic-core/testing";
import { OPENAI_IMAGE_TOOL, registerOpenAIImage } from "../src/image/register.ts";
import { OpenAIImageService } from "../src/image/service.ts";
import type { CodexImageResult } from "../src/image/types.ts";
import { OpenAIBoundaryError } from "../src/usage/controller.ts";
import { imageDetailsFixture, pngPart } from "./image-fixtures.ts";

const image: CodexImageResult = {
  ...imageDetailsFixture({
    prompt: "draw a comet",
    revisedPrompt: "Draw a bright comet.",
    savedPath: "/tmp/generated-comet.png",
    model: "image-model",
  }),
  data: pngPart.data,
};

const ignoreSubcommand: ExtensionSubcommand["handler"] = () => undefined;

function fixture(
  generate: OpenAIImageService["Service"]["generate"] = () => Effect.succeed(image),
) {
  let handler = ignoreSubcommand;
  let current = true;
  const sendMessage = vi.fn<ExtensionAPI["sendMessage"]>();
  const notify = vi.fn();
  const setWidget = vi.fn<(lines: string[] | undefined) => void>();
  const updateContext = vi.fn();
  const noteCwd = vi.fn();
  const command: ExtensionCommand = {
    add: (subcommand) => {
      handler = subcommand.handler;
    },
  };
  const { pi, tools } = recordingExtensionHost({}, { sendMessage });
  const runFixture = vi.fn();
  const run: Parameters<typeof registerOpenAIImage>[2] = (effect, signal) => {
    runFixture();
    return Effect.runPromise(effect.pipe(Effect.provideService(OpenAIImageService, { generate })), {
      signal,
    });
  };
  const clear = registerOpenAIImage(pi, command, run, updateContext, {
    noteCwd,
    isCurrent: () => current,
  });
  const controller = new AbortController();
  const ctx = extensionContextFixture({
    cwd: "/project",
    signal: controller.signal,
    mode: "tui",
    ui: { notify, setWidget: (_key, lines) => setWidget(Arr.isArray(lines) ? lines : undefined) },
  });
  return {
    tool: () => tools.get(OPENAI_IMAGE_TOOL)!,
    invoke: () => handler("draw a comet", ctx),
    execute: (onUpdate: Parameters<ToolDefinition["execute"]>[3]) =>
      tools
        .get(OPENAI_IMAGE_TOOL)!
        .execute("call", { prompt: "draw a comet" }, undefined, onUpdate, ctx),
    replace: () => {
      current = false;
      clear(ctx);
    },
    setWidget,
    abort: () => controller.abort(),
    sendMessage,
    notify,
    updateContext,
    noteCwd,
    runFixture,
  };
}

describe("image tool parameters", () => {
  it("declares only provider-portable schema keywords", () => {
    expect(toolSchemaPortabilityProblems(fixture().tool().parameters)).toEqual([]);
  });

  it("treats null and blank optional arguments as absent and names invalid fields", () => {
    const prepare = fixture().tool().prepareArguments;
    expect(
      prepare?.({
        prompt: "draw a comet",
        model: "",
        saveDir: null,
        save: " ",
        images: [null, " ", "comet.png"],
      }),
    ).toEqual({ prompt: "draw a comet", images: ["comet.png"] });
    expect(prepare?.({ prompt: "draw a comet", images: ["", "  "] })).toEqual({
      prompt: "draw a comet",
    });
    expect(() =>
      prepare?.({ prompt: "draw a comet", images: [Fn.pipe("x", Str.repeat(5_000))] }),
    ).toThrow(/images\[0\]/u);
    expect(() => prepare?.({ prompt: "draw a comet", outputFormat: "gif" })).toThrow(
      /outputFormat/u,
    );
  });
});

describe("live image progress", () => {
  it.effect("keeps concurrent command rows separate and clears the last row on cancellation", () =>
    Effect.gen(function* () {
      const release = deferredPromise();
      let first = true;
      const h = fixture((_params, progress) =>
        Effect.gen(function* () {
          progress?.("generating");
          if (first) {
            first = false;
            yield* Effect.promise(() => release.promise);
          } else {
            progress?.("validating");
            return yield* Effect.never;
          }
          return image;
        }),
      );
      const one = h.invoke();
      const two = h.invoke();
      const lines = () => h.setWidget.mock.lastCall?.[0];
      expect(lines()).toHaveLength(2);
      const secondRow = lines()?.[1];
      expect(secondRow).not.toBe(lines()?.[0]);
      release.resolve();
      yield* settle(() => one);
      expect(lines()).toEqual([secondRow]);
      h.abort();
      yield* settle(() => two);
      expect(lines()).toBeUndefined();
      expect(h.notify).not.toHaveBeenCalled();
      expect(h.sendMessage).toHaveBeenCalledOnce();
    }),
  );

  it.effect("removes retired command progress and ignores late updates and delivery", () =>
    Effect.gen(function* () {
      const release = deferredPromise();
      const h = fixture((_params, progress) =>
        Effect.gen(function* () {
          progress?.("generating");
          yield* Effect.promise(() => release.promise);
          progress?.("validating");
          return image;
        }),
      );
      const pending = h.invoke();
      expect(h.setWidget.mock.lastCall?.[0]).toBeDefined();
      h.replace();
      expect(h.setWidget.mock.lastCall?.[0]).toBeUndefined();
      h.setWidget.mockClear();
      release.resolve();
      yield* settle(() => pending);
      expect(h.setWidget).not.toHaveBeenCalled();
      expect(h.sendMessage).not.toHaveBeenCalled();
    }),
  );

  it.effect("forwards tool stages only to the live invocation and tolerates a failed update", () =>
    Effect.gen(function* () {
      const h = fixture((_params, progress) =>
        Effect.sync(() => {
          progress?.("generating");
          progress?.("validating");
          progress?.("saving");
          return image;
        }),
      );
      const updates: unknown[] = [];
      const result = yield* Effect.promise(() =>
        h.execute(({ details }) => {
          updates.push(details);
          if (details === "generating") throw new Error("UI unavailable");
          if (details === "validating") h.replace();
        }),
      );
      expect(updates).toEqual(["generating", "validating"]);
      expect(result.details).toMatchObject({ id: image.id });
      expect(h.setWidget).not.toHaveBeenCalled();
    }),
  );
});

describe("image command delivery authority", () => {
  for (const retirement of ["replacement", "abort"] as const) {
    it.effect(
      `rechecks ${retirement} in the queued send microtask after successful generation`,
      () =>
        Effect.gen(function* () {
          const h = fixture();
          const pending = h.invoke();
          const retired = Promise.resolve().then(() => {
            if (retirement !== "abort") h.replace();
            if (retirement !== "replacement") h.abort();
            return undefined;
          });
          yield* Effect.promise(() => retired);
          yield* Effect.promise(() => Promise.resolve(pending));
          expect(h.sendMessage).not.toHaveBeenCalled();
          expect(h.runFixture).toHaveBeenCalledOnce();
        }),
    );
  }

  it.effect("a retained old command closure never executes against a replacement runtime", () =>
    Effect.gen(function* () {
      const h = fixture();
      h.replace();
      yield* Effect.promise(() => Promise.resolve(h.invoke()));
      expect(h.runFixture).not.toHaveBeenCalled();
      expect(h.updateContext).not.toHaveBeenCalled();
      expect(h.noteCwd).not.toHaveBeenCalled();
      expect(h.notify).not.toHaveBeenCalled();
      expect(h.sendMessage).not.toHaveBeenCalled();
    }),
  );

  it.effect("a retained old tool definition rejects before context writes or progress", () =>
    Effect.gen(function* () {
      const h = fixture();
      const onUpdate = vi.fn();
      h.replace();
      yield* Effect.promise(() =>
        expect(h.execute(onUpdate)).rejects.toBeInstanceOf(OpenAIBoundaryError),
      );
      expect(h.runFixture).not.toHaveBeenCalled();
      expect(h.updateContext).not.toHaveBeenCalled();
      expect(h.noteCwd).not.toHaveBeenCalled();
      expect(onUpdate).not.toHaveBeenCalled();
    }),
  );

  it.effect(
    "keeps one image in content and byte-free details, with transient structured tool data",
    () =>
      Effect.gen(function* () {
        const h = fixture();
        yield* Effect.promise(() => Promise.resolve(h.invoke()));
        expect(h.sendMessage).toHaveBeenCalledOnce();
        expect(h.sendMessage.mock.calls[0]?.[0]).toMatchObject({
          customType: "openai-image",
          display: true,
        });
        const toolResult = yield* Effect.promise(() => h.execute(undefined));
        const { data, ...details } = image;
        expect(toolResult.structuredContent).toMatchObject({
          contract: "pi-better-openai/image",
          version: 1,
          tool: OPENAI_IMAGE_TOOL,
          image: { type: "image", data, mimeType: image.mimeType },
        });
        expect(h.sendMessage.mock.calls[0]?.[0]).not.toHaveProperty("structuredContent");
        const message = h.sendMessage.mock.calls[0]?.[0];
        if (!message || !Arr.isArray(message.content))
          throw new Error("Expected a structured image message");
        for (const delivered of [
          { details: message.details, content: message.content },
          { details: toolResult.details, content: toolResult.content },
        ]) {
          expect(delivered.details).toEqual(details);
          const parts: ReadonlyArray<{ type: string; text?: string }> = delivered.content;
          expect(Arr.filter(parts, (part) => part.type === "image")).toEqual([
            { type: "image", data, mimeType: image.mimeType },
          ]);
          expect(Arr.some(parts, (part) => part.type === "text")).toBe(true);
          expect(
            Arr.some(
              parts,
              (part) => part.text !== undefined && Fn.pipe(part.text, Str.includes(data)),
            ),
          ).toBe(false);
        }
      }),
  );
});
