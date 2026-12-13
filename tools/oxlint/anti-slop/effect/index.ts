import { eslintCompatPlugin } from "@oxlint/plugins";

import { noBooleanFilterRule } from "./rules/no-boolean-filter.ts";
import { noEffectRunnerImportsRule } from "./rules/no-effect-runner-imports.ts";

/** Opt-in Oxlint rules for Effect service and Layer architecture. */
const antiSlopEffectPlugin = eslintCompatPlugin({
  meta: { name: "anti-slop-effect" },
  rules: {
    "no-boolean-filter": noBooleanFilterRule,
    "no-effect-runner-imports": noEffectRunnerImportsRule,
  },
});

export default antiSlopEffectPlugin;
