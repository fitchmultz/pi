# Fitch Pi changelog

## [Unreleased]

### Added

- `hasVisibleText(text)` checks for non-whitespace text that occupies terminal cells, ignoring terminal sequences and zero-width characters.
- `TuiAltScreen.getTranscriptSelection(view, range)` reads displayed text and its original source from mounted transcript rows without changing the selection or clipboard.
- `ScrollView.holdPosition()` keeps the current top row when expanding content, without disabling follow-end if the content still fits.
- `Editor.atomicMarkers` lets hosts mark text such as `[image #1]` for editing as a single unit. Undo restores removed markers, and `onSubmit` receives the configured markers alongside the text.
- Added `TuiAltScreen.getCompletedSelectionText(view)` for source text captured on release and `Editor.insertTextAt()` for undoable draft edits that preserve pastes and optionally place the cursor.
- Added `TerminalCapabilities.inlineUrls` to show Markdown destinations alongside linked labels and leave fullscreen link activation to the terminal.
- Added viewport-gated lazy image encoding for `TuiAltScreen`. Offscreen `Image` components inside `ScrollView` defer async PNG/Sixel encoding and `.kimg` disk persistence until a post-layout activation walk reaches them. Visible images encode first, preload-buffer images second, and images beyond both ranges do nothing until scrolled into view. New `CHILD_LAYOUT` symbol protocol on `Container`, `Box`, and `MouseRegion` enables efficient subtree skipping during the walk.
- Added private asynchronous `.kimg` (`PMKI`) caching of Kitty Unicode placeholder PNGs and virtual grid dimensions under `$XDG_CACHE_HOME/pi/kitty-images/` (bounded to 24 hours, 128 files, and 128 MiB) for late-attaching clients such as PocketMux, plus PocketMux Kitty placeholder detection (`POCKETMUX=1` / `TERM_PROGRAM=PocketMux`).
- Added asynchronous Kitty PNG and Sixel encoder hooks. `Image` reserves its display height while a shared encoding job runs and reuses completed results across renders.
- Added `stripSelectionMetadata()` for components that render a `Text` or `Markdown` inside a fullscreen frame without retaining the instance. It preserves terminal styling.
- Added Kitty Unicode placeholder images in tmux on Kitty, Ghostty, and iTerm2 3.6.7+ when `allow-passthrough` is enabled. Use `all` to forward uploads from background windows. Direct iTerm2 3.5.6+ now uses native Kitty graphics in fullscreen mode.
- Added OSC 8 `file://` links for absolute and `~/` paths in Markdown text and inline code, plus OSC 8 links for URLs in inline code, so wrapped paths stay clickable
- Added display-only `MarkdownOptions.decorators` for styling parsed Markdown spans without changing link targets or the source copied from fullscreen.

### Changed

- The fullscreen jump-to-latest button can sit above the editor without covering transcript text or taking up another row.
- Split Linux X11 clipboard prebuilds into four ABI-specific builds (`linux-x64-gnu`, `linux-x64-musl`, `linux-arm64-gnu`, and `linux-arm64-musl`) targeting glibc 2.28 and musl 1.2.5 with 64 KiB arm64 load-segment alignment, detected at runtime via `getLinuxLibc()`, and compiled Darwin and Linux native clipboard addons under ISO C23 (`v1.4` standard, `compat_c23.h`) with `-Wmissing-prototypes -Wundef`, strict warnings as errors, hardened linker flags, `GNU_STACK`/`GNU_RELRO` ELF verification, static analysis, and sanitizer test profiles (explicit `float-divide-by-zero` UBSan and Linux `function` UBSan).
- Default `Loader` spinners align their updates across sessions so they can share a display refresh. Each still advances independently every 80 ms on average. Custom indicators are unchanged.
- Streaming Markdown can reuse highlighted rows while a code fence is open and restore full highlighting when the fence closes or streaming ends.
- Use compact SHA-256 content-hash cache keys for display image encoding, eliminating multi-MB string allocations on every render. Raise the in-memory display cache to 128 entries / 64 MiB and the offscreen Kitty image cache to 64 images / 64 MiB transmission / 128 MiB decoded.
- Fullscreen Kitty placeholder upload retries under tmux `allow-passthrough all` now track attached native tmux clients via `tmux list-clients` (on focus-in and a 2-second poll while placeholder images exist) and retry only when a new native client attaches, avoiding duplicate uploads on Cmd+Tab or web client switches.
- Automatically open slash-command argument completions when accepting a slash command name via Tab or click, or when typing a space in slash-command context, if the command provides `getArgumentCompletions()`.
- Added scroll-up and scroll-to-start hydration hooks on `ScrollView` and `TuiAltScreen` (`prependScrollViewContent`, `onHydrateOlderContent`, `onEnsureFullContent`), preserving scroll anchoring, text-selection row indices, prompt navigation, and search across lazily prepended scrollback chunks.
- Decode only header prefixes when reading PNG, GIF, WebP, and common JPEG dimensions, and add a character-size bound to the shared display image cache (now 64 MiB / 128 entries) so multi-megabyte screenshots do not allocate full temporary buffers on dimension checks or stay pinned globally.
- Fullscreen selection copies source fragments from Markdown and Text without display padding or artificial wraps. Complete Markdown spans retain their syntax; partial spans copy only the selected content. Lines rendered for a `TuiAltScreen` frame carry private zero-width OSC annotations, which it removes before terminal output.
- Reuse unchanged editor layouts and stream long-token wrapping and grapheme scans without rebuilding intermediate arrays.
- Reuse unchanged same-index content rows in unstyled Boxes after child changes, preserving native invalidation, mouse geometry and styled-background sampling.
- Reuse the scrollbar slices and Kitty Unicode image IDs of unchanged fullscreen rows so spinner updates do less work.
- Fullscreen scrolling moves matching text rows instead of writing them again, keeping the transcript and editor updates in a single frame. Custom terminal transports retain ordinary row updates unless they advertise `supportsInsertDeleteLines`.
- Pass display pixel bounds to registered Kitty PNG transcoders. PNGs already within those bounds pass through unchanged.
- Fullscreen frames write nothing to the terminal when the rows, images, and cursor are unchanged.
- Typing after a large paste uses less memory, and the editor wraps lines with common bullets, arrows, and box borders faster.

### Fixed

- The jump-to-latest button centers in the fullscreen separator and keeps a gap after any existing control.
- Transcript selection restores source across soft wraps when the scrollbar covers the last column.
- Long drafts keep both borders and the hidden-line counts visible in short fullscreen layouts. Page Up and Page Down move by the visible editor height.
- The native clipboard checks cover standalone headers, dynamic stack allocations, and forced C23 fallbacks. Corrected FreeBSD feature thresholds for memory wiping and aligned release.
- Wiped X11 authorization cookies on teardown and fixed a leak in `open_clipboard` on Linux native clipboard access.
- Fullscreen exit restores the full transcript without repainting the alternate screen, and waits for any replacement image encodes started by a resize before printing to scrollback.
- Fullscreen startup reuses the tmux client snapshot, and main-screen resizes refresh it without blocking input. Flushing image encoders waits for work started before a reset.

- Fullscreen Markdown selection now matches lines across CR, CRLF and LF endings, avoiding freezes on long runs of blank lines and keeping omitted paragraphs out of copied text (PIF-451).
- Repeated clicks on a fullscreen control that handles clicks but not presses no longer select and copy its label.
- Fixed fullscreen scroll anchoring and `TuiMainScreen.restorePrintedTranscript()` across terminal width changes by propagating per-child line boundaries through unpadded `Box` wrappers (`RENDERED_CHILD_LINES`), and prevented unread `fd` `stderr` output from stalling `@` file autocomplete.
- Stopped idle tmux client polling when only cached offscreen uploads remain. Returning to an image rechecks the attached clients.
- Fixed tmux image capability detection latching SIXEL from unrelated or previously attached clients (causing `SIXEL IMAGE (WxH)+++...` fallback grids in Ghostty): probe the pane's own session clients via `tmux list-clients`, recognize Kitty-placeholder-capable outer clients even when outer terminal environment variables are absent, require all attached display clients to advertise `sixel` before selecting SIXEL, re-probe capabilities dynamically on focus-in, resize, and client changes, and invalidate cached image render state on protocol changes.
- Fixed fullscreen SIXEL images disappearing when tmux clears the scrollbar. Scrolling skips unnecessary image crops, and the jump-to-end button prefers empty space.
- Fixed stale image sizes after resizing the terminal or reattaching tmux from a different display.
- Fixed `ansiCodeLength()` swallowing visible text after non-`m`/`G`/`K`/`H`/`J` CSI sequences (such as `\x1b[2A` or `\x1b[?25l`) by parsing ECMA-48 CSI parameter (`0x30..0x3F`), intermediate (`0x20..0x2F`), and final (`0x40..0x7E`) bytes, and extracted `TAB_WIDTH = 3` across width and truncation helpers.
- Fixed `Image` `.kimg` caching failing to re-persist evicted `.kimg` files on scrollback (and avoiding per-frame retry loops after a failed `.kimg` write), and cleared stale `pendingEncode` state on terminal resize.
- Fixed multi-second terminal freezes when displaying Kitty Unicode placeholder images inside tmux (notably on iTerm2, where each separate `\x1bPtmux;...\x1b\\` envelope triggered a tmux mouse-mode reset and synchronous main-thread join). `encodeKittyChunks()` and fullscreen/main-screen placeholder deletions now batch consecutive 4096-byte Kitty APC chunks and deletions into bounded tmux passthrough envelopes (<=768 KiB, safely under tmux's 1 MiB DCS limit).
- Fixed `getWebpDimensions()` decoding the full base64 payload for `VP8X` WebP images that do not set the EXIF metadata flag (`0x08`).
- Fixed multi-chunk Kitty graphics uploads leaking `Gi=0;OK` into tmux panes on iTerm2 by repeating `q=2` on every continuation chunk (`m=1` and `m=0`).
- Fullscreen scrolling defers Sixel output until scrolling stops. Updating text outside a Kitty or Sixel image no longer clears and redraws its pixels.
- Fixed fullscreen source-aware Markdown selection falling back to raw terminal cells when a `Markdown` `transform` (such as display-only styling, icons, or status pills) modifies the rendered text.
- Fixed `Text` and `Markdown` returning private selection annotations from `render()` to callers outside a fullscreen frame, such as tests, HTML export and `TuiMainScreen`. They now add annotations only while `TuiAltScreen` renders a frame, so other callers get plain lines without calling `stripSelectionMetadata()`.
- Fixed inline math stripping dollar signs, braces and shell operators from quoted shell arguments.
- Fixed Markdown rendering of very long single-line text, which crashed with a native regular-expression stack overflow while checking for Setext headings.
- Fixed a rejected `getSuggestions()` call stopping all later autocomplete requests and escaping as an unhandled rejection, which ends Node processes by default. `Editor` now handles a failed lookup like one with no suggestions, including a rejection with the abort reason after a newer request supersedes it.
- Fixed `start()` after `stop()` drawing nothing, and ignoring later `requestRender()` calls until a forced render, when a render was pending at `stop()` or requested while stopped, for example by the key handler that stopped the TUI.
- Fixed `TuiMainScreen` drawing changed lines at the wrong rows and leaving stale lines when restarted with `stop()` and `start()` without a forced render. The first frame after the restart now clears and redraws the screen, as `requestRender(true)` does.
- Fixed a fullscreen scrollbar drag staying active when it was released over an overlay opened during the drag, such as transcript search. Pointer motion without a pressed button kept scrolling the transcript. The drag now keeps every button and motion event until its release.
- Fixed a fullscreen text-selection drag staying active when a component handled its release, such as an overlay opened during the drag. Its auto-scroll kept scrolling the transcript with no button held. The primary button's release now ends the drag whichever component handles it.
- Fixed `wrapTextWithAnsi()` adding a blank row after a line that fills the width when a space follows it and then a word longer than the width, or nothing else on that line. This affected text with an active style or hyperlink and, in a fullscreen frame, all `Text` and `Markdown` text.
- Fixed fullscreen rendering and `Loader` animation slowing or stopping when the terminal loses focus.
- Fixed Markdown OSC 8 linkification swallowing trailing CJK punctuation, inline codespans calling `theme.code()` multiple times (duplicating theme delimiters), fullscreen selection copies miscomputing block offsets after HTML comments containing matching text, and `sliceWithWidth()`'s ASCII fast path dropping or leaking selection source markers across sliced overlay rows.
- Fixed unused wheel input reaching the primary scroll view when a nested `ScrollView` has `overscroll: "contain"`.
- Wheel input anywhere over the editor now scrolls open autocomplete or, when the draft overflows, scrolls the editor without moving the caret.
- Wheel input anywhere over the settings list now scrolls settings without scrolling the background transcript.
- Fixed empty clipboard data handling on macOS and restored subsequent clipboard reads after an X11 connection stalls on Linux.
- Fullscreen mouse input no longer treats movement within the pressed cell as a drag. Clicks, links, and double-click word selection work even when a terminal reports that movement.
