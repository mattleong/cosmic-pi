import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as FileSystem from "effect/FileSystem";
import * as Fn from "effect/Function";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Str from "effect/String";
import { isStrictlyInsidePathWith } from "pi-cosmic-core/platform/paths";
import type { SharpAdapterContract } from "../boundary/sharp.ts";
import { IMAGE_OUTPUT_FORMATS, type ImageOutputFormat } from "../config/schema.ts";
import { fail, failWith, generationFailure, randomHex8, type ExtractedImageResult } from "./types.ts";

const MAX_GENERATED_IMAGE_BYTES = 60 * 1024 * 1024;
const imageVerificationLostMessage = "OpenAI image post-commit verification could not stat the destination; skipping identity check.";

const saving = <A, E, R>(effect: Effect.Effect<A, E, R>, operation: string) => Effect.mapError(effect, failWith("save", `Unable to ${operation}.`));

const escaped = () => fail("save", "Image output directory escapes its protected root.");
const missingIdentity = failWith("save", "Unable to verify image temporary file identity.");

// Grouped repetition exhausts V8's regexp stack on ordinary multi-megabyte images.
const decodeStrictBase64 = (value: string): Buffer | undefined => {
  if (
    value.length === 0 ||
    value.length > Math.ceil(MAX_GENERATED_IMAGE_BYTES / 3) * 4 ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}(?![\s\S])/.test(value)
  )
    return undefined;
  const bytes = Buffer.from(value, "base64");
  return bytes.length <= MAX_GENERATED_IMAGE_BYTES ? bytes : undefined;
};

export const imageOutput = (dependencies: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path; readonly sharp: SharpAdapterContract }) => {
  const { fs, path, sharp } = dependencies;
  const isInside = (root: string, child: string) => isStrictlyInsidePathWith(path, path.resolve(root), path.resolve(child));
  const validatedGeneratedImage = Effect.fn("OpenAIImage.validateGeneratedImage")(function* (parsed: ExtractedImageResult, outputFormat: ImageOutputFormat) {
    const bytes = decodeStrictBase64(parsed.data);
    if (!bytes) return yield* generationFailure("response", "OpenAI returned invalid image data.");
    const metadata = yield* sharp
      .decode(bytes)
      .pipe(
        Effect.mapError((error) =>
          error.operation === "unavailable" ? fail("sharp", error.message) : generationFailure("response", "OpenAI returned unreadable image data."),
        ),
      );
    const actual = metadata.format === "jpg" ? "jpeg" : metadata.format;
    const actualFormat = IMAGE_OUTPUT_FORMATS.find((format) => format === actual);
    if (actualFormat === undefined) return yield* fail("response", `Codex returned ${actual ?? "unknown"} image data when ${outputFormat} was requested.`);
    // A valid image in another supported format is kept as returned rather than discarded.
    return {
      ...parsed,
      data: bytes.toString("base64"),
      mimeType: `image/${actualFormat}`,
      bytes,
      outputFormat: actualFormat,
      ...(actualFormat !== outputFormat && { note: `Codex returned ${actualFormat} instead of the requested ${outputFormat}` }),
    };
  });
  const persistImage = Effect.fn("OpenAIImage.persistImage")(function* (
    requestedDirectory: string,
    protectedBase: string | undefined,
    bytes: Uint8Array,
    outputFormat: ImageOutputFormat,
    providerId: string,
  ) {
    let canonicalBase: string | undefined;
    if (protectedBase) {
      canonicalBase = yield* saving(fs.realPath(protectedBase), "resolve protected output root");
      if (!isInside(protectedBase, requestedDirectory)) return yield* escaped();
      const inspect = "inspect image output path";
      let existingAncestor = path.resolve(requestedDirectory);
      while (!(yield* saving(fs.exists(existingAncestor), inspect))) {
        const parent = path.dirname(existingAncestor);
        if (parent === existingAncestor) return yield* fail("save", "Unable to resolve image output directory.");
        existingAncestor = parent;
      }
      const canonicalAncestor = yield* saving(fs.realPath(existingAncestor), inspect);
      if (canonicalAncestor !== canonicalBase && !isInside(canonicalBase, canonicalAncestor)) return yield* escaped();
    }
    yield* saving(fs.makeDirectory(requestedDirectory, { recursive: true }), "create image output directory");
    const canonicalDirectory = yield* saving(fs.realPath(requestedDirectory), "resolve image output directory");
    if (canonicalBase && canonicalDirectory !== canonicalBase && !isInside(canonicalBase, canonicalDirectory)) return yield* escaped();
    const now = yield* Clock.currentTimeMillis;
    const stamp = Fn.pipe(DateTime.formatIso(DateTime.makeUnsafe(now)), Str.replace(/[:.]/g, "-"));
    const safeId = Fn.pipe(providerId, Str.replace(/[^a-zA-Z0-9_-]/g, "_"), Str.slice(0, 48)) || "image";
    const nonce = `${yield* randomHex8}${yield* randomHex8}`;
    const extension = outputFormat === "jpeg" ? "jpg" : outputFormat;
    const destination = path.join(canonicalDirectory, `openai-image-${stamp}-${safeId}-${nonce}.${extension}`);
    const temporary = `${destination}.${nonce}.tmp`;
    let ownedIdentity: { readonly dev: bigint; readonly ino: bigint } | undefined;
    // Check directory entries with lstat: a replacement symlink can point at the owned inode.
    const isOwned = (info: FileSystem.File.Info) =>
      ownedIdentity !== undefined && info.type === "File" && Option.getOrUndefined(info.ino) === ownedIdentity.ino && info.dev === ownedIdentity.dev;
    const removeOwnedTemporary = Effect.gen(function* () {
      if (!ownedIdentity) return;
      if (isOwned(yield* fs.lstat(temporary))) yield* fs.remove(temporary);
    }).pipe(Effect.catchCause(() => Effect.logWarning("OpenAI image temporary file cleanup failed.")));
    const verifyPublicationSource = Effect.fn("OpenAIImage.verifyPublicationSource")(function* () {
      if (!ownedIdentity) return yield* missingIdentity();
      const actualTemporary = yield* saving(fs.realPath(temporary), "verify image temporary path");
      const visible = yield* saving(fs.lstat(temporary), "verify image temporary file");
      if (!isOwned(visible) || !isInside(canonicalDirectory, actualTemporary) || (canonicalBase && !isInside(canonicalBase, actualTemporary)))
        return yield* fail("save", "Image temporary file escaped its protected root.");
      return undefined;
    });
    // Once exclusive creation starts, cancellation must wait for the descriptor's
    // identity: cleanup cannot safely unlink a file by its generated name alone.
    const acquireTemporary = Effect.gen(function* () {
      const file = yield* saving(fs.open(temporary, { flag: "wx" }), "create image temporary file");
      const opened = yield* file.stat.pipe(Effect.mapError(missingIdentity));
      const ino = Option.getOrUndefined(opened.ino);
      if (opened.type !== "File" || ino === undefined) return yield* missingIdentity();
      ownedIdentity = { dev: opened.dev, ino };
      return file;
    }).pipe(Effect.uninterruptible);
    const writeTemporary = Effect.gen(function* () {
      const file = yield* acquireTemporary;
      yield* verifyPublicationSource();
      yield* saving(file.writeAll(bytes), "save generated image");
      return yield* saving(file.sync, "sync generated image");
    });
    // Close before linking. Writes and source checks remain interruptible; the
    // exclusive link and post-commit verification settle before cleanup.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const write = yield* Effect.exit(restore(Scope.provide(writeTemporary, scope)));
        const close = yield* Effect.exit(Scope.close(scope, write));
        if (Exit.isFailure(write)) return yield* Effect.failCause(write.cause);
        if (Exit.isFailure(close)) return yield* fail("save", "Unable to close image temporary file.");
        yield* restore(verifyPublicationSource());
        yield* saving(fs.link(temporary, destination), "publish generated image without clobbering");
        const published = yield* fs.lstat(destination).pipe(Effect.catchCause(() => Effect.as(Effect.logWarning(imageVerificationLostMessage), undefined)));
        if (published && !isOwned(published)) return yield* fail("save", "Published image did not match the owned temporary file.");
        return destination;
      }).pipe(Effect.ensuring(removeOwnedTemporary)),
    );
  });
  return { validatedGeneratedImage, persistImage } as const;
};
