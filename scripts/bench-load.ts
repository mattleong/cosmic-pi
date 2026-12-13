import { Session } from "node:inspector/promises";
import { relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createJiti } from "jiti";

// Enabling the debugger replays already parsed scripts, including both Node and
// Jiti's VM scripts. Keep the debugger disconnected during the timed import.
async function loadedFiles() {
  const session = new Session();
  const files = new Set<string>();
  session.connect();
  try {
    session.on("Debugger.scriptParsed", ({ params: { url } }) => {
      if (url.startsWith("file:")) files.add(url);
    });
    await session.post("Debugger.enable");
    return files;
  } finally {
    session.disconnect();
  }
}

const entry = process.argv[2];
if (!entry || !process.env.COSMIC_BENCH) throw new Error("Run node scripts/bench-runtime.ts");
const packages = resolve(import.meta.dirname, "../packages");
const prefix = `${pathToFileURL(packages).href}/`;
const before = await loadedFiles();
const start = performance.now();
const jiti = createJiti(import.meta.url, { moduleCache: false, fsCache: false });
const factory = await jiti.import(entry, { default: true });
const elapsed = performance.now() - start;
const added = [...(await loadedFiles())].filter((file) => !before.has(file));
const Predicate = await import("effect/Predicate");
if (!Predicate.isFunction(factory)) throw new Error(`Missing extension factory: ${entry}`);
const workspace = added.filter(
  (file) => file.startsWith(prefix) && !file.includes("/node_modules/"),
);
console.log(
  `${relative(packages, entry)}: ${elapsed.toFixed(1)} ms, ${added.length} files (${workspace.length} workspace)`,
);
