import type { Theme } from "@earendil-works/pi-coding-agent";
import * as Str from "effect/String";
import { TOOL_TITLE_COLOR } from "pi-cosmic-ui/tool";
import { captureCodePreviewPresentationPolicy } from "../preview/presentation-policy";
import type { PathIconMode } from "../config/schema";
import type { CodePreviewToolName } from "./names";

// Unicode is the portable default. Private-use glyphs require an explicit Nerd Font selection.
const icons = {
  read: { nerd: "󰈙", unicode: "≡" },
  write: { nerd: "󰏫", unicode: "✎" },
  edit: { nerd: "󰷉", unicode: "✂" },
  search: { nerd: "", unicode: "⌕" },
  find: { nerd: "󰱼", unicode: "◎" },
  list: { nerd: "", unicode: "▤" },
  run: { nerd: "", unicode: ">_" },
  code: { nerd: "󰘦", unicode: "{}" },
  agent: { nerd: "󰚩", unicode: "♙" },
  task: { nerd: "󰔟", unicode: "◷" },
  message: { nerd: "󰍡", unicode: "✉" },
  question: { nerd: "", unicode: "ⓘ" },
  mcp: { nerd: "", unicode: "⇄" },
  web: { nerd: "", unicode: "⊕" },
} as const;

type Family = keyof typeof icons;
const tools = new Map<string, readonly [string, Family]>([
  ["read", ["read", "read"]],
  ["ls", ["list", "list"]],
  ["find", ["find", "find"]],
  ["grep", ["search", "search"]],
  ["tool_search", ["find tools", "search"]],
  ["write", ["write", "write"]],
  ["edit", ["edit", "edit"]],
  ["bash", ["bash", "run"]],
  ["codemode", ["codemode", "code"]],
  ["background_task", ["task", "task"]],
  ["mcp", ["MCP", "mcp"]],
  ["agent_start", ["start agent", "agent"]],
  ["agent_await", ["await agent", "agent"]],
  ["agent_lifecycle", ["agent", "agent"]],
  ["agent_profiles", ["agent profiles", "agent"]],
  ["agent_read", ["inspect agents", "agent"]],
  ["agent_worktree", ["worktree", "agent"]],
  ["agent_send", ["message agent", "message"]],
  ["agent_contact_parent", ["contact parent", "message"]],
  ["agent_message", ["agent message", "message"]],
  ["agent_report", ["agent report", "agent"]],
  ["agent_question", ["agent question", "question"]],
  ["subagents_stopped", ["subagents stopped", "agent"]],
  ["subagent_update", ["subagent update", "agent"]],
  ["shared_checkout", ["shared checkout", "agent"]],
  ["ask_user", ["ask", "question"]],
  ["ask_user_async", ["ask asynchronously", "question"]],
  ["ask_user_async_control", ["question", "question"]],
  ["ask_user_answers", ["answers", "question"]],
  ["session_list", ["list sessions", "message"]],
  ["session_read", ["read session", "message"]],
  ["session_send", ["message session", "message"]],
  ["session_message", ["session message", "message"]],
  ["web_enable", ["web tools", "web"]],
  ["web_search", ["web search", "web"]],
  ["source_check", ["source check", "web"]],
  ["fetch_content", ["fetch content", "web"]],
  ["get_search_content", ["stored content", "web"]],
]);

export function getCodePreviewToolIcon(tool: string, mode: PathIconMode = captureCodePreviewPresentationPolicy().pathIcons): string | undefined {
  const entry = tools.get(tool);
  return entry && mode !== "off" ? icons[entry[1]][mode] : undefined;
}

/** Display only: keep registration names and unknown tools verbatim. */
export function toolTitle(name: string, label = tools.get(name)?.[0] ?? name, mode?: PathIconMode): string {
  const icon = getCodePreviewToolIcon(name, mode);
  // Preview producers may supply a longer action. Leave acronyms and the target untouched.
  const action = tools.has(name) && /^[A-Z][a-z]/u.test(label) ? Str.uncapitalize(label) : label;
  return icon ? `${icon} ${action}` : action;
}

export function renderCodePreviewToolTitle(tool: CodePreviewToolName, theme: Theme): string {
  return theme.fg(TOOL_TITLE_COLOR, theme.bold(toolTitle(tool)));
}
