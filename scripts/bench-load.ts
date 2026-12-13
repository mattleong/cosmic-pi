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
const profile = process.argv[3];
const options = { moduleCache: false, fsCache: false };
if (profile === "pi" || profile === "pi+effect") {
  const resolver = createJiti(entry, options);
  await import(resolver.esmResolve("@earendil-works/pi-coding-agent"));
  if (profile === "pi+effect") await import(resolver.esmResolve("effect"));
}
const transforms = new Map<string, number>();
let transformMs = 0;
const before = await loadedFiles();
const start = performance.now();
const jiti = createJiti(import.meta.url, options);
if (profile) {
  const transform = jiti.options.transform;
  if (!transform) throw new Error("Jiti has no default transform");
  jiti.options.transform = (input) => {
    const begin = performance.now();
    const result = transform(input);
    const duration = performance.now() - begin;
    // The first call also loads Babel; don't charge that to the entry package.
    const owner = input.filename?.startsWith(`${packages}/`)
      ? relative(packages, input.filename).split("/")[0]
      : undefined;
    const key = transforms.size === 0 ? "first" : (owner ?? "other");
    transforms.set(key, (transforms.get(key) ?? 0) + duration);
    transformMs += duration;
    return result;
  };
}
const factory = await jiti.import(entry, { default: true });
const elapsed = performance.now() - start;
const added = [...(await loadedFiles())].filter((file) => !before.has(file));
const Predicate = await import("effect/Predicate");
if (!Predicate.isFunction(factory)) throw new Error(`Missing extension factory: ${entry}`);
const workspace = added.filter(
  (file) => file.startsWith(prefix) && !file.includes("/node_modules/"),
);
console.log(
  `${relative(packages, entry)}${profile ? ` [${profile}]` : ""}: ${elapsed.toFixed(1)} ms, ${added.length} files (${workspace.length} workspace)`,
);
if (profile) {
  if (transforms.size === 0) throw new Error("No Jiti transforms observed");
  const breakdown = [...transforms].map(([key, ms]) => `${key}=${ms.toFixed(1)}`).join(" ");
  console.log(
    `  transform ${transformMs.toFixed(1)} ms (${breakdown}), remainder ${(elapsed - transformMs).toFixed(1)} ms`,
  );
}
