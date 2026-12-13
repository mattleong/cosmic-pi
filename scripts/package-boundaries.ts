import type { PackageManifest } from "./package-manifest.ts";

// Each shared package may depend only on earlier ones. Features sit above the shared packages.
const shared = ["pi-cosmic-core", "pi-cosmic-ui", "pi-tool-presentation"];

function allowed(owner: string, dependency: string): boolean {
  const level = shared.indexOf(owner);
  const target = shared.indexOf(dependency);
  if (target >= 0) return level < 0 || target < level;
  // Child sessions integrate with questionnaires and the OpenAI fast-mode protocol.
  return owner === "pi-subagents" && ["pi-ask-user", "pi-better-openai"].includes(dependency);
}

export function packageBoundaryViolations(manifests: readonly PackageManifest[]): string[] {
  const workspace = new Set(manifests.map(({ name }) => name));
  const problems: string[] = [];
  for (const { name, dependencies, optionalDependencies, peerDependencies } of manifests) {
    for (const dependency of Object.keys({
      ...dependencies,
      ...optionalDependencies,
      ...peerDependencies,
    })) {
      if (workspace.has(dependency) && !allowed(name, dependency)) {
        problems.push(
          `${name} → ${dependency}: disallowed workspace dependency. Depend on a lower shared layer or review the integration in scripts/package-boundaries.ts.`,
        );
      }
    }
  }
  return problems;
}
