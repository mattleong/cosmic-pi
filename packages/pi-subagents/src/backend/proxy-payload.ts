import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { BackendProxyResult } from "./model.ts";

export const MAX_PROXY_JSON_CHARS = 2 * 1024 * 1024;
type SubagentProxyPayload = BackendProxyResult | { readonly code: string; readonly message: string };

// The authenticated recipient validates the tool-specific schema; the backend only bounds the envelope.
const encode = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown));
export const encodeSubagentProxyPayload = (value: SubagentProxyPayload): string | undefined => {
  const encoded = encode(value);
  return Option.isSome(encoded) && encoded.value.length <= MAX_PROXY_JSON_CHARS ? encoded.value : undefined;
};
