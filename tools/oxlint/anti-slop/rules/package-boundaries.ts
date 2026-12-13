import { dirname, resolve } from "node:path";
import { defineRule, type ESTree } from "@oxlint/plugins";

import { isStringLiteral } from "../shared/ast.ts";

const packagePath = /(?:^|\/)packages\/([^/]+)\/(.*)$/;
const testPath = /^(?:bench\/|tests\/|src\/testing\/|testing(?:\.ts|\/|$))/;

export const packageBoundariesRule = defineRule({
  meta: {
    type: "problem",
    messages: {
      privateImport:
        "Use the other package's public exports instead of importing across package directories.",
      testImport: "Runtime code must not depend on a testing entrypoint.",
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
