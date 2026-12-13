# Informational benchmarks

Run `pnpm bench` from the workspace root after installing dependencies, or run one part:

```sh
node scripts/bench-runtime.ts
pnpm --filter pi-subagents exec vitest bench --run --reporter=verbose --experimental.viteModuleRunner=false
pnpm --filter pi-background-task exec vitest bench --run --reporter=verbose --experimental.viteModuleRunner=false
pnpm --filter pi-tool-presentation exec vitest bench --run --reporter=verbose
```

These are not validation gates. Compare several runs on the same idle machine with the same Node and dependency versions. Timings and memory deltas have no pass/fail thresholds; failed activation, unbalanced session subscriptions or broken fixtures invalidate a measurement.

## Runtime

The launcher reads workspace manifests and runs each probe serially in a fresh Node process with a temporary home, agent directory and working directory. It does not start Pi sessions or tools. It removes the temporary directories after each run.

- **Cold import:** for each declared `pi.extensions` entry, time Jiti creation and import through the default export, **not** factory invocation. Like Pi 1.10's extension loader, `moduleCache` is off. The filesystem transform cache is also disabled; peer packages resolve from the checkout rather than through Pi's aliases. Node startup, the initial Jiti package import and debugger snapshots are outside the timer. File counts are distinct new `file:` script URLs reported by V8 before vs. after import, including the entry, transitive dependencies and lazy loader code. Workspace counts are the subset under `packages/` excluding `node_modules`. This counts parsed files, not import edges, built-ins, data or work deferred until registration. Do not add the times to predict startup in a shared Pi process.
- **Warm reload:** load `pi-ask-user` once, then register the factory and emit `session_start` on a fresh recording host per cycle. Each `session_tree` replaces the real managed session runtime in place. `session_shutdown` closes the last runtime. These are separate timings, not end-to-end `/reload` latency. The host supplies an empty UI-enabled session, skips settings I/O and counts tool registrations instead of retaining historical definitions. No dialogs are opened. One cycle with 50 replacements warms the code, followed by 20 cycles of 25 replacements. Reported percentiles use nearest rank.
- **Settings:** after the retention snapshot, warm the one-shot Code Previews loader and measure 100 sequential calls. Each call reads global, trusted project and flat settings from the temporary directory and verifies a value from each. Includes runtime setup and disposal; excludes Jiti import and filesystem cold-cache effects.
- **Retention:** track session event-bus subscriptions above the factory-registration baseline after every replacement and shutdown. Compare post-GC heap, RSS and Node active resource types immediately before and after the measured cycles. These include the harness and timing samples. Allocator caching, JIT activity, GC and stdio affect these readings; unchanged counts cannot rule out other leaks.

## Example measurements

Node 26.15.0, macOS arm64, M4 Pro. Example from one local run; concurrent development can substantially change cold timings.

| Cold entry          | Import ms | Files | Workspace |
| ------------------- | --------: | ----: | --------: |
| pi-ask-user         |       984 |  1821 |       137 |
| pi-background-task  |      1147 |  1852 |       169 |
| pi-better-openai    |      1138 |  1891 |       166 |
| pi-code-previews    |      1292 |  1901 |       214 |
| pi-cosmic-ui        |       828 |  1782 |        96 |
| pi-directory-models |       531 |  1716 |        36 |
| pi-intercom         |        60 |     4 |         3 |
| pi-rex-btw          |       817 |  1791 |        99 |
| pi-subagents        |        59 |     4 |         3 |

Warm p50 / p95: registration and start **0.164 / 0.243 ms**, replacement **0.188 / 0.275 ms**, shutdown **0.066 / 0.089 ms**, one-shot settings **0.259 / 0.391 ms**. There was one session subscription while active, zero after shutdown and no change in Node resource counts. Heap changed by −0.80 MiB and RSS by +6.48 MiB across the measured cycles.

## Cold import attribution (opt-in)

Run `pnpm bench:profile` three times to compare the same entry under three fresh-process conditions. `cold` starts without preloads. `pi` imports `@earendil-works/pi-coding-agent` before the first file snapshot and timer. `pi+effect` also imports the `effect` root. These are native imports resolved from the entry, not stubs. Preloading moves work outside the measurement; it does not eliminate it.

The probe times Jiti's synchronous default transform. `first` includes loading Babel and transforming the entry; subsequent calls are grouped by workspace package. The remainder includes resolution, reads, VM compilation, dependency loading, evaluation and instrumentation. It is **not** exclusively runtime execution. Preloads warm overlapping dependencies and loader state, so differences are estimates, not additive per-library costs.

Example on the same platform, milliseconds. Each total is the median of three runs; cold components come from the run with the median cold total.

| Entry               | Cold total | Cold transform | Cold remainder | Pi preloaded total | Pi + Effect preloaded total |
| ------------------- | ---------: | -------------: | -------------: | -----------------: | --------------------------: |
| pi-code-previews    |       1213 |            746 |            467 |                965 |                         945 |
| pi-ask-user         |        897 |            511 |            387 |                680 |                         704 |
| pi-directory-models |        483 |            189 |            294 |                272 |                         243 |
| pi-subagents        |         59 |             56 |              3 |                 54 |                          55 |

Transforms dominated Code Previews and Ask User. Of Code Previews' 746 ms, 44 ms was the first transform, 296 ms its own remaining sources, 193 ms Tool Presentation, 133 ms Cosmic Core and 81 ms Cosmic UI (rounded). Directory Models spent more time outside transforms: preloading Pi removed 1,531 newly parsed files and reduced the median by 211 ms. The extra Effect preload was less conclusive: Ask User ranged from 649–720 ms with both preloads versus 679–709 ms with Pi alone. Subagents parsed only four new files in all conditions; its first transform alone took 47 ms cold. This measures its entry, not deferred work.

## Warm package benchmarks

Example means in milliseconds per operation (Vitest 5.0.3, same platform). These exclude startup. Rendering uses Vite for extensionless imports, so its module getter overhead can differ from Jiti. The other two commands disable Vite's module runner.

| Operation                                                                                                 | Example mean ms |
| --------------------------------------------------------------------------------------------------------- | --------------: |
| Change one leaf and project an eight-way run tree, 32 / 512 runs                                          | 0.0064 / 0.0633 |
| Append 1 MiB of multibyte logs to a fresh 256 KiB buffer, 64 B / 16 KiB writes, every eighth write stderr | 8.1592 / 2.6725 |
| Mount and draw one Pi tool row with a 20-line result at 120 columns, compact / expanded                   | 0.0114 / 0.0324 |
| Mount 1,000 historical tool rows, adopt retained renderers and draw compact at 120 columns                |         16.4141 |

Replay measures in-memory tool rows only, not transcript I/O, non-tool messages, model calls or terminal painting.
