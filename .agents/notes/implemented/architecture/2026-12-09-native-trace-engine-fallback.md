# Agent Note: Native `trace_processor_shell` fallback for large traces

Status: implemented

## Problem

The Android Trace plugin originally shipped a WASM-only engine. A real DENVER
trace for `ISS-202610-00061301A` is 942 MB–1.39 GB. Two engine limits surfaced:

- the Trace Processor RPC frames one message at **64 MiB**, so a trace that
  size failed with `message too large` (fixed by parsing in 32 MiB chunks);
- after chunking, the 32-bit WASM heap still aborts while ingesting the parsed
  tables of a ~1 GB trace (`_emscripten_resize_heap` assertion). This is a
  memory-address-space ceiling, not a cap or SQL issue.

The plan's "WASM engine only" locked decision therefore cannot cover the real
Android traces this plugin exists for. Real traces are the main path, not an
edge case.

## Decision

`TraceService` chooses the engine per file size:

- below **48 MiB**: the vendored WASM engine (fast startup, no child process);
- at or above 48 MiB: a vendored native `trace_processor_shell` (Perfetto
  v59.1, Windows x64) started as a **warm local HTTP session**
  (`server http --port <free> --ip-address 127.0.0.1 --no-ftrace-raw`), and
  queried through the shell's documented client
  (`query --remote 127.0.0.1:<port> --format csv --max-rows <limit>`).

The tool surface is unchanged. One native shell per loaded trace, and the
registry keeps **at most one native trace alive** (a native shell holds the
trace plus its parsed tables, ~1–2 GB). The input cap is 2 GiB. The manifest
declares `process.execute` because the plugin now spawns a local binary; the
plugin remains trusted local code, not a sandbox.

`--no-ftrace-raw` keeps the typed sched/slice tables used by the tools while
dropping the raw ftrace mirror; it cut the 1.05 GB trace parse from ~90 s to
~40 s and reduced peak memory.

## Measured behavior (2026-12-09)

- Real trace `atom_topapp_launch_001__…_20260919203353.pftrace`, 1,049,759,550
  bytes: native `open` + summary in **40.4 s**; summary
  `platform=android, 1783 processes, 11519 threads, duration 15.526 s`,
  fingerprint `Redmi/denver/...STABLE-MTBF`.
- Agent `trace_sql` over `thread_state` reproduced the document's result:
  `hif_thread` tid 2793, **195.426692 ms Running @CPU0**,
  ts `15499193738225`; no other thread on CPU0 inside that window.
- The agent also found the nuance: surfaceflinger ran on CPU4–7 and slept
  (max 118.2 ms) rather than waiting for CPU0, so CPU0 exclusivity alone does
  not prove SF starvation — a frame-timeline query is needed to link it to
  jank. The tool can express that query; M1 does not auto-diagnose it.

## Alternatives considered

**WASM-only, require pre-sliced traces.** Keeps the binary surface small but
moves the slicing to external tooling and makes the plugin unable to open the
real issue traces; rejected after the 1 GB failure.

**Native for every trace.** Uniform behavior, but pays a 1–3 s process/parse
cost and child-process lifecycle for tiny traces where WASM is instant.
Rejected; the 48 MiB handoff keeps both paths cheap.

**Reuse the `EngineBase` RPC client over the shell's `server stdio`.** Would
avoid CSV parsing, but needs a frame decoder and protocol version coupling;
the documented `query --remote --format csv` client is simpler and returns
parseable output with truncation on stderr. Rejected.

**Vendor native binaries for every platform.** The plugin is personal and the
current host is Windows x64; a 15.8 MB binary per platform would threaten the
64 MB plugin-store budget. Only the Windows binary ships; other platforms need
their own build under `vendor/perfetto/bin/`, and the resolver reports the
missing path.

## Consequences

Real GB-level Android traces are analyzable through the same agent tools and
panel data path, with the measured 195.43 ms result. The cost is a vendored
native binary, a child-process lifecycle, higher memory, and a declared
`process.execute` permission. The panel's `open` RPC still runs inside the
host's 30 s command envelope, so a >30 s native parse must be opened through
the agent tool; the panel then reads the stored summary/data sources. The WASM
path remains for small traces and as a fallback when the native binary is
missing.

## Related

- [Android Trace plugin plan](../../../../docs/superpowers/plans/2026-12-08-android-trace-plugin.md)
- [Android Trace M1 validation](../../../../local-plugins/android-trace/M1-VALIDATION.md)