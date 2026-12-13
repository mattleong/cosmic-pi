import { defineTool, type AgentToolResult, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { withCodePreviewShell, type CompactAnimationScheduler } from "pi-tool-presentation";
import { checkToolArguments } from "pi-cosmic-core/tool-arguments";
import { formatAskUserOutcome } from "../questionnaire/format.ts";
import type { AskUserOutcome } from "../questionnaire/model.ts";
import { AskUserParameters, AskUserToolParameters, type AskUserRequest } from "../questionnaire/schema.ts";
import { QUESTIONS_SHOWN, type PresentationProgress } from "../ui/tool-render-projection.ts";
import { questionnairePresentation, renderAsyncCall as renderQuestionnaireCall, renderBlockingResult } from "../ui/async-tool-render.ts";
import { questionnaireArgumentPreparer } from "./arguments.ts";
import { QUESTIONNAIRE_GUIDELINES } from "./guidelines.ts";

type AskUserToolDetails = AskUserOutcome | PresentationProgress;

export function registerAskUserTool(
  pi: ExtensionAPI,
  ask: (request: AskUserRequest, signal: AbortSignal | undefined, shown: () => void) => Promise<AskUserOutcome>,
  scheduleAnimation?: CompactAnimationScheduler,
  shell: typeof withCodePreviewShell = withCodePreviewShell,
): void {
  const prepareArguments = questionnaireArgumentPreparer("ask_user", AskUserParameters);
  const tool = defineTool({
    name: "ask_user",
    label: "Ask user",
    description: "Show the user one questionnaire and wait for the answers.",
    promptSnippet: "Ask the user for decisions you can't infer and wait for the answers",
    promptGuidelines: [...QUESTIONNAIRE_GUIDELINES],
    parameters: AskUserToolParameters,
    prepareArguments,
    // A codemode script would hold one of Pi's few shared workers for the whole user wait. With no
    // script caller, the result needs no structured output: the model reads the text, and
    // renderers and replay read the details.
    exposure: "model-only",
    executionMode: "sequential",
    execute(_toolCallId, input, signal, onUpdate) {
      // Progress tells the row the questions are on screen, so it waits on the user, not a spinner.
      const shown = () => onUpdate?.({ content: [], details: QUESTIONS_SHOWN });
      // Pi types execute against the advertised schema, not the narrower preparation result.
      const request = checkToolArguments(AskUserParameters, input) ? input : prepareArguments(input);
      return ask(request, signal, shown).then(
        (outcome): AgentToolResult<AskUserToolDetails> => ({ content: [{ type: "text", text: formatAskUserOutcome(outcome) }], details: outcome }),
      );
    },
    renderCall: renderQuestionnaireCall,
    renderResult: renderBlockingResult,
  });
  pi.registerTool(shell(tool, questionnairePresentation("blocking", scheduleAnimation)));
}
