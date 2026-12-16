# Performance results and reproduction

Offline source-owner benchmark harness (`scripts/performance/run.mjs`) and frozen comparison records ([`performance-results.json`](performance-results.json), [`turn-end-performance-results.json`](turn-end-performance-results.json), and `scripts/performance/provenance.json`) covering active fork performance deltas ([FORK.md](../FORK.md#performance-deltas)). `scripts/performance.test.mjs` runs `--smoke` across the retained fixture groups so upstream API shifts cannot silently break the harness.

## Key measured deltas

### Codemode runtime, discovery, and host execution (2026-12-16)

Compared `fc213bf0e` against the optimized `packages/codemode` runtime/discovery and `coding-agent` extension on Apple M5 Max (18 cores, Node 26.15.0) across interleaved A/B production-bundle and TypeScript-source runs (500-session telemetry showed 87.9% / 91.7% of consecutive `codemode` calls arrive within 30 s / 45 s).

| Workload (production bundle) | n/side | Before, ms median (p95) | After, ms median (p95) | Speedup |
| --- | ---: | ---: | ---: | ---: |
| Warm `return 1` (70 tools, 30 ms gap) | 50 | 16.28 (19.72) | 1.75 (2.46) | 9.31× |
| Real `read` + parse `package.json` (70 tools) | 30 | 16.90 (20.21) | 2.69 (4.60) | 6.28× |
| Warm `return 1` (300 tools) | 20 | 20.84 (27.32) | 3.34 (4.20) | 6.24× |
| Host catalog setup (300 tools) | 20 | 2.07 (2.91) | 0.278 (0.351) | 7.45× |
| Warm 100-tool `api` search | 20 | 22.48 (24.28) | 4.14 (5.05) | 5.43× |
| 50 nested calls with `onUpdate` | 15 | 20.89 (29.91) | 5.37 (8.84) | 3.89× |
| Parallel `show(read, grep, find)` | 15 | 26.64 (37.87) | 12.39 (16.40) | 2.15× |
| 2 MiB spill truncation (incl. disk) / `describeSpill` | 20 | 3.21 / 0.932 | 1.50 / 0.218 | 2.13× / 4.29× |
| 1,000-entry branch `readCodemodeStore` (repeat) | 100 | 0.026 (0.050) | 0.0032 (0.013) | 8.21× |

- **Discovery, tokens & diagnostics:** direct 100-tool BM25 search fell 24.31 → 1.66 ms cold and 0.023 ms warm (GitHub/GitLab) with 11,193/11,193 exact score parity; duplicate `api("read", "read")` fell 2,636 → 1,317 chars (~659 → 330 estimated tokens); line-1 compile syntax errors now report exact unshifted columns (`codemode.js:1:11` instead of `1:25`) with a surrogate-safe bounded caret excerpt; unchanged `store()` writes append 0 journal entries instead of 1 while preserving observable object-key order.
- **Invariants & trade-offs:** every script still runs in a single-use worker and fresh QuickJS VM (0-byte `PRELUDE_SOURCE` delta, FNV-1a `8a51f7e3` preserved for Durable replay); after 350 ms idle, bundled `performance.timeOrigin + performance.now()` agrees with `Date.now()` within 1 ms and `performance` stays frozen; 10/10 child processes exit cleanly (code 0) without explicit disposal. Cold first call (36.39 → 37.53 ms), 0 ms back-to-back bursts (17.55 → 17.16 ms), and disk-bound 500 KiB full truncation (1.14 → 1.12 ms) are neutral. One idle standby worker adds +4.97 MiB settled RSS, +28.59 ms shifted first-call replenishment CPU, and +0.007 ms idle CPU per 400 ms, and auto-evicts after 45 s idle.

### File and search tools (read, grep, find) (2026-12-16)

Compared `9f8620642` against the optimized `read`, `grep`, and `find` paths on Apple M5 Max (18 cores, 128 GiB, Node 26.15.0, ripgrep 16.0.0, fd 10.5.2; background load 6.7–7.6). Alternating pairs validated outputs with SHA-256 or canonical row-tuple parity (0 errors across 2,190 custom pairs). First-touch `read` runs used 20 distinct APFS clones (exceeding the 16-entry sparse-index LRU) with warm OS page cache; repeat runs measure the in-process indexed path.

| Workload | Pairs | Before, ms (range) | After, ms (range) | Speedup |
| --- | ---: | ---: | ---: | ---: |
| `read` 2.2 KB / 43 KB / 126 KB repeated | 101 | 0.180 / 0.296 / 0.480 | 0.077 / 0.119 / 0.184 | 2.3–2.6× |
| `read` 52.2 MB head 50 (first-touch / repeat) | 20 / 21 | 21.61 (19.58–26.28) / 18.90 (18.00–23.63) | 12.28 (11.78–13.51) / 0.182 (0.142–0.441) | 1.8× / 104× |
| `read` 52.2 MB unbounded (first-touch / repeat) | 20 / 21 | 27.86 (24.12–30.04) / 24.81 (23.82–26.65) | 11.72 (10.24–16.88) / 0.358 (0.331–0.446) | 2.4× / 69× |
| `read` 52.2 MB past EOF (first-touch / repeat) | 20 / 21 | 31.83 (31.44–36.82) / 34.32 (33.56–57.19) | 10.35 (10.04–12.24) / 0.139 (0.114–0.244) | 3.1× / 246× |
| `read` 5 MiB single line (first-touch / repeat) | 20 / 21 | 2.015 (1.897–5.251) / 0.935 (0.877–4.611) | 0.517 (0.481–1.621) / 0.410 (0.381–1.513) | 3.9× / 2.3× |
| `read` 5.4 MB JSONC whole / projected | 20 | 48.09 (38.65–64.96) / 21.15 (18.06–26.39) | 21.48 (18.30–27.43) / 10.69 (10.02–15.17) | 2.2× / 2.0× |
| `read` PNG + `normalizeToolResultImages` | 11 | 182.42 (179.86–186.85) | 158.34 (156.64–161.91) | 1.15× |
| `grep` anchored glob (`packages/**/*.ts` / 32k-file repo subtree) | 13 / 9 | 85.55 (83.05–91.38) / 64.52 (62.26–67.41) | 31.27 (29.25–32.14) / 18.96 (17.66–19.18) | 2.7× / 3.4× |
| `find` anchored glob (8.3k-file / 32k-file repo) | 15 / 9 | 18.04 (16.34–21.17) / 20.75 (18.36–24.29) | 11.40 (10.59–14.31) / 10.66 (9.03–12.95) | 1.6× / 1.95× |
| `find` `*` limit 10k (8.3k-file / 32k-file repo) | 15 / 9 | 27.73 (25.70–36.80) / 26.60 (24.15–27.90) | 19.31 (17.25–27.46) / 19.09 (15.56–21.55) | 1.44× / 1.39× |

- **Official tools harness (`scripts/performance/run.mjs --groups tools`, 3 fresh trials × 7 calls):** `read-head` 15.87 → 1.224 ms (13.0×), `read-page` 12.95 → 1.161 ms (11.2×), `read-limit` 9.987 → 0.332 ms (30.1×), `read-json` 5.984 → 6.135 ms (flat, `JSON.parse`-bound). `grep-context` (6.887 → 6.779 ms verified separately) intentionally changes serialized output because contiguous matches group in text while keeping flat `structuredContent`.
- **Memory & CPU (7 isolated process pairs):** 52 MB head read CPU fell 50.09 → 25.11 ms (first) and 39.08 → 2.22 ms (repeat), peak RSS 122.4 → 106.1 MiB, heap delta 4.91 → 0.07 MiB. JSONC whole CPU fell 86.60 → 35.34 ms and peak RSS 216.6 → 162.4 MiB. The 16-entry sparse index held 270.7 KiB (260–284 KiB) of GC-measured heap after 20 distinct 52 MB files. Large `find` 10k Node CPU fell 15.30 → 2.36 ms.
- **Calling-agent token & page-capacity impact:** replaying 300 recent local journals (6,582 direct `grep` and explicit-`limit` `read` outputs) saved 731,046 chars (16.96%) on `grep` outputs and 229,601 chars (56.80% of continuation notices) on explicit-`limit` `read` calls—960,647 chars (~240k estimated tokens at 4 chars/token) with zero outputs growing. On dense 50 KiB byte-capped `grep` queries, grouped output fit +32% to +120% more matches per page (e.g., 470 → 1,034 matches on `interactive-mode.ts`).
- **Ablations & design choices:**
  - `read` newline counting: branchless 255-word lane-accumulating SWAR outperformed a `Buffer.indexOf(10)` loop on 52 MB source-length lines (36 B: 6.94 vs 22.01 ms, 3.17×; 80 B: 6.56 vs 9.88 ms, 1.51×; 100 B: 6.28 vs 8.21 ms, 1.31×), while single-line minified files stay in the measured window where `Buffer.indexOf(10)` runs directly (0.87 ms).
  - `read` sparse index: in the 300-session replay, 1,534 of 5,984 reads (25.6%) re-read a previously opened file and 1,188 (19.9%) paginated with `offset > 1`; the index also speeds up first-touch past-EOF tail recovery on `> 512 KiB` files (3.1×) by jumping straight to the tail instead of re-streaming.
  - `grep` single-file search: an experimental in-process literal fast path was removed because 94% of single-file `grep` calls in the 300-session sample (1,033 of 1,098) used regex syntax, leaving only 3.0% of all greps (65 of 2,155) eligible for a ~3 ms savings.
- **Trade-offs & unchanged paths:** plain JSON projection remains `JSON.parse`-bound (5.9 ms); unrestricted, single-file, and basename `grep` and small/zero-match `find` remain `rg`/`fd`-bound; dense exact-filename relative `grep` globs took 7–9% longer wall time while parsing and returning 86–120% more matches per 50 KiB page; flat `structuredContent` for codemode grows proportionally when grouped pages carry more rows.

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
