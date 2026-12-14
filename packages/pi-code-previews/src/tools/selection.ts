import { codePreviewSettings, type CodePreviewToolName } from "pi-tool-presentation/settings";
import { getEffectiveCodePreviewToolSet } from "./policy";

export function getEnabledCodePreviewTools(settings = codePreviewSettings): Set<CodePreviewToolName> {
  return getEffectiveCodePreviewToolSet(settings.tools, settings);
}
