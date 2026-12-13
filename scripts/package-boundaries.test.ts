import assert from "node:assert/strict";
import { test } from "node:test";
import { packageBoundaryViolations } from "./package-boundaries.ts";

const version = "1.0.0";
const core = { name: "pi-cosmic-core", version };
const ui = { name: "pi-cosmic-ui", version, dependencies: { [core.name]: version } };
const presentation = {
  name: "pi-tool-presentation",
  version,
  dependencies: { [ui.name]: version },
};
const previews = {
  name: "pi-code-previews",
  version,
  dependencies: { [presentation.name]: version },
};
const ask = {
  name: "pi-ask-user",
  version,
  dependencies: { [ui.name]: version, [presentation.name]: version },
};

await test("shared layers and the explicit child integration can depend downwards", () => {
  assert.deepEqual(
    packageBoundaryViolations([
      core,
      ui,
      presentation,
      previews,
      ask,
      { name: "pi-subagents", version, dependencies: { [ask.name]: version, effect: version } },
    ]),
    [],
  );
});

await test("rejects inverted shared layers and unrelated feature dependencies across runtime fields", () => {
  const violations = packageBoundaryViolations([
    { ...core, peerDependencies: { [ui.name]: version } },
    { ...ui, optionalDependencies: { [ask.name]: version } },
    ask,
    { name: "pi-new", version, dependencies: { [ask.name]: version } },
  ]);
  assert.equal(violations.length, 3);
});

await test("presentation and questionnaires cannot depend on the code preview extension", () => {
  const violations = packageBoundaryViolations([
    ui,
    previews,
    { ...presentation, dependencies: { [previews.name]: version } },
    { ...ask, dependencies: { [previews.name]: version } },
  ]);
  assert.equal(violations.length, 2);
});
