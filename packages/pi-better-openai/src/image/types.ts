import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fn from "effect/Function";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import type { JsonObject, JsonValue } from "pi-cosmic-core";
import { toolArgumentPreparer } from "pi-cosmic-core/tool-arguments";
import type { Static } from "typebox";
import {
  IMAGE_OUTPUT_FORMATS,
  IMAGE_SAVE_MODES,
  ImageOutputFormatSchema,
} from "../config/schema.ts";

export const IMAGE_MODELS = ["gpt-image-2.5-sunburst", "gpt-image-2.5-flare"] as const;
export const ImageModelSchema = Schema.Literals(IMAGE_MODELS);
export type ImageModel = typeof ImageModelSchema.Type;
export const DEFAULT_IMAGE_MODEL: ImageModel = "gpt-image-2.5-sunburst";

/** Live updates only; the settled receipt never carries a stage. */
const ImageStageSchema = Schema.Literals(["generating", "validating", "saving"]);
export type ImageStage = typeof ImageStageSchema.Type;
export const isImageStage = Schema.is(ImageStageSchema);
export const imageStageText = (stage: ImageStage) => `${Str.capitalize(stage)} image…`;

export const MAX_IMAGE_INPUTS = 5;
export const IMAGE_ACTIONS = ["auto", "generate", "edit"] as const;
export type ImageAction = (typeof IMAGE_ACTIONS)[number];

const PROMPT_MAX_LENGTH = 32_768;
const PATH_MAX_LENGTH = 4_096;
const MODEL_MAX_LENGTH = 256;
// Nonblank text is checked by argument preparation: providers such as llama.cpp reject `pattern`.
const boundedJsonString = (maximum: number) => ({
  type: "string" as const,
  minLength: 1,
  maxLength: maximum,
});
export const TOOL_PARAMS = {
  type: "object",
  properties: {
    prompt: {
      ...boundedJsonString(PROMPT_MAX_LENGTH),
      description:
        "When the user gives the prompt, pass their wording unchanged unless they ask you to refine it: the image model expands prompts itself, and rewording changes the request. When you originate the image, write the prompt.",
    },
    action: {
      type: "string",
      enum: IMAGE_ACTIONS,
      description: "auto (default) lets the image model choose between generate and edit.",
    },
    images: {
      type: "array",
      maxItems: MAX_IMAGE_INPUTS,
      items: boundedJsonString(PATH_MAX_LENGTH),
      description:
        "Workspace image files to edit or reference; to edit an earlier result, pass the savedPath of a save=project result.",
    },
    model: {
      ...boundedJsonString(MODEL_MAX_LENGTH),
      description:
        "Mainline Codex model override, for example openai-codex/gpt-6.1-sol. Use imageModel to select the hosted image model.",
    },
    imageModel: {
      type: "string",
      enum: IMAGE_MODELS,
      description:
        "Hosted image model. Defaults to gpt-image-2.5-sunburst for generation and precise editing; choose gpt-image-2.5-flare for faster generation.",
    },
    outputFormat: { type: "string", enum: IMAGE_OUTPUT_FORMATS },
    save: {
      type: "string",
      enum: IMAGE_SAVE_MODES,
      description:
        "Image file to keep; defaults to the configured mode. project saves under .pi/generated-images, usable later in images; custom saves to saveDir; none saves no file, but session history keeps the image.",
    },
    saveDir: {
      ...boundedJsonString(PATH_MAX_LENGTH),
      description:
        "Directory for save=custom, relative to the workspace or ~/; defaults to PI_IMAGE_SAVE_DIR.",
    },
  },
  required: ["prompt"],
  additionalProperties: false,
} as const;
export type ToolParams = Static<typeof TOOL_PARAMS>;

const decodeArgumentsObject = Schema.decodeUnknownOption(
  Schema.Record(Schema.String, Schema.MutableJson),
);
const isBlankEntry = (entry: JsonValue) =>
  entry === null || (Predicate.isString(entry) && Str.trim(entry).length === 0);

// Blank entries in `images` name no file, so they are dropped like blank optional fields.
const withoutBlankImages = ({ images, ...rest }: JsonObject): JsonObject => {
  if (!Arr.isArray(images)) return images === undefined ? rest : { ...rest, images };
  const named = Arr.filter(images, (entry) => !isBlankEntry(entry));
  return named.length > 0 ? { ...rest, images: named } : rest;
};

/**
 * Pi `prepareArguments` hook for openai_image: drops null and blank optional fields and blank
 * image paths, then validates with errors that name the offending field.
 */
export const prepareImageArguments = Fn.flow(
  decodeArgumentsObject,
  Option.map(withoutBlankImages),
  // Anything but a JSON object is left for the preparer to reject.
  Option.getOrUndefined,
  toolArgumentPreparer("openai_image", TOOL_PARAMS),
);
export type ImageInput = {
  readonly data: string;
  readonly mimeType: string;
};
export const CodexImageDetailsSchema = Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  prompt: Schema.String,
  revisedPrompt: Schema.optional(Schema.String),
  mimeType: Schema.String,
  savedPath: Schema.optional(Schema.String),
  model: Schema.String,
  imageModel: Schema.optional(Schema.String),
  action: Schema.Literals(IMAGE_ACTIONS),
  outputFormat: ImageOutputFormatSchema,
  /** Why the result differs from the request, such as a different returned format. */
  note: Schema.optional(Schema.String),
});
export type CodexImageDetails = typeof CodexImageDetailsSchema.Type;
export type CodexImageResult = CodexImageDetails & { readonly data: string };

export type ExtractedImageResult = Omit<
  CodexImageResult,
  "prompt" | "mimeType" | "savedPath" | "model" | "imageModel" | "action" | "outputFormat"
>;

const OpenAIImageOperationSchema = Schema.Literals([
  "auth",
  "config",
  "context",
  "input",
  "params",
  "request",
  "response",
  "save",
  "sharp",
  "stream",
  "timeout",
]);
type OpenAIImageOperation = typeof OpenAIImageOperationSchema.Type;

export class OpenAIImageError extends Schema.TaggedError<
  OpenAIImageError,
  { readonly brand: unique symbol }
>()("OpenAIImageError", {
  operation: OpenAIImageOperationSchema,
  message: Schema.String,
}) {}
export const fail = (operation: OpenAIImageOperation, message: string) =>
  OpenAIImageError.make({ operation, message });

/** How every failure of the OpenAI request itself begins, so presentation can find its cause. */
export const GENERATION_FAILED = "Image generation failed";
/** A failure of the request to OpenAI, with its cause: the provider's words where it gave any. */
export const generationFailure = (operation: OpenAIImageOperation, cause: string) =>
  fail(operation, `${GENERATION_FAILED}: ${cause}`);
export const failWith = (operation: OpenAIImageOperation, message: string) => () =>
  fail(operation, message);

/** Eight random lowercase hex digits, for provider-id fallbacks and file nonces. */
export const randomHex8 = Effect.map(Random.nextIntBetween(0, 0xffff_ffff), (value) =>
  Fn.pipe(value.toString(16), Str.padStart(8, "0")),
);
