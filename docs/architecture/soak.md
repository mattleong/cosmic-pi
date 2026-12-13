# Session resource soak

Run `pnpm test:soak` (or `node scripts/bench-runtime.ts --soak`) from the workspace root on macOS or Linux with `/bin/bash`. This is an opt-in diagnostic, separate from `pnpm bench` and validation.

The benchmark launcher starts a Node worker with GC exposed, a temporary home, working directory and agent path, and no inherited credentials or Pi settings. It limits the worker to 60 seconds and removes the temporary directory in `finally`. The worker imports `pi-ask-user` and `pi-background-task` once with Jiti. The extensions use real session runtimes and the registered background tool starts real local processes. The host, UI and session events are fixtures. This does **not** invoke Pi's `/reload`, reload module code, open a questionnaire or call a model.

After one warmup cycle, the worker runs 20 serial cycles. Each cycle:

1. Starts both extensions on a recording host and runs a Bash task that reports its PID to a temporary file and blocks on stdin. It uses only shell builtins: closing the worker's pipe ends the task even on abrupt worker exit, and the read has a 30-second timeout.
2. Emits shutdown and startup with reason `reload`, on the old and a fresh host respectively, keeping the same session identity. Checks that the new tool lists the task and its original process group is still alive.
3. Emits 25 `session_tree` events, waiting for each replacement to settle. Checks that both tools are replaced and that the first replacement retires the retained task group.
4. Starts another task, shuts down with reason `quit`, and checks that its process group is gone too. Shutdown runs in `finally`. Group probes use signal zero, not a second cleanup signal.

Failed activation, a broken handoff, an unexpected process group or unbalanced session event-bus subscriptions fail the probe. Subscription counts exclude listeners already present at factory registration, must stay stable across replacements and must return to zero on shutdown. This checks the recording host's event bus, not all listeners elsewhere in Pi.

Read the post-GC samples at baseline and every 100 replacements as a trend. Each reports heap used, RSS, active Node resource types and open descriptors in the worker (`/dev/fd` on macOS, `/proc/self/fd` on Linux, excluding entries already closed when checked). These include the harness and stdio. Compare repeated runs on the same machine; sustained growth merits investigation, but GC, JIT, allocator caching and terminal redirection can change the numbers. No numeric resource or performance thresholds are applied, and stable readings cannot rule out other leaks.
