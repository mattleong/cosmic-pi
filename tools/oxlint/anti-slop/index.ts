import { eslintCompatPlugin } from "@oxlint/plugins";

import { noArrayFilterMapRule } from "./rules/no-array-filter-map.ts";
import { noCallableTypePredicateRule } from "./rules/no-callable-type-predicate.ts";
import { noEagerEffectFinalizerConditionRule } from "./rules/no-eager-effect-finalizer-condition.ts";
import { noEscapingRenderContextRule } from "./rules/no-escaping-render-context.ts";
import { noKnownValueWideningRule } from "./rules/no-known-value-widening.ts";
import { noLossyExpandedArgumentsRule } from "./rules/no-lossy-expanded-arguments.ts";
import { noManualAbortListenerRule } from "./rules/no-manual-abort-listener.ts";
import { noModuleMockingRule } from "./rules/no-module-mocking.ts";
import { noObjectParametersRule } from "./rules/no-object-parameters.ts";
import { noRawHostNotifyRule } from "./rules/no-raw-host-notify.ts";
import { noReduceAccumulatorCopyRule } from "./rules/no-reduce-accumulator-copy.ts";
import { noRuntimeTypeofRule } from "./rules/no-runtime-typeof.ts";
import { noRuntimeTypeOnlyTestsRule } from "./rules/no-runtime-type-only-tests.ts";
import { noUnknownParametersRule } from "./rules/no-unknown-parameters.ts";
import { noUnknownReturnsRule } from "./rules/no-unknown-returns.ts";
import { noUnknownTypeAliasesRule } from "./rules/no-unknown-type-aliases.ts";
import { noUnsafeDictionaryTypeRule } from "./rules/no-unsafe-dictionary-type.ts";
import { packageBoundariesRule } from "./rules/package-boundaries.ts";
import { requireCodePreviewShellRule } from "./rules/require-code-preview-shell.ts";

const antiSlopPlugin = eslintCompatPlugin({
  meta: { name: "anti-slop" },
  rules: {
    "no-array-filter-map": noArrayFilterMapRule,
    "no-callable-type-predicate": noCallableTypePredicateRule,
    "no-eager-effect-finalizer-condition": noEagerEffectFinalizerConditionRule,
    "no-escaping-render-context": noEscapingRenderContextRule,
    "no-known-value-widening": noKnownValueWideningRule,
    "no-lossy-expanded-arguments": noLossyExpandedArgumentsRule,
    "no-manual-abort-listener": noManualAbortListenerRule,
    "no-module-mocking": noModuleMockingRule,
    "no-object-parameters": noObjectParametersRule,
    "no-raw-host-notify": noRawHostNotifyRule,
    "no-reduce-accumulator-copy": noReduceAccumulatorCopyRule,
    "no-runtime-typeof": noRuntimeTypeofRule,
    "no-runtime-type-only-tests": noRuntimeTypeOnlyTestsRule,
    "no-unsafe-dictionary-type": noUnsafeDictionaryTypeRule,
    "no-unknown-parameters": noUnknownParametersRule,
    "no-unknown-returns": noUnknownReturnsRule,
    "no-unknown-type-aliases": noUnknownTypeAliasesRule,
    "package-boundaries": packageBoundariesRule,
    "require-code-preview-shell": requireCodePreviewShellRule,
  },
});

export default antiSlopPlugin;
