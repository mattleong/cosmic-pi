import { dirname, resolve } from "node:path";
import { defineRule, type ESTree } from "@oxlint/plugins";

import { isStringLiteral } from "../shared/ast.ts";

const packagePath = /(?:^|\/)packages\/([^/]+)\/(.*)$/;
const testPath = /^(?:bench\/|tests\/|src\/testing\/|testing(?:\.ts|\/|$))/;

// Protect selected policy and engine entrypoints, not every directory named "model" or "service".
function isEngine(owner: string, path: string): boolean {
  if (owner === "pi-subagents") return /^src\/(?:domain|run)\//.test(path);
  if (owner === "pi-background-task") return /^src\/(?:task|config)\//.test(path);
  return false;
}

const presentationPackage =
  /^(?:pi-(?:cosmic-ui|tool-presentation|code-previews)|@earendil-works\/pi-tui)(?:\/|$)/;
const hostModule =
  /^src\/(?:(?:ui|tools|settings|application)(?:\/|\.|$)|boundary\/host-|extension\.)/;

export const packageBoundariesRule = defineRule({
  meta: {
    type: "problem",
    messages: {
      privateImport:
        "Use the other package's public exports instead of importing across package directories.",
      testImport: "Runtime code must not depend on a testing entrypoint.",
      engineImport:
        "Run and task engines must not depend on presentation or host registration. Move shared facts or protocols to a lower-level module.",
    },
  },
  createOnce(context) {
    function check(node: ESTree.Expression) {
      if (!isStringLiteral(node)) return;
      const owner = packagePath.exec(context.filename);
      if (!owner) return;
      const specifier = node.value;
      const local = specifier.startsWith(".") || specifier.startsWith("/");
      const target = local
        ? packagePath.exec(resolve(dirname(context.filename), specifier))
        : /^(pi-[^/]+)\/(.*)$/.exec(specifier);
      const engine = isEngine(owner[1] ?? "", owner[2] ?? "");
      if (
        engine &&
        (presentationPackage.test(specifier) ||
          (local && owner[1] === target?.[1] && hostModule.test(target?.[2] ?? "")) ||
          (specifier === "@earendil-works/pi-coding-agent" && owner[2] !== "src/config/store.ts"))
      ) {
        context.report({ node, messageId: "engineImport" });
        return;
      }
      if (!target) return;
      const [, name, path = ""] = target;
      if ((local && name !== owner[1]) || (!local && /^(src|tests)\//.test(path))) {
        context.report({ node, messageId: "privateImport" });
      } else if (!testPath.test(owner[2] ?? "") && testPath.test(path)) {
        context.report({ node, messageId: "testImport" });
      }
    }
    return {
      ImportDeclaration(node) {
        check(node.source);
      },
      ExportNamedDeclaration(node) {
        if (node.source) check(node.source);
      },
      ExportAllDeclaration(node) {
        check(node.source);
      },
      ImportExpression(node) {
        check(node.source);
      },
    };
  },
});
