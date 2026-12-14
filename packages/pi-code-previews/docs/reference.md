# pi-code-previews reference

Detailed presentation, configuration, and native-tool behavior behind the [README](../README.md). The [tool presentation standard](../../../docs/architecture/tool-presentation.md) is the normative contract for admission, issues, expansion, and timing; this file adds only what it and [ARCHITECTURE.md](../ARCHITECTURE.md) don't cover. See [extension-authors.md](extension-authors.md) for the public integration API and [third-party-renderers.md](third-party-renderers.md) for the `pi-web-access` adapter.

## Settings commands and health

The `/code-previews health` panel groups syntax highlighting, tool-row appearance, collapsed-preview toggles, and one row per tool. Each tool row states whether it is previewed, off, unavailable, owned by another extension, or failed to install its write hook, and notes when a settings change waits for `/reload`. Individual builtin/codemode/tool-search preview toggles are available in the **Preview tools** submenu of `/code-previews settings`. `codemode` and `tool_search` are included in the default preview-tools selection; existing explicit `tools` lists must add them to opt in.

Public metadata is rechecked when choosing renderers. Resolver precedence follows Pi's extension load order, without execution registration conflicts. Startup ordering, replay, and write's execution hook are covered in [ARCHITECTURE.md](../ARCHITECTURE.md#host-ownership-and-replay).

## Native tool search

Foreign, inline, duplicate, and missing ownership never gain native semantic presentation; see [registration and policy](../../../docs/architecture/tool-presentation.md#registration-and-policy) for admission.

Collapsed rows show a bounded query and **N tools listed** from a valid native `details.loaded` receipt, including zero.

Pi alone owns the native tool's inactive-by-default, model-only exposure. Native search can find and activate inactive deferred/codemode tools; rendering or replaying a search never does so.

## Native codemode

Code Previews chooses native `codemode` renderers only when public source metadata identifies `builtin:codemode`. Later MCP activation gets presentation without `/reload`.

Pi retains parameter schemas, grammar, prompt metadata, live `codemode.mode`/`inlineBudget`, model access, nested permission hooks, cancellation, and branch-scoped `store()`/`load()` behavior.

Cancelled/unsettled children leave the overall outcome unconfirmed. A native failure header remains a failure: guest-controlled error names and stacks cannot prove cancellation, so abort diagnostics are retained without asserting a typed stop reason. Complete leading paths and targets survive later JSON truncation; cut string values carry an ellipsis. MCP and background-task rows show observed actions and targets, never inferred fields beyond the preview.

Direct unshadowed `api`, `searchTools`, `describeTool`, and `describeNamespace` calls add a **tool discovery** hint. An explicit static MCP tool target or `namespace: "mcp__…"`, in any letter case, adds **MCP discovery** instead; for `api(...)` that means a string argument (or an array-literal element) naming an `mcp__…` namespace, tool, or MCP resource tool, or an object argument with such a `namespace`. Bare names such as `api("github")` stay **tool discovery**. Comments and strings stay unclassified, and model dispatches retain the generic call counter. The remaining discovery rules are in the [presentation standard](../../../docs/architecture/tool-presentation.md#registration-and-policy).

Native MCP calls inside Code Mode show readable `mcp call server / tool` rows from unambiguous registered `mcp__*` aliases, including short collision-hash suffixes. Resource read/list/template targets that are cut carry an ellipsis. This uses the existing `codemode` preview toggle.

Call evidence, collapsed limits, expansion order, and timing follow the [presentation standard](../../../docs/architecture/tool-presentation.md#registration-and-policy).

Expanded output omits Pi's `Script completed`/`Wall time` header, because the heading shows the outcome and duration. A script error appears once: in the failure issue's detail, or in a **Script error** section when a failed call already explains the failure. Text items that are JSON objects or arrays, such as nested tool results, appear as indented `key: value` lines with multiline strings as blocks; every key and value stays visible. A call's arguments preview appears only when its heading can't show every argument. Node filesystem errors from nested calls read like direct calls ("File not found"), with the raw error in the detail.

## Standalone native MCP

Standalone native MCP previews share Code Previews' appearance settings and session-owned scheduler. Previously persisted `nativeMcpPreviews` fields are inert unknown data, preserved by ordinary saves. Admission, ownership, and saved-output handling are in the [presentation standard](../../../docs/architecture/tool-presentation.md#registration-and-policy).

## Configuration

File locations and precedence are in the [README](../README.md#configuration). Invalid fields retain the preceding value. A choice in the settings panel applies globally: the panel removes an override only when every project would then inherit the chosen value. **Restore defaults** removes the panel's overrides, so values from `settings.json` and the built-in defaults apply again. See [settings and state](../ARCHITECTURE.md#settings-and-state) for trust, persistence, and error reporting.

### Compact collapsed calls

You can also choose **Collapsed tool calls** under **Appearance** in `/code-previews settings`.

Tool headings use lowercase actions such as `bash`, `read`, `search`, and `codemode` (keeping acronyms such as `MCP`) without changing the tool identifiers sent to Pi. Complete, unranged text reads include a line count. Tool names share the active theme’s accent color. Monochrome icons distinguish the tools. `pathIcons` controls both tool icons and path-list icons: `unicode` (default), `nerd` (requires a Nerd Font), or `off`. Reload after changing it. The status glyph is independent of that color. Compact headings emphasize filenames, search terms and counts; visible durations warm up at 30 seconds. Expanded Code Mode and MCP results show short JSON fields in aligned columns and keep the original text when conversion could lose keys or numeric precision.

In compact mode, ordinary collapsed calls use one extension-rendered text row while arguments arrive, during execution, and after settlement. The row prioritizes the status glyph, tool name and optional action, then the target subject and whole counter tokens. Counters can offer a shorter fallback such as `3 failed` for narrow rows; without counters, the first nonempty metadata item is selected. Counters can use the remaining terminal cells while preserving up to 12 subject cells. Long subjects yield space to whole progress counters before those counters are dropped. Shortened paths keep the filename and as many nearby directories as fit. When no counter or metadata is present, enabled timing appears once a call has run for at least one second. Counts take priority when both cannot fit. An expandable heading ends in a dim `▸` at every width that can fit it. Optional fields disappear before the identity is clipped at very narrow widths. Beneath the row, a collapsed compact call shows only one line per error, warning, or pending question; output, messages, reports, and answers wait for expansion. Code Mode groups consecutive quick reads, searches or listings of the same type in its collapsed tree. A group of reads names the shared parent directory; searches show their common explicit target. Mixed or incomplete targets show only a count. A group shows a spinner while any of its calls are running. A green check replaces the spinner when a call or group returns. It marks completion, not a verdict on the result. Failed, cancelled, unconfirmed, slow and charged calls remain separate. The heading counts calls, not groups. Expand to inspect every recorded target. Pi owns the spacing and independent expansion of standalone tool rows, which remain separate. See [collapsed compact rows](../../../docs/architecture/tool-presentation.md#collapsed-compact-rows). Counters are never partially displayed. The running icon animates even when `toolCallTiming` is off; it stops after settlement or session shutdown. With timing off, expansion pauses the hidden icon's animation and collapsing resumes it. Pending calls have no execution duration, and restored calls do not gain a fabricated duration.

When space is tight, a plain pnpm, npm or Yarn workspace command can shorten to `pnpm … vitest run`, keeping the invoked tool visible. Expansion shows the original command. Running shell calls prioritize measured elapsed time when timing is enabled.

For a single recognized shell command, a complete report can add a count to the heading (Vitest/Jest, ESLint/Oxlint, TypeScript, Vite, Git status or diff statistics). The command's exit status still determines success or failure. Ambiguous reports stay in the expanded output.

In compact mode, ordinary live output and pending write/edit previews stay hidden until expanded. In both styles, expanding a running `bash` call shows all output Pi currently supplies, updated as the command runs. Collapsing returns to the latest five lines in preview mode when result previews are enabled. Known filesystem and command-status errors get short messages ("File not found", "Exit code 1"). Common Unix diagnostics add their cause, such as "Exit 1: notes.txt not found" or "Exit 127: command pnpx not found". Expanded failures keep the complete output without repeating the exit status. An applied edit or small rewrite whose diff shows every requested line omits the separate requested text, and Pi's routine success confirmation is omitted; other result text stays visible. Calls Pi rejects before they run, for malformed JSON or arguments that don't match the tool's schema, say so briefly and keep Pi's complete diagnostic and received arguments on expansion; a rejection that arrives with empty arguments shows no argument-derived target. Numeric-string read ranges and grep limits display as the numbers Pi coerces them to. Routine read-range and known complete-line pagination hints, including read byte caps, appear only when expanded. Byte-cap hints require a recognized numeric size-limit footer and explicit evidence that the final returned line is complete. Routine grep/find/ls result caps use a quiet `limit reached: N` counter, prioritized over optional metadata and timing. A reached cap does not establish a total, additional results, or how many survived output truncation. Successful writes use `diff skipped: size` or `diff skipped: complexity` metadata only for structured size evidence or computed guards with known previous contents. Missing history, non-regular previous paths, unclassified skip reasons, and missing edit diffs are informational, since they concern the preview rather than the change; possible secrets are warnings. Other byte caps, partial lines, oversized-line recovery, and unknown truncation are warnings too. Compact mode takes precedence over per-tool collapsed-preview toggles and line limits; those retain their existing meaning in `preview` mode. `toolCallTiming` remains independent.

### Project settings

You can set defaults in `.pi/settings.json`:

```json
{
  "codePreview": {
    "shikiTheme": "dark-plus",
    "wordEmphasis": "all",
    "toolCallBackground": "border",
    "toolCallCollapsedStyle": "preview",
    "toolCallTiming": true,
    "readContentPreview": false,
    "writeContentPreview": false,
    "editDiffPreview": false,
    "grepResultPreview": false,
    "findResultPreview": false,
    "lsResultPreview": false,
    "bashResultPreview": false,
    "grepCollapsedLines": 40,
    "pathListCollapsedLines": 40,
    "pathIcons": "unicode",
    "tools": ["bash", "write", "edit", "find", "ls"]
  }
}
```

Preview writes retain Pi's direct-write semantics so symlinks, hard links, open descriptors, file modes, and inode identity behave like the built-in write tool.

In `preview` style, collapsed edit diffs can fold long stretches of unchanged lines behind a count. Expand to see every retained line. The `all` setting and previews already clipped by the line limit skip this folding.

In `preview` style, when content/result/diff previews are disabled, collapsed successful output or code previews are hidden while the tool call stays visible; use pi's expand shortcut to view them on demand. `writeContentPreview: false` hides collapsed write content and write diffs, and `editDiffPreview: false` hides collapsed proposed/applied edit diffs. `bashResultPreview: false` applies to all successful `bash` output, while grep/find/ls result toggles also hide matching `bash` commands that start with `grep`, `find`, or `ls`.

Compact calls and messages stay unframed in both views. `toolCallBackground` defaults to `off`. Preview style can opt into a filled tool background (`on`) or a frame around collapsed previews (`border`). Successful preview borders are neutral. Expansion always removes the border.

`toolCallTiming: false` hides tool durations, including measured durations in nested compact call trees. Measured durations appear inline in compact summaries, collapsed and expanded. Preview-style rendering uses the result footer, except in a collapsed bordered preview, where timing appears in the top-right corner.

## Benchmarks

From a source checkout, diff/edit rendering benchmarks are available for local performance checks:

```bash
pnpm bench:recommended
```

Individual suites cover diff wrapping, edit renderer previews, write/edit diff generation, and word-emphasis/pathological changed-line pairing. See [word-emphasis.md](word-emphasis.md) for word-emphasis accuracy notes, confidence scoring, telemetry, the golden-corpus workflow, and its accuracy and pathology commands.
