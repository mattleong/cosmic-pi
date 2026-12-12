import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Fn from "effect/Function";
import * as Layer from "effect/Layer";
import * as MutableRef from "effect/MutableRef";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import * as TestClock from "effect/testing/TestClock";
import { AgentDirectory, nodePlatformLayer, SafeFile } from "pi-cosmic-core";
import {
  provideBuiltLayer,
  streamingHttpResponse,
  streamingHttpTestLayer,
  type StreamingHttpTestRequest,
} from "pi-cosmic-core/testing";
import { SharpAdapter } from "../src/boundary/sharp.ts";
import { DEFAULT_IMAGE_CONFIG, type ResolvedConfig } from "../src/config/schema.ts";
import { OpenAIImageService } from "../src/image/service.ts";
import { OpenAIImageError, type ImageStage, type ToolParams } from "../src/image/types.ts";
import { makeResolvedConfig, serializedSnapshot, testContext, testModel } from "./helpers.ts";

const registryToken = JSON.stringify({ access: "test-token", accountId: "acct_test" });
const unrelatedModel = testModel("unrelated-model", "anthropic", "anthropic-messages");
const encoder = new TextEncoder();
const responseBody = Stream.make(
  encoder.encode(
    `data: ${JSON.stringify({
      type: "image_generation_call",
      id: "generated",
      status: "completed",
      result: "YQ==",
    })}\n\n`,
  ),
);

/** Defaults: a signed-in context, the default configuration, and one completed image. */
function imageServiceLayer(
  options: {
    readonly context?: ReturnType<typeof testContext>;
    readonly config?: ResolvedConfig;
    readonly body?: Parameters<typeof streamingHttpResponse>[1];
    readonly requests?: StreamingHttpTestRequest[];
    readonly decodedFormats?: readonly string[];
    readonly decodes?: Uint8Array[];
    readonly status?: number;
  } = {},
) {
  const context = options.context ?? testContext({ token: registryToken });
  const config = options.config ?? makeResolvedConfig();
  const body = options.body ?? responseBody;
  let decodeIndex = 0;
  const http = streamingHttpTestLayer((request) => {
    options.requests?.push(request);
    return Effect.succeed(streamingHttpResponse(options.status ?? 200, body));
  });
  const sharp = Layer.succeed(
    SharpAdapter,
    SharpAdapter.of({
      decode: (bytes) =>
        Effect.sync(() => {
          options.decodes?.push(bytes);
          return { format: options.decodedFormats?.[decodeIndex++] ?? "png" };
        }),
    }),
  );
  return OpenAIImageService.layer({
    context: MutableRef.make(context),
    config: () => config,
  }).pipe(
    Layer.provide(Layer.merge(sharp, SafeFile.layer)),
    Layer.provide(Layer.mergeAll(nodePlatformLayer, http, AgentDirectory.layer("/agent"))),
  );
}

describe("OpenAIImageService", () => {
  it.effect("reports only stages reached by each request, without saving a rejected image", () =>
    Effect.gen(function* () {
      const service = yield* OpenAIImageService;
      const progress: ImageStage[] = [];
      const report = (stage: ImageStage) => progress.push(stage);
      yield* service.generate({ prompt: "no file", save: "none" }, report);
      expect(progress).toEqual(["generating", "validating"]);

      progress.length = 0;
      const failure = yield* service
        .generate({ prompt: "bad format", save: "project" }, report)
        .pipe(Effect.flip);
      expect(failure.operation).toBe("response");
      expect(progress).toEqual(["generating", "validating"]);
    }).pipe(provideBuiltLayer(imageServiceLayer({ decodedFormats: ["png", "unsupported"] }))),
  );

  it.effect("rejects unknown, blank, or unreadable parameters before any request", () => {
    const requests: StreamingHttpTestRequest[] = [];
    const hostile = new Proxy(
      { prompt: "hostile keys" },
      {
        ownKeys: () => {
          throw new Error("hostile");
        },
      },
    );
    const throwingPrompt = Object.defineProperty({ prompt: "throwing prompt" }, "prompt", {
      enumerable: true,
      get: () => {
        throw new Error("hostile");
      },
    });
    const layer = imageServiceLayer({ requests });
    return Effect.gen(function* () {
      const service = yield* OpenAIImageService;
      const extraKey = { prompt: "extra key", detail: "high" };
      const cases: ReadonlyArray<readonly [ToolParams, string | undefined]> = [
        [extraKey, "detail"],
        [{ prompt: " \n\t " }, "prompt"],
        [{ prompt: "long directory", saveDir: Fn.pipe("d", Str.repeat(5_000)) }, "saveDir"],
        [hostile, undefined],
        [throwingPrompt, undefined],
      ];
      for (const [params, field] of cases) {
        const failure = yield* service.generate(params).pipe(Effect.flip);
        expect(failure).toBeInstanceOf(OpenAIImageError);
        expect(failure).toMatchObject({ operation: "params" });
        if (field !== undefined) expect(failure.message).toContain(field);
      }
      expect(requests).toEqual([]);
    }).pipe(provideBuiltLayer(layer));
  });

  it.effect("treats blank optional parameters and blank image paths as absent", () => {
    const requests: StreamingHttpTestRequest[] = [];
    const layer = imageServiceLayer({
      context: testContext({ token: registryToken, model: () => unrelatedModel }),
      requests,
    });
    return Effect.gen(function* () {
      const result = yield* OpenAIImageService.use((service) =>
        service.generate({
          prompt: "blank options",
          model: "",
          saveDir: "  ",
          images: [" ", ""],
          save: "none",
        }),
      );
      expect(result).toMatchObject({
        status: "completed",
        model: DEFAULT_IMAGE_CONFIG.defaultModel,
      });
      expect(requests).toHaveLength(1);
    }).pipe(provideBuiltLayer(layer));
  });

  it.effect("reports the provider's error message from a rejected request", () =>
    Effect.gen(function* () {
      const generate = (body: string) =>
        OpenAIImageService.use((service) =>
          service.generate({ prompt: "rejected request", save: "none" }),
        ).pipe(
          provideBuiltLayer(
            imageServiceLayer({ body: Stream.make(encoder.encode(body)), status: 400 }),
          ),
          Effect.flip,
        );

      const rejected = yield* generate(
        '{"error":{"message":"Your request was rejected by the safety system.","type":"invalid"}}',
      );
      expect(rejected).toMatchObject({ operation: "request" });
      expect(rejected.message).toContain("400");
      expect(rejected.message).toContain("rejected by the safety system");

      const unstructured = yield* generate("<html>provider-page</html>");
      expect(unstructured.message).toContain("400");
      expect(unstructured.message).not.toContain("provider-page");
    }),
  );

  it.effect("fails a rejected request with its status when the error body stalls", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const body = Stream.make(encoder.encode('{"error":{"message":"never finished')).pipe(
        Stream.concat(Stream.fromEffect(Deferred.succeed(started, undefined)).pipe(Stream.drain)),
        Stream.concat(Stream.never),
      );
      const failure = yield* OpenAIImageService.use((service) =>
        service.generate({ prompt: "stalled rejection", save: "none" }),
      ).pipe(
        provideBuiltLayer(imageServiceLayer({ body, status: 503 })),
        Effect.flip,
        Effect.forkScoped({ startImmediately: true }),
      );

      yield* Deferred.await(started);
      yield* TestClock.adjust("1 second");

      const rejected = yield* Fiber.join(failure);
      expect(rejected).toMatchObject({ operation: "request" });
      expect(rejected.message).toContain("503");
      expect(rejected.message).not.toContain("never finished");
    }),
  );

  it.effect("keeps an image returned in another format and notes the difference", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "pi-openai-image-format-" });
      const result = yield* OpenAIImageService.use((service) =>
        service.generate({
          prompt: "format mismatch",
          outputFormat: "png",
          save: "custom",
          saveDir: directory,
        }),
      ).pipe(provideBuiltLayer(imageServiceLayer({ decodedFormats: ["webp"] })));
      expect(result).toMatchObject({ outputFormat: "webp", mimeType: "image/webp" });
      expect(result.savedPath).toMatch(/\.webp$/u);
      expect(yield* fs.exists(result.savedPath ?? "")).toBe(true);
      expect(result.note).toContain("webp");
      expect(result.note).toContain("png");
    }).pipe(provideBuiltLayer(nodePlatformLayer)),
  );

  it.effect("sends and decodes an input image named twice, or through a symlink, once", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "pi-openai-image-inputs-" });
      yield* fs.writeFile(`${workspace}/input.png`, encoder.encode("input bytes"));
      yield* fs.symlink(`${workspace}/input.png`, `${workspace}/alias.png`);
      const requests: StreamingHttpTestRequest[] = [];
      const decodes: Uint8Array[] = [];
      yield* OpenAIImageService.use((service) =>
        service.generate({
          prompt: "repeated input",
          images: ["input.png", "./input.png", "alias.png"],
          save: "none",
        }),
      ).pipe(
        provideBuiltLayer(
          imageServiceLayer({
            context: { ...testContext({ token: registryToken }), cwd: workspace },
            requests,
            decodes,
          }),
        ),
      );
      expect(
        Str.split(serializedSnapshot(requests[0]?.encodedJsonBody), "input_image"),
      ).toHaveLength(2);
      // One decoder process for the input and one for the generated image.
      expect(decodes).toHaveLength(2);
    }).pipe(provideBuiltLayer(nodePlatformLayer)),
  );

  it.effect("concurrent requests retain their admitted workspace and configuration", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const firstCwd = yield* fs
        .makeTempDirectoryScoped({ prefix: "pi-openai-first-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      const secondCwd = yield* fs
        .makeTempDirectoryScoped({ prefix: "pi-openai-second-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      const context = MutableRef.make({
        ...testContext({ token: registryToken, model: () => unrelatedModel }),
        cwd: firstCwd,
      });
      let config = makeResolvedConfig({
        image: { ...DEFAULT_IMAGE_CONFIG, defaultModel: "first-model", defaultSave: "project" },
      });
      const firstStarted = yield* Deferred.make<void>();
      const secondStarted = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let admitted = 0;
      const http = streamingHttpTestLayer(() =>
        Effect.gen(function* () {
          yield* Deferred.succeed(admitted++ === 0 ? firstStarted : secondStarted, undefined);
          yield* Deferred.await(release);
          return streamingHttpResponse(200, responseBody);
        }),
      );
      const image = OpenAIImageService.layer({ context, config: () => config }).pipe(
        Layer.provide(
          Layer.merge(
            SafeFile.layer,
            Layer.succeed(SharpAdapter, {
              decode: () => Effect.succeed({ format: "png" }),
            }),
          ),
        ),
        Layer.provide(Layer.mergeAll(nodePlatformLayer, http, AgentDirectory.layer("/agent"))),
      );
      yield* Effect.gen(function* () {
        const service = yield* OpenAIImageService;
        const firstStages: ImageStage[] = [];
        const secondStages: ImageStage[] = [];
        const first = yield* service
          .generate({ prompt: "first" }, (stage) => firstStages.push(stage))
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(firstStarted);
        MutableRef.set(context, { ...MutableRef.get(context), cwd: secondCwd });
        config = makeResolvedConfig({
          image: { ...DEFAULT_IMAGE_CONFIG, defaultModel: "second-model", defaultSave: "project" },
        });
        const second = yield* service
          .generate({ prompt: "second" }, (stage) => secondStages.push(stage))
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(secondStarted);
        expect(firstStages).toEqual(["generating"]);
        expect(secondStages).toEqual(["generating"]);
        yield* Deferred.succeed(release, undefined);
        const firstResult = yield* Fiber.join(first);
        const secondResult = yield* Fiber.join(second);
        expect(firstStages).toEqual(["generating", "validating", "saving"]);
        expect(secondStages).toEqual(["generating", "validating", "saving"]);
        expect(firstResult).toMatchObject({ prompt: "first", model: "first-model" });
        expect(secondResult).toMatchObject({ prompt: "second", model: "second-model" });
        expect(
          firstResult.savedPath && Fn.pipe(firstResult.savedPath, Str.startsWith(`${firstCwd}/`)),
        ).toBe(true);
        expect(
          secondResult.savedPath &&
            Fn.pipe(secondResult.savedPath, Str.startsWith(`${secondCwd}/`)),
        ).toBe(true);
      }).pipe(provideBuiltLayer(image));
    }).pipe(provideBuiltLayer(nodePlatformLayer)),
  );

  it.effect("concurrent requests capture each admitted active Codex model", () =>
    Effect.gen(function* () {
      let selected = testModel("first-codex-model", "openai-codex");
      const firstStarted = yield* Deferred.make<void>();
      const secondStarted = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let admitted = 0;
      const body = Stream.fromEffect(
        Effect.gen(function* () {
          yield* Deferred.succeed(admitted++ === 0 ? firstStarted : secondStarted, undefined);
          yield* Deferred.await(release);
        }),
      ).pipe(Stream.drain, Stream.concat(responseBody));
      const image = imageServiceLayer({
        context: testContext({ token: registryToken, model: () => selected }),
        config: makeResolvedConfig({
          image: { ...DEFAULT_IMAGE_CONFIG, defaultModel: "fallback-model", defaultSave: "none" },
        }),
        body,
      });
      yield* Effect.gen(function* () {
        const service = yield* OpenAIImageService;
        const first = yield* service
          .generate({ prompt: "first" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(firstStarted);
        selected = testModel("second-codex-model", "openai-codex");
        const second = yield* service
          .generate({ prompt: "second" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(secondStarted);
        selected = testModel("later-codex-model", "openai-codex");
        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.join(first)).toMatchObject({
          prompt: "first",
          model: "first-codex-model",
        });
        expect(yield* Fiber.join(second)).toMatchObject({
          prompt: "second",
          model: "second-codex-model",
        });
      }).pipe(provideBuiltLayer(image));
    }),
  );

  it.effect("returns a typed timeout and finalizes the interrupted response stream", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      let finalized = 0;
      const body = Stream.fromEffect(Deferred.succeed(started, undefined)).pipe(
        Stream.drain,
        Stream.concat(Stream.never),
        Stream.ensuring(
          Effect.sync(() => {
            finalized++;
          }),
        ),
      );
      const context = testContext({ token: registryToken, model: () => unrelatedModel });
      const config = makeResolvedConfig({
        image: {
          ...DEFAULT_IMAGE_CONFIG,
          defaultSave: "none",
          timeoutMs: 30_000,
        },
      });
      const failure = yield* OpenAIImageService.use((service) =>
        service.generate({ prompt: "timed request" }),
      ).pipe(
        provideBuiltLayer(imageServiceLayer({ context, config, body })),
        Effect.flip,
        Effect.forkScoped({ startImmediately: true }),
      );

      yield* Deferred.await(started);
      yield* TestClock.adjust("30 seconds");

      const timeout = yield* Fiber.join(failure);
      expect(timeout).toBeInstanceOf(OpenAIImageError);
      expect(timeout).toMatchObject({ operation: "timeout" });
      expect(finalized).toBe(1);
    }),
  );
});
