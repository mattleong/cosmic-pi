# pi-tool-presentation

Reusable tool and message rendering for Pi 1.10.0 and later. This is a library, not a Pi extension. Add it to the extension’s runtime dependencies; do not run `pi install` on it.

Import `withCodePreviewShell`, `registerCodePreviewReplay` and `loadCodePreviewSettings` from `pi-tool-presentation`. Use `pi-tool-presentation/testing` to exercise registered renderers without executing tools. The Code Previews extension is optional and supplies the settings panel, builtin and native integrations, syntax highlighting and diffs.

See the [integration guide](../pi-code-previews/docs/extension-authors.md) and [tool presentation standard](../../docs/architecture/tool-presentation.md).
