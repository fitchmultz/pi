# Fitch Pi changelog

## [Unreleased]

### Breaking Changes

- Require patched Node.js 22.23.5+, 24.22.3+, or 26.13.1+ on those release lines. The terminal launcher requires Node 26.13.1 or later for the November 2026 security fixes.

### Added

- `@earendil-works/chord/files/darwin-paths` exports `DarwinPathWatcher` and `DARWIN_PATH_WATCH_AVAILABLE` without loading the rest of `@earendil-works/chord/files`.

### Changed

- SQLite document readers can now stream a page of revisions through one cursor, so Roam no longer opens a transaction per saved codemode key.
- On Apple Silicon with Node.js, `DarwinPathWatcher` now also tracks direct directory entry changes (add, remove, rename, and replace) without watching deeper subtrees or writes to existing children. Bun runtimes stay on standard `fs.watch`.

### Fixed

- The package ships the WebSocket declarations needed to type-check its public API.
- Facet builds track changes to published API files and their relative imports without rebuilding the facet twice. Plugins still cannot import private API files by path.
- Fixed `tar` USTAR header splitting multi-byte UTF-8 paths by byte offset instead of UTF-16 code units, and fixed `readSignedCookie()` continuing past malformed, mismatched-signature, or expired duplicate cookies to find a valid sibling cookie of the same name.
- Chord v2's `workers.state` no longer shows a stopping worker as `running`: when a stop began while the worker's `ready` was on its way (a `stop` from the app's `principal` hook, say), its state went `starting`, `stopping`, then `running` until it exited, so the rollout step and the app kit's `exportData` could treat it as running. Its `ready` still settles the start; the worker stays `stopping` until its exit.
- Chord v2's keyed members no longer leave a key unreadable when a commit writes it while a consumer's `at(key)` pin is still loading: a transaction that created the key, or retired it and drafted it anew, while the consumer was activating let the consumer go live with the key reading `not_ready` ("read before it was loaded"), and every watch of the key, the provider's own `watch(key)` included, rejected the same way until all of the key's pins ended. The pin now reads the committed document.
- Chord v2's persisted jobs no longer drop a blocked run from their count twice: a run blocked at its load (another job version) whose activation then failed (a native's open throwing, say) was blocked again by a reload that dropped its job, so `host.activity.jobs` fell below zero and, once a reload declared the job again, its `concurrency` limit let one run too many start. Such a run now stays blocked as it was.
- Chord v2's jobs map a run's result from the version of the code that returned it. A run that newer code ran after a reload (a persisted run resumed with `rerun`, or a start that committed after its attempt's seal) had its result mapped through `accepts` as if the run's own version had returned it: `finish` got it mapped a second time, and older code after a rollback finished the run with a result it could not read. The recorded outcome now keeps the version and fingerprint of the code that returned the result, and a persisted run's record stores them with the result when they are not the run's own. `finish` maps the result from that version; code older than it, or at that version with another fingerprint, blocks the run (`blocked { version }`) until a reload brings code that takes it. Persisted run records are now record version 2 (`chord.job-run.2`). Version 1 records still load, and their results read as the run's own version's, including a result that newer code returned before this fix: nothing stored tells it apart. Earlier Chord builds read version 2 records as version 1 ones: they ignore a result's version and drop it when they write the record again.
- On Apple Silicon, config and plugin watchers keep FSEvents on the requested directories instead of subscribing to every ancestor up to `/`. kqueue follows missing, moved, and replaced paths.
- On Apple Silicon, overlapping `DarwinPathWatcher` instances share native registrations and release them after the last watcher stops. Existing UNIX socket paths are watched for removal and replacement through their parent directories.
