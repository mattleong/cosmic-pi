import {
  defineTool,
  type AgentToolResult,
  type ExtensionAPI,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { Text, type Component } from "@earendil-works/pi-tui";
import * as Fn from "effect/Function";
import * as Predicate from "effect/Predicate";
import {
  captureCodePreviewPresentationPolicy,
  withCodePreviewShell,
  type CompactAnimationScheduler,
} from "pi-code-previews";
import { toPiToolOutputSchema } from "pi-cosmic-core/schema/tool-output";
import { checkToolArguments } from "pi-cosmic-core/tool-arguments";
import { toolRunningLine, toolStatusLine } from "pi-cosmic-ui/tool";
import { formatAskUserOutcome } from "../questionnaire/format.ts";
import type { AskUserOutcome } from "../questionnaire/model.ts";
import {
  AskUserParameters,
  AskUserToolParameters,
  type AskUserRequest,
} from "../questionnaire/schema.ts";
import { askUserCompactSummaryFor } from "../ui/compact-summary.ts";
import {
  answerInCompactHeading,
  answersBody,
  callBody,
  cancelledLine,
  emptyBody,
  expandedResult,
  markReported,
  pendingRequest,
  stacked,
  type RenderContext,
} from "../ui/tool-body.ts";
import {
  callTitles,
  contentText,
  QUESTIONS_SHOWN,
  decodePresentation,
  type PresentationProgress,
  decodeOutcome,
  requestArguments,
  titlesByKey,
} from "../ui/tool-render-projection.ts";

import { questionnaireArgumentPreparer } from "./arguments.ts";
import { AskUserContractSchema } from "./contract-schema.ts";
import { askUserContract, questionnaireToolResult } from "./contract.ts";
import { QUESTIONNAIRE_GUIDELINES } from "./guidelines.ts";

type AskUserToolDetails = AskUserOutcome | PresentationProgress;

// Converted on first registration, so processes that never register the tool skip the cost.
const outputSchema = Fn.memoize(toPiToolOutputSchema);

export function registerAskUserTool(
  pi: ExtensionAPI,
  ask: (
    request: AskUserRequest,
    signal: AbortSignal | undefined,
    shown: () => void,
  ) => Promise<AskUserOutcome>,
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
    // A codemode script would hold one of Pi's few shared workers for the whole user wait.
    exposure: "model-only",
    outputSchema: outputSchema(AskUserContractSchema),
    executionMode: "sequential",
    execute(_toolCallId, input, signal, onUpdate) {
      // Progress tells the row the questions are on screen, so it waits on the user, not a spinner.
      const shown = () => onUpdate?.({ content: [], details: QUESTIONS_SHOWN });
      // Pi types execute against the advertised schema, not the narrower preparation result.
      const request = checkToolArguments(AskUserParameters, input)
        ? input
        : prepareArguments(input);
      return ask(request, signal, shown).then((outcome) =>
        questionnaireToolResult<AskUserToolDetails>(
          formatAskUserOutcome(outcome),
          outcome,
          askUserContract(outcome),
        ),
      );
    },
    renderCall(args, theme, context) {
      return callBody({ title: "Ask user", subtitle: callTitles(args) }, args, theme, context);
    },
    renderResult(result, options, theme, context) {
      markReported(context);
      if (options.isPartial)
        return new Text(
          decodePresentation(result.details) === "open"
            ? toolStatusLine(theme, "waiting", "Needs your input")
            : toolRunningLine(theme),
          0,
          0,
        );
      const details = decodeOutcome(result.details);
      const cancelled = details?.outcome === "cancelled" && !context.isError;
      if (options.expanded)
        return cancelled
          ? stacked([cancelledLine(theme), expandedContent(result, theme, context)])
          : expandedContent(result, theme, context);
      if (context.isError) return emptyBody();
      if (cancelled) return cancelledLine(theme);
      if (details?.outcome === "submitted") {
        // The heading names the questions, so a lone answer may leave its title to it.
        const state: unknown = context.state;
        return answersBody(
          details.answers,
          titlesByKey(context.args),
          theme,
          context,
          Predicate.isObject(state) ? state : undefined,
        );
      }
      return new Text(contentText(result.content), 0, 0);
    },
  });
  pi.registerTool(
    shell(tool, {
      // Read when the shell is, so the summary names what that style's collapsed row hides.
      compactSummary: askUserCompactSummaryFor(
        captureCodePreviewPresentationPolicy().toolCallCollapsedStyle,
      ),
      expandedContent: {
        renderCall: (args, theme, context) =>
          pendingRequest(theme, requestArguments(args), context),
        renderResult: (result, options, theme, context) =>
          expandedContent(result, theme, context, options.isPartial),
      },
      scheduleAnimation,
    }),
  );
}

function expandedContent<Details>(
  result: AgentToolResult<Details>,
  theme: Theme,
  context: Pick<RenderContext, "args" | "isError" | "state">,
  partial = false,
): Component {
  const details = decodeOutcome(result.details);
  const answers = details?.outcome === "submitted" ? details.answers : undefined;
  return expandedResult(
    {
      raw: contentText(result.content),
      isError: context.isError,
      decoded: details !== undefined,
      answers,
      ...(answers && { answerInHeading: answerInCompactHeading(answers, context) }),
      titles: titlesByKey(context.args),
      // The call still shows the request until the final result arrives.
      ...(!partial && { args: requestArguments(context.args) }),
    },
    theme,
  );
}
