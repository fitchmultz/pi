# Fitch Pi changelog

## [Unreleased]

### Breaking Changes

- `RemoteExecutionEnv` and `DaemonCommandsExecutionEnv` require `os` and `arch` for the target machine. Pass `...RemoteExecutionEnv.target(await connection.info())`.

### Added

- Kept jobs run noninteractive commands across disconnects. Start once per scope and ID, replay raw output by byte offset, wait, cancel the process tree, or remove a finished job without deleting its log.
- Added `fetchWithEndpointHeaders` to keep configured headers on endpoint requests and strip them on redirects to other origins.

### Changed

- Updated `serde_json` in the Rust daemon to `1.0.157` (resolving its security advisory) and aligned the daemon and CI with the Rust Engineering Standard `v2.4` (Rust `1.101.0`, `rustfmt.toml`, `clippy.toml`, `deny.toml` `v2.4` advisory/license/source policy, `--message-format=short`, strict Rust and Clippy lints, and release-mode test coverage).
- Reduced daemon frame/scanner allocations, bounded client read-ahead and sorted directory listings with precomputed keys.
- Completed non-PTY kept job holders now exit once their terminal state is committed and active attachments finish, instead of lingering for 24 hours. The daemon replays saved job records and verified logs directly without starting another holder and keeps finished records visible for 24 hours after completion.
- Await `RemoteProcess.write()`, `RemoteProcess.closeStdin()`, and `RemoteTerminal.write()` to pace input to a slow reader and catch failures. With `inputAck`, the daemon confirms each chunk after writing it to the pipe or terminal. Older peers confirm queueing instead. Unawaited writes still buffer in order.
- `RemoteTerminal.reply()` batches automatic terminal replies in input order. Closing or detaching releases pending replies.
- `connectionFetch()` now rejects outstanding requests if its helper's stdin fails before the helper exits.

### Fixed

- macOS daemon watches no longer ask `fseventsd` to monitor every ancestor. They still report late creation, ancestor moves, and atomic saves in native mode.
- The remote path API works with Node typings that no longer export `PlatformPath`.
- On Linux, kept jobs recover as soon as the holder has exited, even if its parent has not reaped it yet.
- Validated daemon PIDs, capped symlink traversal loops, made stamp checks fail closed, enforced checked frame sizing, and split and cleaned up `job_holder` handling.
- Stopped and joined the daemon login-shell stdout reader thread before mutating the process environment, rejected truncated 1-to-3-byte frame length prefixes instead of treating them as clean EOF, propagated WebSocket write-timeout restore failures, emitted UTF-16 code-unit offsets for non-BMP directory-prefix search marks, and ran post-exit process-group cleanup when abandoning a spawned child after thread-spawn failure.
- Staged writes coalesce adjacent chunks and atomically replace regular files regardless of memory pressure. Other hard links keep the previous file. Replacements preserve ordinary Unix permissions without copying special mode bits.
- Late command timeouts and aborts keep the leader's process ID reserved until group cleanup finishes. Concurrent output readers no longer shorten each other's drain window.

- Limited staged remote writes to 4 MiB of buffered content per write and 16 MiB per daemon. Larger transfers use private temporary files without changing the destination until commit.
- Fixed concurrent `acceptHostKey`/`forgetHostKey` calls through equivalent known-hosts path spellings losing updates, which could restore a removed host key ([#10517](https://github.com/earendil-works/pi/issues/10517)).
- Fixed cancelled or timed-out daemon shell commands on macOS sometimes running later steps after the current step was killed. A waiting shell no longer goes on to its next step, and a step that the shell was starting when the kill landed, which that kill can miss, is now killed as soon as the daemon sees the shell exit.
- Kept jobs remain cancellable while draining inherited output, recover missing sockets and metadata, and stop waiting for stuck attachments on expiry.
- Remote file operations honor cancellation while waiting for replies. A throwing event consumer no longer interrupts other requests, and HTTP redirect errors reject even without a `Location` header.
- Fixed the daemon's macOS command watcher treating a shell stopped during cancellation as exited. It now waits for the real exit, so aborts and cleanup kill the step being forked before reporting completion instead of leaving it running.
- Concurrent commands on macOS no longer inherit each other's pipes and delay output completion. On Unix, kept jobs now release their locks immediately so another process can recover them even during a concurrent command launch.
- On Unix, waiting on named pipes or other streams no longer ties up the file worker pool. Cancelling an open, read, or write interrupts the wait with `aborted` without undoing bytes already sent.
- On Unix, daemon operations on named pipes and other stream files reuse idle file workers instead of spawning a new thread per chunk or operation, reserving capacity for regular file operations.
- Queued `openHttp()` and `connectionFetch()` requests let response credit, cancellations, and keepalives proceed while the helper pipe drains, and abort immediately without sending if cancelled first.
- `RemoteTerminal` discards unsent automatic `reply()` bytes once terminal input ends or the attachment closes instead of leaving obsolete replies queued.
