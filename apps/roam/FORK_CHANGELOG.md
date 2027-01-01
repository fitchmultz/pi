# Fitch Pi changelog

## [Unreleased]

### Added

- Support quote-reply for highlighted transcript text via floating **Reply** button or `Option+R` / `Alt+R`, attaching selected passages under a dismissible **Replying to:** bar above the composer while preserving mention copy text, indented code blocks, and existing whole-answer quotes.
- Support resumable chunked composer uploads up to 2 GiB (with single-PUT kept for files up to 16 MiB) and activity-based idle deadlines for large streaming media mentions.

### Changed

- Default server and agent-to-agent messages to steering. Pending steers arrive together in order, and explicit follow-ups run one at a time.
- `MachineProcess.write()` and `MachineProcess.closeStdin()` now accept `void | Promise<void>`, with local Node processes resolving when stdin writes or `stdin.end()` complete. Terminal WebSockets now negotiate opt-in `inputAck` flow control for interactive viewers, sending one bounded input chunk at a time (coalescing queued keystroke bursts between acknowledgements) and awaiting terminal input writes while remaining compatible with older viewers.

### Fixed

- Identify request and elevation notices to the model as Pi notices without changing their transcript display.
- Keep streaming text readable when changing themes, and show thinking levels on Home only for models that support them.
- Keep the active session name after closing a split and label the sidebar visibility menu accurately.
- Fold repeat errors from the same Roam answer into one disclosure, show when Pi will retry, and distinguish a confirmed Stop from an interrupted partial answer.
- Keep the composer aligned with transcript rows on screens with classic or overlay scrollbars.
- Keep Account and Reconnect reachable in a narrow desktop title bar at 200% text size.
- Release old Providers and Radius code after live plugin updates while preserving Google conversation routing.
- Keep the reader's place when earlier transcript messages load above a visible prompt.
- Keep documentation outline pages and text parts whole in Code Mode's default output budget.
- Keep a turn's lone answer aligned with the waiting line it replaces.
- Align archived session names with active sessions in the Coding sidebar.
- Use the live session title for the desktop session's screen-reader landmark, and name the sidebar's thing visibility choices accurately.
- Keep names visible beside the localized participant count in Share on narrow phones.
- Keep the selected model and composer controls stable when the page renders again without changes.
- Roam publishes the WebSocket and lockfile types its API uses. Node server, worker, and testing imports no longer require browser types, and optional JSON fields stay exact in watched model rows.
- Transition the live activity row from finished tool calls to **Thinking…** with a ticking elapsed clock after a brief dwell, auto-expand actively streaming thinking in Steps, place queued pending messages above active working rows to match TUI ordering, and fold internal completion notices and agent/Intercom messages behind a collapsed-by-default **Activity** strip with targeted deep-link reveal.

- Add bottom breathing room between the transcript and composer when the dock bar is empty, separate idle timestamps from `BG: N` counts in the coding rail, and replace native `title` tooltips on chrome and pane controls with fast styled Elanor tooltips that stay suppressed while menus or popovers are open.
- Keep swarm tile headings on one line, show the session title once in tablet drawer layouts, group phone session actions beside the account, and align Profile rows across the Settings pane.
- Give rail rows, pane controls, settings rows, and other primary controls at least 44 CSS pixels of touch area on coarse-pointer screens, including unfolded foldables, without changing mouse and trackpad layouts.
- Send review drafts, document comments, board selections, and widget actions into a busy session at its next step. Explicit Queue still waits for the run to finish.
- The composer's context meter uses Durable's estimate of the committed context, including edits and provider summaries, without loading older transcript pages. The meter refreshes when the active model's catalog entry changes, even if its ID stays the same.
- Running sessions update model availability when provider request code is removed or restored. If a reload briefly interrupts a conversation's selected provider, sending or continuing can wait for it within the existing readiness limit without delaying other conversations.
- On Apple Silicon with Node.js, the login-shell environment watcher monitors only traced startup files and direct snippet directory entries with Chord vnode watches instead of broadly watching parent folders such as the home directory.
- Share server-global, machine-global, and working-folder prompt instruction reads and watches on the server across workers at equivalent locations, while admitting each worker individually against its live session and current location.
- Prompt instruction refresh now skips redundant candidate path checks when a watch batch already includes the folder's active instruction file and folds hints arriving during candidate probes into the pending read, while keeping standalone lower-priority checks for alias and link safety.
- Terminal input no longer replays unconfirmed writes after disconnects or restarts: viewer keystrokes wait for reattachment and drop unsent input on close or access loss, and agent `open` and `send` calls avoid retyping commands once started.
- Show **Sending…** for steering messages in flight, restore Edit and Cancel if they return to the queue, and accurately report when a withdrawal races delivery.
- In chat mode, **Steer Pi** sends to Pi. **Send to people** sends to the room.
