import { RuleTester } from "oxlint/plugins-dev";
import { packageBoundariesRule } from "./package-boundaries.ts";

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } });
const filename = "/repo/packages/pi-feature/src/main.ts";
const run = "/repo/packages/pi-subagents/src/run/assignment.ts";
const task = "/repo/packages/pi-background-task/src/task/model.ts";
const engineImport = { messageId: "engineImport" };
const privateImport = { messageId: "privateImport" };
const testImport = { messageId: "testImport" };

tester.run("anti-slop/package-boundaries", packageBoundariesRule, {
  valid: [
    { filename: run, code: 'import "../backend/model.ts"; export * from "../domain/routing.ts";' },
    { filename: task, code: 'import "pi-cosmic-core/platform/process";' },
    {
      filename: "/repo/packages/pi-background-task/src/ui/row.ts",
      code: 'import "../task/model.ts";',
    },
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
    { filename: run, code: 'import type { Row } from "../ui/row.ts";', errors: [engineImport] },
    { filename: run, code: 'export * from "../tools/proxy-protocol.ts";', errors: [engineImport] },
    { filename: run, code: 'import("../application/register.ts");', errors: [engineImport] },
    { filename: run, code: 'import "@earendil-works/pi-coding-agent";', errors: [engineImport] },
    { filename: task, code: 'import "pi-tool-presentation";', errors: [engineImport] },
    { filename: task, code: 'export * from "pi-cosmic-ui/manager";', errors: [engineImport] },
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
