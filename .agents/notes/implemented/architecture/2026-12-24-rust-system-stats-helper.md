# Agent Note: Rust system-stats helper for Windows metrics

Status: implemented

## Problem

The `system-stats` plugin samples every 2 s (`intervalMs` default 2000) through `systeminformation`: on Windows each `si.graphics()` itself spawns ~8 PowerShell subprocesses, `si.cpu()` costs ~1.8 s of WMI once, `si.cpuTemperature()` costs ~0.6–0.9 s of WMI on non-elevated sessions once per TTL, and the Intel/AMD GPU utilization fallback in `pdh.ts` spawns another PowerShell/`Get-CimInstance` query. Those subprocesses are the recurring background CPU/process noise, and the plugin bundle inlines the whole `systeminformation` library.

## Decision

A persistent Windows helper executable, `plugins/system-stats/native/` (`crw-system-stats-helper.exe`, Rust, `windows-sys` 0.60) is spawned by the plugin service lazily on the first Windows sample and kept alive across the 2 s cadence:

- **stdio protocol** (newline-delimited JSON): `{"cmd":"sample","id":N}` → `{"id":N,"ok":true,"snapshot":{...}}`; `hello`, `quit`, `--self-test`, `--version` are also supported. The helper exits on stdin EOF, so a crashed host cannot orphan it. It never writes logs to stdout.
- **CPU**: `GetSystemTimes` deltas (`busy = kernel + user - idle`, kernel includes idle) with a 100 ms baseline on the first request; `brand` from `HKLM\HARDWARE\DESCRIPTION\System\CentralProcessor\0\ProcessorNameString` via `RegGetValueW`.
- **Memory**: `GlobalMemoryStatusEx` (total/availPhys → used).
- **Disks**: `GetLogicalDriveStringsW` + `GetDriveTypeW` (removable/fixed/remote) + `GetDiskFreeSpaceExW`, yielding `{ fs: 'C:', mount: 'C:', size, used }` matching `si.fsSize()`'s shape so `pickDisks`/`diskLabel` stay unchanged.
- **GPUs**: adapters enumerated from DXGI (`CreateDXGIFactory1` loaded from `dxgi.dll` with raw COM slots, `IDXGIFactory1::EnumAdapters1` + `IDXGIAdapter1::GetDesc1`; software adapters skipped) so each adapter has its description and LUID. Utilization comes from one persistent PDH query `\GPU Engine(*)\Utilization Percentage` (`PdhAddEnglishCounterW` + `PdhCollectQueryData` + `PdhGetFormattedCounterArrayW`), summing engine instances per LUID and clamping to 0–100; adapter↔LUID matching tolerates either LUID word order. PDH rate counters are warmed once with a 150 ms second collect on the first request.
- **CPU/GPU temperature**: absent (`cpuTemp` omitted, `temperatureGpu` omitted), so the UI renders the existing `—` rows. Windows thermal zones need WMI/elevation; not reintroduced here.
- **TS transport** (`src/helper-client.ts`): spawns the helper beside the plugin bundle (`dist/win-x64/crw-system-stats-helper.exe`, with `app.asar` → `app.asar.unpacked` redirect), writes sample requests, parses line-delimited responses with a 256 KiB line cap, rejects on malformed JSON/spawn error/exit, enforces a request timeout (default 3 s, below `PROBE_MAX_MS` 5 s) that kills and discards a hung helper so the next request spawns a fresh one, and `dispose()` sends `quit` then force-kills after a 250 ms grace timer (unref'd).
- **TS adapter** (`src/native-si.ts`): `createNativeSi` presents the `Si` facade (`currentLoad/mem/fsSize/graphics/cpuTemperature` + `cpu()`) over the helper. Concurrent probes from one `collectSnapshot` call coalesce onto one in-flight sample and a 50 ms TTL cache, validate/normalize the JSON (clamp 0–100, drop malformed entries), and expose `consumeFailure()` so the collector can tell a failed sample from a legitimately empty metric.
- **Collector selection** (`src/hardware.ts`, `src/service.ts`): on `win32` with the helper executable present, `createNativeCollector` uses the native adapter; otherwise the previous `systeminformation` + PowerShell PDH + sensor-cache collector runs unchanged. The first failed native sample disables the helper, disposes it, logs a warning and falls back to the legacy collector for that sample and all later ones (no respawn loop). Collectors are created lazily in `createSystemStatsService`; `deactivate()` stops the sampler and disposes the helper/collector.
- **Packaging**: `native/build.mjs` builds release (`--locked`), copies the exe to `dist/win-x64/`, runs `--self-test`, and the exe is committed like `CuaHelper.exe`; `copyPluginsMarketplace` already copies `dist/**` (and drops `native/`/`test/`), and the plugin store/electron-builder `asarUnpack` already unpack `dist/plugins/**`. Plugin `build.mjs` bundles `src/service.ts` as before.

## Alternatives considered

- **N-API addon for system-stats**: the plugin is packaged as a standalone `dist/` artifact; shipping a `.node` there ties it to Electron/Node ABI and duplicates loader/path logic. A committed helper exe has the CUA precedent and isolates crashes from the host.
- **Long-lived PowerShell process**: still WMI/PowerShell startup and permission behavior, larger footprint, and string parsing; not worth keeping the old boundary.
- **Cross-platform `sysinfo` crate replacement**: CPU/mem/disk are easy, but Windows GPU model/utilization still needs DXGI+PDH (and temp needs WMI); changing Linux/macOS output would re-verify unrelated behavior. Kept scoped to the Windows hot path; `systeminformation` still backs non-Windows and fallback.
- **Keep spawning the helper per sample**: loses the PDH/CPU rate baselines and pays process startup each 2 s; persistent stdio JSON is simpler than a Windows service.
- **Windows Temp from registry/ACPI without elevation**: unreliable on many machines and out of scope; the existing TTL-cached WMI probe only remains on the legacy fallback and native rows show `—` as before for non-elevated hosts.

## Consequences

- Windows sampling with the helper present starts no PowerShell/WMI subprocess; only the single resident `crw-system-stats-helper.exe` exists (and exits on `deactivate`/stdin EOF). UI rows are built from the same `RawSnapshot`/`buildStatGrid` path; verified end-to-end on the dev host: CPU brand/load, memory, 4 fixed disks, NVIDIA model + PDH utilization update every sample, no fallback warning, helper gone after deactivate.
- Behavior differences: native CPU/GPU temperature is always unavailable (`—`), first sample pays ~250 ms extra (100 ms CPU baseline + 150 ms PDH warm-up), and GPU enumeration uses DXGI order (matching adapter↔LUID rather than `systeminformation` order). `systeminformation` remains bundled for non-Windows and fallback until the Windows fallback path is eventually retired.
- Validation: Rust unit tests cover CPU delta math, LUID instance parsing, JSON escaping/serialization, protocol shapes; `native-si.test.ts` runs a cross-platform fake helper (coalescing/TTL, timeout+kill+respawn, crash+respawn, malformed JSON, spawn failure, dispose exit, asar path resolution) and real-helper self-test/stdio tests on Windows; `hardware.test.ts` covers native success and failure→legacy sticky fallback; existing `collect`/`pdh`/`service`/manifest tests stay green. CI adds helper Rust tests (Ubuntu + Windows), builds the helper on the Windows job and runs the new plugin tests there.

## P4 evaluation: PowerShell fallbacks and systeminformation

The Windows App Paths reader and open-path icon extractor now have no PowerShell fallback (native addon only; see the registry/icon notes). For system-stats, `systeminformation` is deliberately retained for non-Windows (no non-Windows Rust helper exists) and as the Windows fallback collector when the helper is missing or fails; the Windows primary path never invokes it or spawns PowerShell/WMI, and the legacy `pdh.ts`/sensor-cache probes stay only for that fallback. Dropping the fallback would leave the widget blank whenever the helper is absent or crashes, so it remains as a documented, test-covered degradation path rather than part of this cleanup.
