import { RuleTester } from "oxlint/plugins-dev";
import { packageBoundariesRule } from "./package-boundaries.ts";

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } });
const filename = "/repo/packages/pi-feature/src/main.ts";
const privateImport = { messageId: "privateImport" };
const testImport = { messageId: "testImport" };

tester.run("anti-slop/package-boundaries", packageBoundariesRule, {
  valid: [
    { filename, code: 'import "pi-cosmic-core/runtime"; export * from "./local.ts";' },
    {
      filename: "/repo/packages/pi-feature/tests/main.test.ts",
      code: 'import "pi-cosmic-core/testing/sdk";',
    },
    {
      filename: "/repo/packages/pi-feature/testing.ts",
      code: 'export * from "./src/testing/helpers.ts";',
    },
  ],
  invalid: [
    {
      filename,
      code: 'import type { T } from "../../pi-other/src/model.ts";',
      errors: [privateImport],
    },
    { filename, code: 'export * from "pi-other/src/private.ts";', errors: [privateImport] },
    { filename, code: 'export { helper } from "./testing/helper.ts";', errors: [testImport] },
    { filename, code: 'import("pi-cosmic-core/testing/sdk");', errors: [testImport] },
  ],
});
