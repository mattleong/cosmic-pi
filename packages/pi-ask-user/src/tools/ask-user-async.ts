import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Predicate from "effect/Predicate";
import {
  captureCodePreviewPresentationPolicy,
  withCodePreviewShell,
  type CompactAnimationScheduler,
} from "pi-code-previews";
import { defineTool, type ExtensionAPI, type Theme } from "@earendil-works/pi-coding-agent";
import { toPiToolOutputSchema } from "pi-cosmic-core/schema/tool-output";
import { checkToolArguments } from "pi-cosmic-core/tool-arguments";
import {
  AskUserAsyncParameters,
  AskUserAsyncToolParameters,
  AskUserAsyncControlParameters,
  type AskUserAsyncRequest,
  type AskUserAsyncControl,
} from "../questionnaire/schema.ts";
import type {
  AsyncQuestionnaireSnapshot,
  AsyncQuestionnaireResult,
  PendingPresentation,
} from "../questionnaire/async-model.ts";
import { formatAsyncAdmission, formatAsyncSnapshot } from "../questionnaire/format.ts";
import { asyncAskUserCompactSummaryFor } from "../ui/compact-summary.ts";
import { ASYNC_MESSAGE_TYPE } from "../boundary/host-delivery.ts";
import { pendingRequest, type QuestionnaireArgs, type RenderContext } from "../ui/tool-body.ts";
import { presentationProgress, requestArguments } from "../ui/tool-render-projection.ts";
import {
  renderAsyncCall,
  renderAsyncResult,
  renderAsyncMessage,
  renderAsyncContent,
} from "../ui/async-tool-render.ts";
import { questionnaireArgumentPreparer } from "./arguments.ts";
import {
  AskUserAsyncContractSchema,
  AskUserAsyncControlContractSchema,
} from "./contract-schema.ts";
import {
  askUserAsyncContract,
  askUserAsyncControlContract,
  questionnaireToolResult,
} from "./contract.ts";
import { SCRIPT_GUIDELINE, QUESTIONNAIRE_GUIDELINES } from "./guidelines.ts";

// Converted on first registration; only the TUI root registers the async tools.
const outputSchema = Fn.memoize(toPiToolOutputSchema);

const CONTROL_TOOL_NAME = "ask_user_async_control";

export const SCRIPTED_AWAIT_REFUSAL =
  "A script can't wait for answers. Call ask_user_async_control await directly; scripts can use status and cancel.";

export function registerAsyncAskUserMessageRenderer(pi: ExtensionAPI): void {
  pi.registerMessageRenderer(ASYNC_MESSAGE_TYPE, renderAsyncMessage);
}

/**
 * Refuses an await that another tool, such as a codemode script, issues: the caller would hold one
 * of Pi's few shared codemode workers for the whole user wait. Pi sets `parentToolCallId` only on
 * such nested calls, so the model's own awaits, and scripted status and cancel, run normally.
 */
export function registerScriptedAwaitBoundary(pi: ExtensionAPI): void {
  pi.on("tool_call", (event) =>
    event.parentToolCallId !== undefined &&
    event.toolName === CONTROL_TOOL_NAME &&
    Predicate.hasProperty(event.input, "action") &&
    event.input.action === "await"
      ? { block: true, reason: SCRIPTED_AWAIT_REFUSAL }
      : undefined,
  );
}

export function registerAsyncAskUserTools(
  pi: ExtensionAPI,
  start: (input: AskUserAsyncRequest, signal?: AbortSignal) => Promise<AsyncQuestionnaireSnapshot>,
  control: (
    input: AskUserAsyncControl,
    signal: AbortSignal | undefined,
    observe: (presentation: PendingPresentation) => void,
  ) => Promise<AsyncQuestionnaireResult>,
  scheduleAnimation?: CompactAnimationScheduler,
  shell: typeof withCodePreviewShell = withCodePreviewShell,
): void {
  const prepareArguments = questionnaireArgumentPreparer("ask_user_async", AskUserAsyncParameters);
  const presentation = {
    // Read when the shell is, so the summary names what that style's collapsed row hides.
    compactSummary: asyncAskUserCompactSummaryFor(
      captureCodePreviewPresentationPolicy().toolCallCollapsedStyle,
    ),
    expandedContent: {
      renderCall: (
        args: QuestionnaireArgs,
        theme: Theme,
        context: Pick<RenderContext, "isPartial">,
      ) => pendingRequest(theme, requestArguments(args), context),
      renderResult: renderAsyncContent,
    },
    scheduleAnimation,
  };
  pi.registerTool(
    shell(
      defineTool({
        name: "ask_user_async",
        label: "Ask user",
        description:
          "Show the user one questionnaire without waiting: returns a request ID once admitted, and the answers arrive later as a message. Up to 16 questionnaires can be pending.",
        promptSnippet: "Ask the user for decisions while you continue independent work",
        promptGuidelines: [
          "Use ask_user_async only when you have useful work that doesn't depend on the answers; otherwise use ask_user. Until the answers arrive, don't guess them or start the blocked work; when the independent work runs out, call ask_user_async_control await.",
          ...QUESTIONNAIRE_GUIDELINES,
          SCRIPT_GUIDELINE,
        ],
        renderCall(args, theme, context) {
          return renderAsyncCall(args, theme, context);
        },
        renderResult: renderAsyncResult,
        parameters: AskUserAsyncToolParameters,
        prepareArguments,
        outputSchema: outputSchema(AskUserAsyncContractSchema),
        executionMode: "sequential",
        execute(_id, input, signal) {
          const request = checkToolArguments(AskUserAsyncParameters, input)
            ? input
            : prepareArguments(input);
          return start(request, signal).then((snapshot) =>
            questionnaireToolResult(
              formatAsyncAdmission(snapshot),
              snapshot,
              askUserAsyncContract(snapshot),
            ),
          );
        },
      }),
      presentation,
    ),
  );
  pi.registerTool(
    shell(
      defineTool({
        name: CONTROL_TOOL_NAME,
        label: "Questionnaire",
        description:
          "Check status (without consuming the result), await, or cancel an async questionnaire. Cancel can return submitted if the user answered first. Interrupting await leaves the questionnaire open.",
        promptSnippet: "Check, await, or cancel an async questionnaire",
        renderCall(args, theme, context) {
          return renderAsyncCall(args, theme, context, true);
        },
        renderResult: renderAsyncResult,
        parameters: AskUserAsyncControlParameters,
        prepareArguments: questionnaireArgumentPreparer(
          CONTROL_TOOL_NAME,
          AskUserAsyncControlParameters,
        ),
        outputSchema: outputSchema(AskUserAsyncControlContractSchema),
        executionMode: "sequential",
        execute(_id, input, signal, onUpdate) {
          // Progress tells an await's row whether its questionnaire is on screen, hidden, or queued.
          const observe = (pending: PendingPresentation) =>
            onUpdate?.({ content: [], details: presentationProgress(pending) });
          return control(input, signal, observe).then((result) =>
            questionnaireToolResult(
              result.requests.length
                ? Arr.join(Arr.map(result.requests, formatAsyncSnapshot), "\n\n")
                : "No async questionnaires are retained in this runtime.",
              result,
              askUserAsyncControlContract(input, result),
            ),
          );
        },
      }),
      presentation,
    ),
  );
}
