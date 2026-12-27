# Fitch Pi changelog

## [Unreleased]

### Changed

- Reduced daemon frame/scanner allocations, bounded client read-ahead and sorted directory listings with precomputed keys.

### Fixed

- Staged writes coalesce adjacent chunks and atomically replace regular files regardless of memory pressure. Other hard links keep the previous file. Replacements preserve ordinary Unix permissions without copying special mode bits.
- Late command timeouts and aborts keep the leader's process ID reserved until group cleanup finishes. Concurrent output readers no longer shorten each other's drain window.

- Limited staged remote writes to 4 MiB of buffered content per write and 16 MiB per daemon. Larger transfers use private temporary files without changing the destination until commit.
- Fixed concurrent `acceptHostKey`/`forgetHostKey` calls through equivalent known-hosts path spellings losing updates, which could restore a removed host key ([#10517](https://github.com/earendil-works/pi/issues/10517)).
- Fixed cancelled or timed-out daemon shell commands on macOS sometimes running later steps after the current step was killed. A waiting shell no longer goes on to its next step, and a step that the shell was starting when the kill landed, which that kill can miss, is now killed as soon as the daemon sees the shell exit.
