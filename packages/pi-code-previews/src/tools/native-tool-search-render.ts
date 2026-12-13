import type { ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { countLabel } from "pi-cosmic-core/display";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import { renderExpansionAffordance, renderToolHeader } from "pi-cosmic-ui/tool";
import type { CodePreviewRendererAppearance } from "../application/renderer-contract";
import { compactPlainText } from "../preview/compact-row";
import { expandedArguments, expandedSection } from "../preview/expanded-section";
import { previewHeadingText } from "../preview/heading-wrap";
import { previewIssuesSlot } from "../preview/preview-issues";
import { hostContainer, hostValue } from "../shared/untrusted-value";
import { toolTitle } from "./presentation";
import { nativeRenderers } from "./native-renderers";
import { stack } from "./renderers/shared/components";
import { getFallbackResultText } from "./data/results";
import { hiddenResult, plainRows, runningLine, safeContent } from "./native-safe-content";
import { nativeToolSearchReceipt, nativeToolSearchSubject, nativeToolSearchSummary } from "./native-tool-search-summary";

export function createNativeToolSearchRenderers(appearance: CodePreviewRendererAppearance): ToolRenderers {
  const title = toolTitle("tool_search");
  return nativeRenderers("tool_search", appearance, {
    displayName: title,
    compactSummary: nativeToolSearchSummary,
    renderCall(args, theme, context, view) {
      const argumentsBody = () => {
        const input = hostValue(args);
        const text = invokeHostCallback(() => JSON.stringify(input, null, 2) ?? "", "");
        return safeContent(() => expandedArguments(theme, input), `Arguments\n${text}`);
      };
      if (view === "content") return argumentsBody();
      const subtitle = nativeToolSearchSubject(hostContainer(args));
      const heading = safeContent(() => previewHeadingText(() => renderToolHeader({ title, subtitle }, theme)), plainRows(`${title} ${subtitle}`, 1));
      return stack(heading, previewIssuesSlot(context), view === "expanded" ? argumentsBody() : undefined);
    },
    renderResult(result, options, theme, context, view) {
      const { state, isError } = context;
      if (view !== "collapsed") {
        const text = getFallbackResultText(result.content, context.showImages);
        if (!text) return stack();
        const label = context.isPartial ? "Progress" : isError ? "Error" : "Output";
        return safeContent(() => expandedSection(theme, label, new Text(compactPlainText(text), 0, 0)), `${label}\n${text}`);
      }
      if (options.isPartial) return safeContent(() => runningLine(theme, state), plainRows("Running…", 1));
      const receipt = isError ? undefined : nativeToolSearchReceipt(hostContainer(result.details));
      // Without a receipt the collapsed row hides the whole result, which its tag names.
      if (!receipt) return hiddenResult(isError ? "error" : "output", theme, context);
      // The receipt's count stands in for the listed tools where they would be.
      const label = `${countLabel(receipt.loaded.length, "tool")} listed`;
      return safeContent(() => new Text(renderExpansionAffordance(label, false, theme), 0, 0), plainRows(`▸ ${label}`, 1));
    },
  });
}
