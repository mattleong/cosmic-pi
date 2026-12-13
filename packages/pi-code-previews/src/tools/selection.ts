import { codePreviewSettings, type CodePreviewToolName } from "pi-tool-presentation/settings";
import { getEffectiveCodePreviewToolSet } from "./policy";

export function getEnabledCodePreviewTools(): Set<CodePreviewToolName> {
  return getEffectiveCodePreviewToolSet(codePreviewSettings.tools, codePreviewSettings);
}
