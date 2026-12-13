import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { getCapabilities, imageFallback } from "@earendil-works/pi-tui";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

export function getTextContent(content: ReadonlyArray<{ readonly type: string; readonly text?: string }> | undefined): string {
  return content
    ? Arr.join(
        Arr.flatMap(content, (part) => (part.type === "text" ? [part.text ?? ""] : [])),
        "\n",
      )
    : "";
}

export function getFallbackResultText(content: AgentToolResult<unknown>["content"], showImages: boolean): string {
  const text = getTextContent(content);
  if (showImages && getCapabilities().images) return text;
  const images = Arr.flatMap(content, (part) => (part.type === "image" ? [imageFallback(part.mimeType)] : []));
  return Arr.join(Arr.filter([text, ...images], Str.isNonEmpty), "\n");
}
