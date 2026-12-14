# Performance results and reproduction

Offline source-owner benchmark harness (`scripts/performance/run.mjs`) and frozen comparison records ([`performance-results.json`](performance-results.json), [`turn-end-performance-results.json`](turn-end-performance-results.json), and `scripts/performance/provenance.json`) covering active fork performance deltas ([FORK.md](../FORK.md#performance-deltas)). `scripts/performance.test.mjs` runs `--smoke` across the retained fixture groups so upstream API shifts cannot silently break the harness.

## Key measured deltas

### Workspace builds

`npm run build` starts schema and telemetry first so AI and Chord can start sooner. The scheduler runs the package commands in the configured shell instead of starting npm for each one. AI, Chord, Durable and the coding agent use TypeScript's incremental checker. TypeScript alone considers a build current even if an output was deleted, so `scripts/compile.mjs` checks the build info against the JavaScript, declarations and their maps before reuse. Removing `.artifacts/tsc` forces a full compile. The catalog checks, asset copies and CLI bundling still run every time.

Elapsed seconds, median (range), Apple M5 Max, Node 26.15.0, npm 12.2.3. Compare `59115de3f` with the same source and dependencies using the new build scripts. Alternate before and after five times per command. For each side remove the eleven runtime `dist` directories and `.artifacts/tsc`, time the whole command through exit, then time it again without edits. Use `npm ci --ignore-scripts` and the pinned snapshot (`npm --prefix packages/ai run hydrate-model-data -- --from-snapshot` for offline builds) before timing. Compare the relative paths, modes and SHA-256 hashes of every `dist` file after each run.

| Command | Build | Before | After |
| --- | --- | ---: | ---: |
| `npm run build` | Clean | 3.36 (3.20–3.96) | 2.49 (2.44–3.01) |
| `npm run build` | Repeat | 3.29 (3.19–3.46) | 1.50 (1.47–1.65) |
| `npm run build:offline` | Clean | 3.07 (2.94–5.27) | 2.41 (2.31–3.35) |
| `npm run build:offline` | Repeat | 2.96 (2.94–4.62) | 1.55 (1.36–2.11) |

The first five clean offline pairs overlapped other work and were inconclusive (3.10 vs 3.05 s). The clean offline row includes ten more alternating pairs (3.07 vs 2.40 s); the new build won 13 of 15 overall. All 60 builds produced the same 5,095 files, bytes and modes. The timings exclude installation and packaging.

### First interactive frame (2026-12-13)

Compared `226813226` with the same Node release build after moving Google Interactions thread lookup off the SDK import path and bundling the generated catalogs as JSON strings. Static worker imports went from 51 files (7.15 MB) to 43 (6.12 MB). All 1,869 built-in model records across 44 providers compared equal. A separate Fold8 CPU profile attributed 97 ms to Google SDK initialization before the change and none afterward; catalog evaluation fell from 181 to 103 ms. A first Google request still loads its SDK.

First complete editor frame, ms, medians (range) across alternating pairs. Cold means an empty Node compile cache, not a cold OS.

| Host | Cache | Pairs | Before | After |
| --- | --- | ---: | ---: | ---: |
| Fold8, native Termux, Node 26.14 | Cold | 10 | 2,390 (1,862–2,804) | 2,072 (1,543–2,472) |
| Fold8 | Warm | 30 | 2,099 (936–2,226) | 1,933 (842–2,113) |
| M5 Max, Node 26.15 | Cold | 34 | 1,833 (755–4,185) | 1,788 (621–4,002) |
| M5 Max | Warm | 14 | 1,826 (1,440–2,592) | 1,887 (1,361–2,618) |

The Fold8 SSH process had four allowed CPUs and a 176/1024 utilization clamp. The new build won 9/10 cold and 23/30 warm pairs. Warm first-key latency was 36 vs 35 ms and subsequent keys 2.7 ms on both. The Mac ran concurrent builds: no clear wall-time result, though process-tree CPU through exit fell in 32/34 cold pairs (median 496 to 473 ms). In five separate pairs on each host, both builds preserved text sent 100 ms after launch. This is an isolated core workload without a configured model, not a configured desktop or foreground Android session.

Before and after use the same pinned model snapshot and package lock. From each checkout: `npm ci --ignore-scripts`, `npm --prefix packages/ai run hydrate-model-data -- --from-snapshot`, then `npm run build:offline -- coding-agent`. Use the resulting `packages/coding-agent/dist/bundle/cli.js` with the matching package.json and built-in themes. Run `npm run check:entry-graphs` to verify that the interactive entry stays off the Google client.

For timing, alternate the two bundles on fresh 114×32 PTYs, using the host's Node binary and a temporary home, working directory and agent directory. Set `TERM=xterm-256color`, `COLORTERM=truecolor`, `PI_OFFLINE=1`, `PI_SKIP_VERSION_CHECK=1` and no keys. Set `tuiMode` to `fullscreen`, `theme` to `dark`, `quietStartup` to true and `shellPath` to the local Bash path. Use a separate `NODE_COMPILE_CACHE` per variant and prime once; for cold trials use an empty cache each time. Start the clock before spawning `node <cli.js> --offline --no-session -ne`. Stop on the first completed synchronized frame containing the editor on row 29 and the no-model footer, not on the screen switch. Then send `qzvju` one key at a time, waiting for the growing draft on the same editor row with its cursor before sending the next key. Clear the draft and quit without submitting. This measures PTY delivery, not terminal graphics, provider latency, or extension activation.

### Long interactive sessions

Chat formats prompt markers, empty image rows and gutters inside the `Box` row cache. A change in the editor no longer scans each transcript line for image sequences. Fullscreen scrollback covers the active branch. When the reader returns to live output, rows older than the previous compaction can go back into deferred history without rebuilding retained components. Regular mode leaves printed scrollback in place.

The original row-cache and windowing measurements below compare `fb8cd456f` with `d45af4cb4` on Apple Silicon, Node 26.15.0, before the full branch became scrollable again. Five alternating process pairs used a private journal copy with 5,905 branch entries and nine compactions. Workload: offline fullscreen CLI on a 106×26 PTY, no extensions, thinking hidden, compact view off. Scroll to the start and back to mount the available transcript (a fresh resume alone mounts only a small tail). After ten warm frames, measure 16 synchronous renders and type 25 single characters, waiting for each editor change and terminal write. Discard the first five keys. Report the median and range of process medians; host load varied during concurrent builds.

| Measurement | Before | After |
| --- | ---: | ---: |
| Mounted transcript rows | 47,814 | 7,112 |
| Key sent to completed editor frame, ms | 70.5 (36.9–110.3) | 2.1 (1.7–4.7) |
| CPU per warm frame, ms (process averages) | 40.2 (39.2–47.7) | 4.4 (3.6–5.1) |
| JS heap after explicit GC, MiB | 188.5 | 105.4 |

The PTY measurement ends at the renderer, before a terminal emulator paints pixels. Both versions emitted a median of 166 bytes per key. These measurements do not estimate model latency or cold startup.

### Turn-end context reads (2026-10-14)

Lazy empty-draft boundary previews and incremental active-branch/context retention in `SessionManager` (100,000 archived entries, faux provider, 3 alternating-order process pairs × 15 samples; full process medians in [`turn-end-performance-results.json`](turn-end-performance-results.json)):

| Operation | Baseline median, ms | Candidate median, ms |
| --- | ---: | ---: |
| Whole faux prompt, context-reading boundary hooks | 129.1 | 1.51 |
| Whole faux prompt, no-op boundary hooks | 44.3 | 1.33 |
| First context-usage read after append / warm projection | 12.35 / 11.08 | 0.67 / 0.00154 |

### Bash output spill (2026-11-10)

`local-shell.ts` pauses child pipe reads while `1 MiB` of spill-file bytes is pending write completion (`BashOperations.onData` promise), bounding the spill queue to `1,024 KiB` (vs `1.4–8.5 MiB` unbounded) while keeping 64 MiB throughput within `+1.3%` (tool) / `+2.7%` (executor) of unbounded and `-3.6%` / `-8.2%` faster than per-64 KiB-chunk waiting (`2.8 s` vs `22.4 s` under the 20 ms delayed-sink control).

## How to measure

Prepare separate isolated worktrees (`BEFORE` and `AFTER`) with unlinked `node_modules` and identical offline hydrated model catalogs (`CATALOG`):

```sh
npm ci --ignore-scripts
node packages/ai/scripts/hydrate-model-catalog.ts "$CATALOG"

# List exact cases/inputs without importing product code:
node scripts/performance/run.mjs --list

# Fast smoke check (also run by scripts/performance.test.mjs; never use --smoke to claim speedups):
node scripts/performance/run.mjs --repo "$AFTER" \
  --groups tools,images,ai,tui,bridges,sessions,durable,env-client,evals,background \
  --smoke --out "$RESULTS/smoke"

# Paired alternating-order comparison across fresh isolated processes:
node scripts/performance/run.mjs --before "$BEFORE" --after "$AFTER" \
  --groups tools,images,ai,tui,bridges,sessions,durable,env-client,evals,background \
  --repeat 3 --out "$RESULTS/paired"

# Opt-in heavy groups (require prebuilt release env daemon or fixed --artifact-repo payload):
node scripts/performance/run.mjs --before "$BEFORE" --after "$AFTER" \
  --groups bash-tool-normal,bash-executor-normal,startup,startup-bundled --repeat 4 --out "$RESULTS/heavy"
node scripts/performance/run.mjs --before "$BEFORE" --after "$AFTER" \
  --artifact-repo "$AFTER" --groups pack,nix-pack,biome --repeat 3 --out "$RESULTS/packaging"
```

- **Isolation & witnesses:** each child runs with an isolated `HOME`/`TMPDIR`, stripped credentials, and denied network I/O, emitting `verification` input/output SHA-256 witnesses (`scripts/performance/proof.mjs`). The runner rejects any witness mismatch, source mutation, or existing `--out` directory; after an interruption, inspect `manifest.json` and rerun only failed/unverified cases into a new directory.
- **Interpretation:** compare inner operation medians/ranges from `manifest.json`, never outer process `elapsedMs` (which includes startup/hashing) or microbenchmark numbers as live provider latency claims.
