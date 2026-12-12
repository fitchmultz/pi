# Performance results and reproduction

Offline source-owner benchmark harness (`scripts/performance/run.mjs`) and frozen comparison records ([`performance-results.json`](performance-results.json), [`turn-end-performance-results.json`](turn-end-performance-results.json), and `scripts/performance/provenance.json`) covering active fork performance deltas ([FORK.md](../FORK.md#performance-deltas)). `scripts/performance.test.mjs` runs `--smoke` across the retained fixture groups so upstream API shifts cannot silently break the harness.

## Key measured deltas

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
