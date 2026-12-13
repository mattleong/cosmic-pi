import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodePackageManifest } from "./package-manifest.ts";
import { workspacePackageDirectories } from "./workspace-manifest-paths.ts";

// Do not inherit user config, credentials, loader flags or the subagent environment.
function measure(script: string, ...args: string[]) {
  const home = mkdtempSync(join(tmpdir(), "cosmic-bench-"));
  try {
    if (script === "bench-session.ts") {
      mkdirSync(join(home, "agent"));
      mkdirSync(join(home, ".pi"));
      writeFileSync(join(home, "agent/settings.json"), '{"codePreview":{"toolCallTiming":false}}');
      writeFileSync(join(home, ".pi/settings.json"), '{"codePreview":{"readCollapsedLines":8}}');
      writeFileSync(join(home, "agent/code-previews.json"), '{"writeCollapsedLines":7}');
    }
    execFileSync(process.execPath, ["--expose-gc", join(import.meta.dirname, script), ...args], {
      cwd: home,
      env: {
        COSMIC_BENCH: "1",
        HOME: home,
        TMPDIR: home,
        PI_CODING_AGENT_DIR: join(home, "agent"),
      },
      stdio: "inherit",
      timeout: 60_000,
      killSignal: "SIGKILL",
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

console.log(`Node ${process.version} ${process.platform}/${process.arch} — cold Jiti imports`);
for (const directory of await workspacePackageDirectories()) {
  const manifest = decodePackageManifest(readFileSync(join(directory, "package.json"), "utf8"));
  for (const entry of manifest.pi?.extensions ?? []) {
    measure("bench-load.ts", join(directory, entry));
  }
}
measure("bench-session.ts");
