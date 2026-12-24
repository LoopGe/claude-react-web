# Agent Note: Rust icon extraction for Windows open-path glyphs

Status: implemented

## Problem

The Windows open-path icon path (`server/open-path-icons.ts` `extractWin32`) wrote a temporary `.ps1` and started `powershell.exe` to call `System.Drawing.Icon.ExtractAssociatedIcon` and save a PNG for `explorer.exe` / `wt.exe`. That pays PowerShell cold start plus a temp script for every uncached target (results are cached per target in process, so low frequency, but still the only remaining icon subprocess on Windows after the App Paths registry moved to the native addon).

## Decision

`native/win32` exports `extractFileIconPng(path)` returning RGBA PNG bytes or null:

- `ExtractIconExW(path, 0, &large, null, 1)` grabs the large icon; when a file has no icon resource (or extraction fails) `SHGetFileInfoW(SHGFI_ICON | SHGFI_LARGEICON)` is the fallback. Small icons are not requested.
- `GetIconInfo` provides the color and mask bitmaps; both are owned and released with `DeleteObject`, and icon handles with `DestroyIcon` through RAII guards (early returns cannot leak). A screen DC comes from `GetDC(null)` / `ReleaseDC`.
- `GetDIBits` reads the color bitmap as top-down 32bpp BGRA. When any alpha byte is non-zero the icon has a real alpha channel and it is used directly; otherwise the 1bpp AND mask is read through `GetDIBits` and mapped to alpha 0/255 (mask bit 1 = transparent), matching legacy icon behavior. Bits are reordered BGRA ? RGBA.
- Dimensions are capped at 1024px (real shell icons are ?256px) so a bogus bitmap cannot allocate unbounded memory. Monochrome icons (null color bitmap), missing paths, bad bitmaps and GDI failures all return null; the route answers 404 and the client draws its generic glyph.
- PNG encoding lives in `native/win32/src/png.rs` and is a minimal zero-dependency encoder: signature, IHDR (8-bit RGBA, non-interlaced), one IDAT containing a zlib stream with stored deflate blocks (icons are tiny, ~4?9 KB raw) plus Adler-32, and IEND ? every chunk CRC-32'd. Known CRC/Adler vectors and block splitting are unit-tested.

`server/win32-native.ts` types `extractFileIconPng` as optional (older prebuilds still load for the other primitives). `open-path-icons.ts` adds optional `IconDeps.extractIconPng`; `makeHostExtractIconPng` wires the addon export into `hostIconDeps` only when present and normalizes thrown/empty results to null. `extractWin32` expands the target template, resolves App Execution Aliases (`wt.exe` ? packaged exe), verifies the file exists and calls the native extractor; a null result or missing addon export resolves null (route 404). The earlier PowerShell/System.Drawing temp-script fallback and its tests were removed in the P4 cleanup ? there is no Windows icon child process left.

## Alternatives considered

- **Add the `png` crate**: would be conventional, but the registry mirror had no cached copy and icons are tiny; stored-deflate PNG is ~100 lines including tests and adds no dependency to the addon or lockfile. A compressed encoder can replace it later without changing the N-API contract.
- **Keep PowerShell as fallback on native null/missing export**: hides native extraction failures behind a slow retry and makes the icon contract ambiguous. The addon's null covers missing file/icon as before; the fallback was removed after the native path was verified on the Windows host.
- **Return an .ico or raw BMP**: .ico needs DIB/PNG container handling on the browser side; the existing client expects PNG. PNG bytes preserve the route's `image/png` content type unchanged.
- **Extract 256px jumbo icons from resources**: requires enumerating icon groups/RT_GROUP_ICON and parsing ICO directories; more code for a single glyph slot. The shell's large icon matches the previous System.Drawing output dimensions (32?32 on the test host).

## Consequences

- On Windows with the current prebuild, icon extraction takes ~0.5?2 ms with no child process or temp script; the app exit/leaf handles stay leak-free. `/open-path/icons` still caches per target in TS.
- Regression tests: Rust unit tests for PNG checksums/dimensions/block splitting; `server/open-path-icons.test.ts` covers the native path (no spawn/temp, alias target resolution, authoritative null, missing extractor null, host wiring normalization); the PowerShell-fallback tests were removed with the fallback. Real-host verification: `explorer.exe`/notepad.exe returned 4196-byte PNGs decoding under System.Drawing as 32?32 `Format32bppArgb` with a real alpha range; a missing exe returned null.
- Limits: monochrome icons return null (the removed PowerShell path could render them); no per-icon size negotiation (large shell size only).
