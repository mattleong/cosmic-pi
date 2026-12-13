import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { packageBoundaryViolations } from "./package-boundaries.ts";
import { decodePackageManifest } from "./package-manifest.ts";
import { workspacePackageDirectories } from "./workspace-manifest-paths.ts";

const directories = await workspacePackageDirectories();
const manifests = await Promise.all(
  directories.map(async (directory) =>
    decodePackageManifest(await readFile(join(directory, "package.json"), "utf8")),
  ),
);
const problems = packageBoundaryViolations(manifests);
if (problems.length > 0) throw new Error(problems.join("\n"));
console.log(`Checked workspace dependency direction for ${manifests.length} packages.`);
