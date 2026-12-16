import { getToolStateChanges, type SystemMessage } from "@earendil-works/pi-ai";
import type { ContextWithSystemEvent, ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import * as Schema from "effect/Schema";
import { decodeUnknownOrUndefined } from "pi-cosmic-core/schema/decode";

export const prefixEntryType = "pi-subagents-fork-prefix";
const Declaration = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  parameters: Schema.Record(Schema.String, Schema.Unknown),
  constrainedSampling: Schema.optionalKey(
    Schema.Union([
      Schema.Literal(false),
      Schema.Struct({ type: Schema.Literal("json_schema"), strict: Schema.Literals(["prefer", "require"]) }),
      Schema.Struct({
        type: Schema.Literal("grammar"),
        variants: Schema.Struct({ openai_lark: Schema.optionalKey(Schema.String), openai_regex: Schema.optionalKey(Schema.String) }),
      }),
    ]),
  ),
});
const decodePrefix = decodeUnknownOrUndefined(
  Schema.Struct({
    model: Schema.String,
    sections: Schema.Array(Schema.String),
    tools: Schema.String,
    rules: Schema.String,
    declarations: Schema.Array(Declaration),
  }),
);

// Only remember Pi's original tool loadout. Never install it as session state: Pi
// can restore executable tools from persisted system messages on tree navigation.
export function forkPrefix(branch: readonly SessionEntry[], model: string) {
  if (branch.some((entry) => entry.type === "compaction")) return undefined;
  const head = branch.find((entry) => entry.type === "message" || (entry.type === "custom" && entry.customType === prefixEntryType));
  if (head?.type === "custom") {
    const data = decodePrefix(head.data);
    return data?.model === model ? { id: head.id, data } : undefined;
  }
  if (head?.type !== "message" || head.message.role !== "system") return undefined;
  const { content, sections, toolsAdded } = head.message;
  if (content !== "" || !sections?.preamble || !sections.tools || !sections.rules || !toolsAdded?.length) return undefined;
  const data = decodePrefix({ model, sections: Object.keys(sections), tools: sections.tools, rules: sections.rules, declarations: toolsAdded });
  return data ? { id: head.id, data } : undefined;
}

// Build the historical head from the child's own sections, not the parent's
// project files, custom instructions or private addenda. The child's first
// system message still establishes its complete current role and tool policy.
function projectForkPrefix(messages: ContextWithSystemEvent["messages"], data: NonNullable<ReturnType<typeof decodePrefix>>) {
  const index = messages.findIndex((message) => message.role === "system");
  const current = messages[index];
  if (index < 1 || current?.role !== "system" || !current.sections?.tools || !current.sections.rules || current.content !== "" || !current.toolsAdded?.length)
    return undefined;
  const sections: Record<string, string> = {};
  for (const name of data.sections) {
    if (name === "addendum" || !Object.hasOwn(current.sections, name)) continue;
    const value = current.sections[name];
    if (value) sections[name] = value;
  }
  sections.tools = data.tools;
  sections.rules = data.rules;
  const head: SystemMessage = { role: "system", content: "", timestamp: current.timestamp, sections, toolsAdded: [...data.declarations] };
  const changes = getToolStateChanges(data.declarations, current.toolsAdded);
  const patch = Object.fromEntries(Object.entries(current.sections).filter(([name, value]) => sections[name] !== value));
  return { messages: [head, ...messages.slice(0, index), { ...current, sections: patch, ...changes }, ...messages.slice(index + 1)] };
}

// Pi can express both the new role and tool removals in place on these transports.
const supportsChanges = Schema.is(
  Schema.Union([
    Schema.Struct({ supportsMidConvoSystemMessages: Schema.Literal(true), supportsMidConvoToolChanges: Schema.Literal(true) }),
    Schema.Struct({ supportsMidConvoSystemMessages: Schema.Literal(true), supportsAdditionalTools: Schema.Literal(true) }),
  ]),
);

export function registerForkPrefix(pi: ExtensionAPI): void {
  pi.on("context_with_system", ({ messages }, ctx) => {
    const model = ctx.model;
    if (!model || !supportsChanges(model.compat) || messages[0]?.role === "system") return undefined;
    const entry = ctx.sessionManager.getBranch().find((item) => item.type === "custom" && item.customType === prefixEntryType);
    if (entry?.type !== "custom") return undefined;
    const data = decodePrefix(entry.data);
    return data?.model === `${model.provider}/${model.id}` ? projectForkPrefix(messages, data) : undefined;
  });
}
