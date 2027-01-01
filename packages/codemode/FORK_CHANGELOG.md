# Fitch Pi changelog

## [Unreleased]

### Added

- [`execute()` results](README.md#results) set `error.phase` to `"parse"` when the sandbox confirms the script failed to parse before execution.
- `show()` forwards documents by handle without copying file contents into the sandbox.
- `show()` can forward video from tool results by handle without copying the clip into the sandbox.
- `show()` forwards inline audio and audio handles from tools and MCP results as attachments instead of printing their data.
- Added the `show(...calls)` script global: it prints the result of each tool call under a label of the call, prints a failed call's error in its place, and resolves to the `Promise.allSettled()` results. `show` is now a reserved global name.
- Added a `background` source option and an optional `CodemodeSourceCapabilities` argument to `parseCodemodeSource()`. A caller that can report a result after the tool call returns passes `{ background: true }`; every other caller keeps rejecting the field with the existing error text.
- Added `setDisplay()` for tool executors and `display` for successful deterministic outcomes. `show()` can print a call-specific preview while the script still receives the full result.
- Added `nonCallable` tool diagnostics to sandbox options and deterministic runs. Known model-only and inactive tools get specific errors without appearing in `tools` or `ALL_TOOLS`.
- Exported `firstSentence()` and `HIT_DESCRIPTION_CHARS` from `@earendil-works/pi-codemode/discovery` so hosts can reuse the search preview rules.
- Hosts can return updated tools through `getToolUpdates()` after a call so a running script sees the new `tools` and `ALL_TOOLS` before it resumes (PIF-456).

### Changed

- Reuse Node worker threads after clean disposal. Each script still runs in a fresh QuickJS VM.

### Fixed

- Exact tool names take precedence over aliases in discovery and calls. When both exist, `tools["report-lookup"]` and `tools.report_lookup` call distinct tools.
- First-line runtime errors now report the UTF-8 byte column in the submitted script, excluding the wrapper.
- Limit each script's store writes rather than the accumulated store, so saved values do not block later scripts from persisting their results. Load saved values into QuickJS only when read (PIF-493).
- Fixed `show()` printing base64 for a structured result’s `image` field when the host supplies `prepareImageField` to `execute()`. It keeps the image metadata in the text and the complete block in the settled result.
- Fixed `CodemodeSandbox` worker startup failing with `ENOENT: process.cwd failed` on Node after the main thread's launch directory is deleted while `process.cwd()` remains cached; `workerLauncher()` now detects a missing kernel cwd via `realpathSync.native(".")`, resolves relative string `workerUrl` values on Node before changing directories, and re-attaches a recreated path or falls back to the filesystem root (`tmpdir()` / `homedir()` if unavailable).
- `show()` preserves known recording durations when forwarding inline audio from tool results (PIF-470).
