import * as Arr from "effect/Array";
import type { DelegationMode } from "../config/schema.ts";

/** Structured system-prompt section that carries non-default delegation guidance. */
export const DELEGATION_PROMPT_SECTION = "subagent_delegation";

/**
 * The root session's `agent_start` guideline that decides when to delegate. It states what a subagent costs and when that pays off rather than mandating
 * delegation. Each stronger mode replaces it with its own guideline, which the user opted in to, so the two never conflict.
 */
export const NORMAL_START_GUIDELINE =
  "Subagents cost a briefing and a separate context. Delegate a slice when it is independent of what you are doing and can run in parallel, or when it would fill your context with material you only need the conclusion of (broad exploration, external research, an independent review). Do the work yourself when it is small, serial, or quicker to do than to brief.";

/** Nested children already hold a bounded slice, so their delegation rule is restrained. */
export const NESTED_START_GUIDELINE =
  "Your parent assigned you a bounded task, and most assignments need no subagents. Start one only for a slice that is independent of the rest of your work and worth a briefing and a separate context, such as a broad search whose conclusion is all you need.";

/** Applies to every delegation mode and to nested calls. */
export const HANDOFF_START_GUIDELINE =
  'Unless you set context to "fork", give the child a condensed, self-contained handoff in the task. Don\'t make a separate model call to summarize the conversation.';

/** Added to the root's start guidelines when the user configured custom agents. */
export const CUSTOM_AGENT_START_GUIDELINE =
  "The user configured custom agents, listed under the agent parameter. When the user names one, or a slice matches an agent's description, set agent instead of profile; the agent supplies its own instructions and route.";

type DelegationPrompt = Readonly<{ startGuideline: string; section?: string | undefined }>;

// Each stronger mode lowers the bar the default sets. Its guideline says when to call agent_start;
// its section says what the user asked for and why, so the two don't repeat each other.
export const DELEGATION_PROMPTS = {
  normal: { startGuideline: NORMAL_START_GUIDELINE },
  encouraged: {
    startGuideline:
      "Delegate any slice larger than a quick lookup or a small edit that you can brief on its own, including well-scoped implementation, and launch independent slices together. Work directly when the task is tightly serial, needs the user, or is quicker to do than to brief.",
    section:
      "The user wants more delegation in this session. They accept the extra briefings and runs so that the main thread stays free for decisions, integration, and conversation with them.",
  },
  orchestration: {
    startGuideline:
      "Delegate by default: break each request into self-contained assignments and launch them with agent_start, in parallel where they are independent. Act directly only for a quick lookup, a trivial step such as a one-line fix, or when briefing would cost more than doing.",
    section: Arr.join(
      [
        "You are the orchestrator for this session. The user wants nearly all substantive work, including exploration, research, planning, implementation, and review, done by subagents, so that your context stays free for decomposition, coordination, verification, and conversation with them.",
        "- Read only enough to write precise, self-contained tasks; let subagents explore in depth.",
        "- Add a reviewer when a change is substantial or risky.",
        "- When parallel slices may touch the same files, run them one after another so their changes don't collide.",
        "- Check results in proportion to their risk: spot-check the key claims of an investigation instead of redoing it, and read the diff and run the tests for a change.",
      ],
      "\n",
    ),
  },
} as const satisfies Record<DelegationMode, DelegationPrompt>;
