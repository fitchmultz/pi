# Performance results and reproduction

Offline source-owner benchmark harness (`scripts/performance/run.mjs`) and frozen comparison records ([`performance-results.json`](performance-results.json), [`turn-end-performance-results.json`](turn-end-performance-results.json), and `scripts/performance/provenance.json`) covering active fork performance deltas ([FORK.md](../FORK.md#performance-deltas)). `scripts/performance.test.mjs` runs `--smoke` across the retained fixture groups so upstream API shifts cannot silently break the harness.

## Key measured deltas

### Turn-end context reads (2026-10-14)

Lazy empty-draft boundary previews and incremental active-branch/context retention in `SessionManager` (100,000 archived entries, faux provider, 3 alternating-order process pairs × 15 samples; full process medians in [`turn-end-performance-results.json`](turn-end-performance-results.json)):

| Operation | Baseline median, ms | Candidate median, ms |
| --- | ---: | ---: |
| Whole faux prompt, context-reading boundary hooks | 129.1 | 1.51 |
| Whole faux prompt, no-op boundary hooks | 44.3 | 1.33 |
| First context-usage read after append / warm projection | 12.35 / 11.08 | 0.67 / 0.00154 |

### Bash output spill (2026-11-10)

`local-shell.ts` pauses child pipe reads while `1 MiB` of spill-file bytes is pending write completion (`BashOperations.onData` promise), bounding the spill queue to `1,024 KiB` (vs `1.4–8.5 MiB` unbounded) while keeping 64 MiB throughput within `+1.3%` (tool) / `+2.7%` (executor) of unbounded and `-3.6%` / `-8.2%` faster than per-64 KiB-chunk waiting (`2.8 s` vs `22.4 s` under the 20 ms delayed-sink control).

### Removed results

Results for code retired to upstream, deleted, or uncalled by production were removed here and from [`performance-results.json`](performance-results.json):

- **Replaced by upstream:** streaming text `read` (`32 MiB`), `grep` with context, Markdown block reuse (fork retains only the unchanged-block transformer skip), MCP stdio framing & bounded HTTP `503`, Durable retained contexts, Telemetry reference adapter, SQLite batched document-delta commits, and `createProvider` publish-time model catalog merging (`10,000` models).
- **Deleted or uncalled APIs:** uncalled `parseStreamingJson`, Chord v1 frame/publication benchmarks, AI frame-reduction helpers, and custom `CodexWebSocketSession` `50,000`-heartbeat queue (replaced by OpenAI SDK `ResponsesWSBase.stream()`).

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
