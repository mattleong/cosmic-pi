import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { ImageOutputFormatSchema, type ImageOutputFormat } from "../config/schema.ts";
import { ImageModelSchema, type ExtractedImageResult, type ImageAction, type ImageInput, type ImageModel } from "./types.ts";

const OptionalText = Schema.optional(Schema.NullOr(Schema.String));
const ImageGenerationItemSchema = Schema.Struct({
  type: Schema.Literal("image_generation_call"),
  id: OptionalText,
  status: OptionalText,
  revised_prompt: OptionalText,
  result: OptionalText,
  b64_json: OptionalText,
});
const TypedEvent = Schema.Struct({ type: Schema.String });
const OutputItemDoneSchema = Schema.Struct({ item: Schema.Unknown });
const PartialEventSchema = Schema.Struct({ type: Schema.optional(Schema.String), partial_image_b64: OptionalText, b64_json: OptionalText });
const FailedEventSchema = Schema.Struct({ response: Schema.Struct({ error: Schema.optional(Schema.NullOr(Schema.Struct({ message: OptionalText }))) }) });
const ProviderErrorEventSchema = Schema.Struct({ message: OptionalText });
const EventDiscriminantSchema = Schema.Struct({ type: Schema.optional(Schema.String) });

type ImageGenerationItem = typeof ImageGenerationItemSchema.Type;

type ImageStreamEvent = Data.TaggedEnum<{
  Image: { readonly image: ExtractedImageResult };
  ImageFailed: Record<never, never>;
  Failed: { readonly message: string };
  Ignored: Record<never, never>;
}>;
const ImageStreamEvent = Data.taggedEnum<ImageStreamEvent>();

const ignoredEvent = ImageStreamEvent.Ignored();
export const NO_REASON = "OpenAI gave no reason.";

const imageData = (value: string) => Str.trim(/^data:[^;,]+;base64,(.*)$/s.exec(value)?.[1] ?? value);

const normalizeImageItem = (item: ImageGenerationItem, fallbackId: string): ImageStreamEvent => {
  if (item.status === "failed") return ImageStreamEvent.ImageFailed();
  const raw = Predicate.isString(item.result) && Str.trim(item.result) ? item.result : item.b64_json;
  if (!raw) return ignoredEvent;
  return ImageStreamEvent.Image({
    image: {
      id: item.id ?? fallbackId,
      status: item.status ?? "completed",
      data: imageData(raw),
      ...(!Predicate.isNullish(item.revised_prompt) && { revisedPrompt: item.revised_prompt }),
    },
  });
};

export const decodeImageStreamEvent = Effect.fn("OpenAIImageProtocol.decodeEvent")(function* (value: Schema.Json, fallbackId: string) {
  const { type } = yield* Schema.decodeUnknownEffect(EventDiscriminantSchema)(value);
  if (type === "response.output_item.done" || type === "image_generation_call") {
    const nested = type === "response.output_item.done";
    const raw = nested ? (yield* Schema.decodeUnknownEffect(OutputItemDoneSchema)(value)).item : value;
    if (nested && (yield* Schema.decodeUnknownEffect(TypedEvent)(raw)).type !== "image_generation_call") return ignoredEvent;
    const image = yield* Schema.decodeUnknownEffect(ImageGenerationItemSchema)(raw);
    return normalizeImageItem(image, fallbackId);
  }
  if (type === "response.failed") {
    const event = yield* Schema.decodeUnknownEffect(FailedEventSchema)(value);
    return ImageStreamEvent.Failed({ message: event.response.error?.message ?? NO_REASON });
  }
  if (type === "error") {
    const event = yield* Schema.decodeUnknownEffect(ProviderErrorEventSchema)(value);
    return ImageStreamEvent.Failed({ message: event.message ?? NO_REASON });
  }
  if (type === undefined) {
    const partial = Predicate.hasProperty(value, "partial_image_b64") || Predicate.hasProperty(value, "b64_json");
    if (partial) yield* Schema.decodeUnknownEffect(PartialEventSchema)(value);
    else yield* Schema.decodeUnknownEffect(TypedEvent)(value);
  }
  return ignoredEvent;
});

const InputContentSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal("input_text"), text: Schema.String }),
  Schema.Struct({ type: Schema.Literal("input_image"), detail: Schema.Literal("auto"), image_url: Schema.String }),
]);
export const ImageRequestSchema = Schema.Struct({
  model: Schema.String,
  instructions: Schema.String,
  input: Schema.Array(Schema.Struct({ role: Schema.Literal("user"), content: Schema.Array(InputContentSchema) })),
  tools: Schema.Array(
    Schema.Struct({
      type: Schema.Literal("image_generation"),
      model: ImageModelSchema,
      output_format: ImageOutputFormatSchema,
      action: Schema.optional(Schema.Literals(["generate", "edit"])),
    }),
  ),
  tool_choice: Schema.Struct({ type: Schema.Literal("image_generation") }),
  parallel_tool_calls: Schema.Boolean,
  store: Schema.Boolean,
  stream: Schema.Boolean,
  include: Schema.Array(Schema.Unknown),
  client_metadata: Schema.Record(Schema.String, Schema.String),
});
type ImageRequest = typeof ImageRequestSchema.Type;

export function buildImageRequest(values: {
  readonly prompt: string;
  readonly model: string;
  readonly imageModel: ImageModel;
  readonly action: ImageAction;
  readonly outputFormat: ImageOutputFormat;
  readonly images: readonly ImageInput[];
}): ImageRequest {
  const content: Array<typeof InputContentSchema.Type> = [{ type: "input_text", text: values.prompt }];
  for (const image of values.images) {
    content.push({ type: "input_image", detail: "auto", image_url: `data:${image.mimeType};base64,${image.data}` });
  }
  const tool: ImageRequest["tools"][number] = { type: "image_generation", model: values.imageModel, output_format: values.outputFormat };
  return {
    model: values.model,
    instructions: "",
    input: [{ role: "user", content }],
    tools: [values.action === "auto" ? tool : { ...tool, action: values.action }],
    tool_choice: { type: "image_generation" },
    parallel_tool_calls: false,
    store: false,
    stream: true,
    include: [],
    client_metadata: { "x-codex-installation-id": "pi-better-openai" },
  };
}
