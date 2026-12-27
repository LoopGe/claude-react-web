# Agent Note: Performance benchmark suite (`scripts/bench-*.ts`)

Status: implemented

## Problem

Performance work had no repeatable way to measure the remaining hot paths:
client store reducers and snapshots, HTTP/WS edge policies, context/wire/compact
builders, log flush latency, cold transcript opens, markdown/highlighting,
browser image normalization and rendering, search/Git, and startup. Without
baselines, optimizations are guesses and regressions invisible.

## Decision

A suite of standalone `tsx` scripts under `scripts/` (shared helpers in
`scripts/bench-lib.ts`), exposed as `npm run bench:*` and orchestrated by
`npm run bench:all`:

- `bench:store` / `bench:store-snapshot` (`bench-store.ts`): synthetic
  transcript reducer scenarios and SessionStore snapshot dispatch, run through
  `scripts/run-bundled-bench.mjs` (esbuild defines `import.meta.env.*` so client
  modules import cleanly outside Vite).
- `bench:ws-fanout`: frame-bridge batcher model across 1/2/4/8 subscribers +
  real loopback WebSocket throughput through `WsWriteQueue`.
- `bench:http-edge`: static asset identity/gzip/br/304 and API JSON
  identity/gzip/br/304 in-process via Hono.
- `bench:context`, `bench:wire-projection`, `bench:compact`: synthetic native
  events / neutral history / compact transcripts through the production
  builders.
- `bench:log-flush`, `bench:transcript-cold-open`: native log append/flush/fsync
  and legacy JSONL full parse vs tail-window parse.
- `bench:markdown-highlight`: remark/rehype compile + lowlight line/block
  highlighting in Node.
- `bench:image-normalize`, `bench:render-interaction`: browser benchmarks that
  esbuild-bundle a small entry (`scripts/bench-entries/*`) and run it in
  headless Chromium via Playwright (`scripts/bench-browser-lib.ts`);
  `BENCH_CHROMIUM` overrides the executable, and scripts skip cleanly when no
  Chromium is available. They cover real `preparePastedImage` (generate →
  decode → downscale → encode) and a synthetic React transcript driven by the
  real `SessionStore` (mount, filter, stream flush, session switch).
- `bench:search`, `bench:git-status`, `bench:startup`: file/session search paths,
  real-repo git snapshots, and store/context/CLI cold-start timings.
- Existing `bench:history` and `bench:stream` stay as-is.

Every script accepts `BENCH_*` env overrides for size/rounds and prints
median/best or totals; temp state dirs/repos are cleaned up. Benchmarks measure
CPU/wall/bytes, not assertions — there is no CI threshold gate yet.

## Alternatives considered

**One monolithic benchmark script.** Rejected: each area needs different
fixtures and runtimes (Node vs headless Chromium vs child CLI), and keeping
separate scripts lets developers run one area without paying for all others.

**Vitest `bench` files.** Rejected for now: several benchmarks need Node
process lifecycle (child CLI, temp state dirs, loopback sockets, Playwright),
and keeping them as `scripts/bench-*.ts` matches the existing
`bench:history`/`bench:stream` convention and can still be run manually/CI.

**Browser benchmarks only via a Vite dev server.** Rejected: esbuild bundling a
tiny entry + `page.setContent` is self-contained and avoids needing a dev server
or app fixtures; the cost is the synthetic entry itself, documented in each
script.

## Consequences

- One command (`npm run bench:all`) produces a baseline for every listed area;
  browser scripts skip gracefully without Chromium.
- `run-bundled-bench.mjs` is benchmark-only tooling; production code keeps its
  Vite `import.meta.env.DEV` tree-shaking.
- The browser benchmarks use synthetic fixtures (canvas image, React row list)
  rather than the full app shell; treat absolute numbers as relative baselines
  and read the script headers for what is/ is not included.
