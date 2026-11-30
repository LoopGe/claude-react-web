# MCPB/DXT binary-bundle MCP servers on the native provider — feasibility research

> 2026-11-30. Question: can the `native` provider load Claude-plugin MCP servers packaged as
> `.mcpb`/`.dxt` binary bundles, and what would it cost? The gap is established by the
> plugin-parity decision record (`.agents/notes/implemented/feature/2026-11-27-native-plugin-parity.md`
> "Left out": "MCPB binary bundles (`.mcpb`/`.dxt`). A manifest entry naming a binary bundle keeps
> its loud refusal; the extraction subsystem is beyond parity scope."). This note verifies that
> premise against the code, recovers the **actual bundle format and the CLI's extract→launch flow
> from the CLI binary**, and enumerates what a native extraction subsystem would need.
> RESEARCH ONLY — no production code was modified; the investigated packages/binary were only read.
>
> **Version record**:
> - SDK pin **0.3.311**, embedded CLI **2.1.311** (build 2026-10-26T18:31:42Z, GIT_SHA
>   `e7d3b8365a0ffbe2f5dd032feb28e9fd9c7de025` — read from the binary's embedded VERSION constant,
>   probe in §8).
> - **CLI binary**: `node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe`
>   (298,870,432 bytes; Bun-compiled, embedded minified JS, `rg -a` searchable). CRW resolves it
>   via `server/claude-binary.ts:134-166` (SDK-bundled platform package step, forced version pin).
> - **SDK bundle**: `node_modules/@anthropic-ai/claude-agent-sdk/` — `core-0bjz4v5z.mjs`, `sdk.mjs`,
>   `sdk.d.ts`. The SDK carries the plugin-manifest schema that *names* MCPB files but **no bundle
>   machinery** (§2.4); extraction is entirely CLI-side.
> - Official spec (cross-validation only, fetched 2026-11-30):
>   https://github.com/anthropics/mcpb `README.md` + `MANIFEST.md` (spec version 0.3, updated
>   2025-12-02). MCPB is the rename of DXT ("`dxt` CLI is now `mcpb`", "`.dxt` files are now
>   `.mcpb` files") [doc-verified].
>
> **Verification markers** (every claim carries one):
> - `[code-verified]` — read in this repo's source (file:line).
> - `[source-verified]` — read in the CLI binary / SDK runtime (probe command given; minified names
>   collide across chunks, so symbols are identified by function body, per the convention of
>   `docs/research/2026-11-26-cli-hook-semantics.md` §1).
> - `[doc-verified]` — official spec text, consistent with the binary evidence.
> - `[analysis]` — this note's inference/design comparison, not a CLI/repo fact.
> - `[hypothesis]` — not settled by source; says what probe would settle it.

---

## 0. TL;DR

**A `.mcpb`/`.dxt` is a ZIP archive with a root `manifest.json`; the CLI's loader is a hand-rolled
central-directory ZIP reader + `zlib.inflateRawSync`, with per-entry zip-bomb/path-traversal guards,
a content-hash cache under `<plugin>/.mcpb-cache/`, and a config generator that substitutes
`${__dirname}`/`${user_config.*}` into `server.mcp_config.{command,args,env}` and spawns it as an
ordinary stdio MCP server. There is NO runtime resolution and NO dependency install in the CLI flow:
`server.type`/`entry_point` are never read by the generator — `mcp_config.command` is taken verbatim
(after substitution), and node bundles ship their own `node_modules`.** §2–§3.

Native today refuses a bundle entry **implicitly**: the host loader treats the manifest's
`"./x.mcpb"` string as a JSON-document path, `JSON.parse` fails on the ZIP bytes, and the refusal is
a logged per-plugin `mcp` error with no UI surface (§4). The claude provider gets bundle support free
because the CLI extracts internally and reports failures through `plugin_errors` on the init frame.

**Feasible: yes.** The whole CLI recipe is recovered and bounded (~a few hundred lines of ZIP
reading + validation + a small config generator; zod is already a repo dependency). The hard parts
are not mechanical: they are (1) the **user_config collection + sensitive-value storage UX** the CLI
has and native lacks, (2) three **trust-policy decisions** — binary-type executables vs native's
stdio command allowlist, full-process-env inheritance vs the CLI's safe env subset, and URL-download
SSRF/consent — and (3) safe extraction itself, which is well-specified by the recovered code but is
new untrusted-input surface. Recommended: **(c) make the refusal honest now (hours); (a) a host-side
extraction subsystem behind a port only on product demand, opt-in gated; (b) CLI-delegated
extraction rejected** (no extract-only CLI entry point exists). §6–§7.

---

## 1. Method and source map

| Source | Path | Use |
|---|---|---|
| CLI binary | `node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe` | bundle format schema, loader/extractor/cache/config-generator, plugin integration, launch env |
| SDK runtime | `node_modules/@anthropic-ai/claude-agent-sdk/core-0bjz4v5z.mjs`, `sdk.mjs` | plugin-manifest schema (the MCPB entry forms) |
| SDK types | same dir `sdk.d.ts` | `SdkPluginConfig.skipMcpDiscovery` (host-owned plugin MCP seam) |
| Host loader | `server/plugin-contributions.ts` | where a bundle entry is refused today |
| Native MCP | `server/providers/native/native-session.ts`, `native/mcp/connections.ts`, `native/mcp/shared-record.ts`, `server/mcp-config.ts` | composition + transport construction (the integration point) |
| Parity record | `.agents/notes/implemented/feature/2026-11-27-native-plugin-parity.md` | established gap, two-map MCP composition, data-only trust line |
| Spec | github.com/anthropics/mcpb README/MANIFEST.md | cross-validation of format claims |

Binary forensics: `rg -a -o '<anchor>.{0,N}' claude.exe` (add `-U` + `(?s)` for multi-line windows).
The MCPB subsystem lives in one embedded chunk (`chunk-b9b6fgdy.js` — the manifest schema +
config generator, named by the loader's dynamic `import("B:/~BUN/root/chunk-b9b6fgdy.js")`) plus the
loader/extractor chunk that imports it. Full reproduction index in §8.

---

## 2. Format: what a `.mcpb`/`.dxt` bundle is

### 2.1 Archive layout

A ZIP archive; **`manifest.json` at the archive root is the only required file**, alongside the
server files (conventionally `server/`, optional `package.json`, `node_modules/`, assets)
[doc-verified] (mcpb README: "zip archives containing a local MCP server and a `manifest.json`",
"A `manifest.json` is the only required file"). The CLI loader reads `O["manifest.json"]` from the
unzipped file map and throws `No manifest.json found in MCPB file` when absent [source-verified]
(probe P5). `.dxt` is the legacy extension of the same format; the CLI accepts both suffixes
everywhere (`iD(e){return e.endsWith(".mcpb")||e.endsWith(".dxt")}`) [source-verified] (P6).

### 2.2 Manifest schema (recovered from the binary)

The zod schema `k` (exported as `McpbManifestSchema` from `chunk-b9b6fgdy.js`) [source-verified]
(P1, P2):

```js
m = object({command: string(), args: array(string()).optional(), env: record(string(),string()).optional()})
server = object({type: enum(["python","node","binary"]), entry_point: string(),
                 mcp_config: m.extend({platform_overrides: record(string(), m.partial()).optional()})})
compatibility = object({claude_desktop: string().optional(),
                        platforms: array(enum(["darwin","win32","linux"])).optional(),
                        runtimes: object({python: string().optional(), node: string().optional()}).optional()
                       }).passthrough()
user_config_value = object({type: enum(["string","number","boolean","directory","file"]),
                            title: string(), description: string(), required: boolean().optional(),
                            default: union([string(),number(),boolean(),array(string())]).optional(),
                            multiple: boolean().optional(), sensitive: boolean().optional(),
                            min: number().optional(), max: number().optional()})
manifest = object({$schema?, dxt_version? /* "@deprecated Use manifest_version instead" */,
                   manifest_version?, name, display_name?, version, description, long_description?,
                   author: {name, email?(email), url?(url)}, repository?: {type, url},
                   homepage?(url), documentation?(url), support?(url), icon?, screenshots?: string[],
                   server, tools?: [{name, description?}], tools_generated?: bool,
                   prompts?: [{name, description?, arguments?}], prompts_generated?: bool,
                   keywords?: string[], license?, privacy_policies?: string[],
                   compatibility?, user_config: record(string(), user_config_value).optional()})
          .refine(t => !!(t.dxt_version || t.manifest_version),
                  "Either 'dxt_version' (deprecated) or 'manifest_version' must be provided")
```

Cross-validation [doc-verified] (MANIFEST.md): required `manifest_version`/`name`/`version`/
`description`/`author`/`server`; `user_config` types and `sensitive`/`multiple`/`min`/`max`;
`compatibility.platforms` matching `process.platform`; `platform_overrides` keyed by platform
overriding `command`/`args`/`env`. Two deltas vs the spec:

- **The CLI accepts legacy `dxt_version`** via the refine; the spec requires `manifest_version`.
  [source-verified] (P2)
- **The CLI's `server.type` enum is exactly `["python","node","binary"]` — no `"uv"`.** Spec v0.4
  adds a `uv` runtime whose dependencies the host installs via UV and whose `mcp_config` is
  optional; a `type:"uv"` manifest fails this CLI's schema validation. [source-verified] (P1) +
  [doc-verified] (MANIFEST.md "uv (v0.4+)"). The CLI also has no `localization`/`icons`/`_meta`
  fields (spec 0.3 additions); unknown top-level keys are stripped by zod, not rejected. [analysis]

A **signature schema** is defined in the same chunk — `{status: enum(["signed","unsigned",
"self-signed"]), publisher?, issuer?, valid_from?, valid_to?, fingerprint?}` — but the chunk
exports ONLY `McpbManifestSchema` and `getMcpConfigForManifest`; the signature schema is referenced
by neither export nor any other function in the chunk. **This CLI does not verify bundle
signatures on the load path.** [source-verified] (P2, export statement
`export{k as McpbManifestSchema,R as getMcpConfigForManifest}`) + [analysis] (dead-in-this-build;
the spec README describes signing as Claude-Desktop-side).

### 2.3 Variable substitution

The generator `R` (= `getMcpConfigForManifest`) builds the substitution map
`{__dirname: extensionPath, pathSeparator: "/", "/": "/", ...systemDirs}` plus `user_config.<key>`
for every default-then-user value (arrays → string arrays, booleans → `"true"/"false"`), and applies
`z()` recursively over `mcp_config`: `${key}` regex replacement in strings, element-wise in arrays;
an array value in a string context is warned and skipped. `systemDirs` (`qe()`) supplies `HOME`,
`DESKTOP`, `DOCUMENTS`, `DOWNLOADS` (+ platform dirs, e.g. `USERPROFILE` on windows).
[source-verified] (P3, P4). Matches the spec's `${__dirname}` / `${user_config.KEY}` /
`${pathSeparator}` / `${/}` / `${HOME}`… list [doc-verified] (MANIFEST.md).

### 2.4 Where the format is declared in the SDK

The SDK bundle carries the **plugin-manifest** schema that admits MCPB entries, not the bundle
schema itself (zero `manifest_version` hits in the SDK `.mjs` files) [source-verified]:

- `core-0bjz4v5z.mjs:49` — `Lm` = union of a `"./"`-prefixed path refined to end `.mcpb`/`.dxt`
  ("Path to MCPB file relative to plugin root") and a URL refined to the same suffixes ("URL to
  MCPB file"); `Jm` = plugin manifest `mcpServers: union(jsonPath, Lm, record(name, serverSchema),
  array(of those three))` ("MCP servers to include in the plugin (in addition to those in the
  .mcp.json file, if it exists)").
- `sdk.mjs:154` — the same schema duplicated (`bq`).
- No `.d.ts` surface mentions mcpb/dxt; the SDK never extracts — it spawns the CLI, which does.
  [source-verified] (grep) + [analysis]. (`extractFromBunfs.js` in the SDK is unrelated: it extracts
  the CLI binary itself from Bun's virtual FS.)

**Entry forms that name a bundle** [source-verified] (P7):

1. Plugin manifest `mcpServers: "./bundle.mcpb"` (or `.dxt`) — relative path, must start `./`.
2. Plugin manifest `mcpServers: "https://…/bundle.mcpb"` — URL.
3. Array form mixing JSON paths, MCPB paths/URLs and inline server maps.

A plugin's **`.mcp.json` map values cannot name a bundle**: the CLI's `.mcp.json` schema is
`{mcpServers: record(string, serverUnion)}` where every union member is an object (stdio requires
`command` min-length 1; sse/sse-ide/ws-ide/… require `url`) [source-verified] (P8: `Wee`/`Xr`
schemas). This matters for §4: the canonical bundle entry is a **manifest string**, which the
native loader mis-handles as a JSON path.

---

## 3. CLI flow: entry → download → cache → extract → validate → generate → launch

Recovered end-to-end from the binary; every step below is [source-verified] with the probe noted.

### 3.1 Plugin integration and error isolation (`ROn`, P9)

For each manifest `mcpServers` entry: `iD(entry)` (suffix test) routes to the MCPB loader `ROn`,
else to the JSON-file loader. `ROn`:

- calls the main loader `oet(source, plugin.path, repository, progress, …)`;
- **`needs-config`** result → logs `MCPB … requires user configuration; MCP server "<name>" not
  started. Configure via: /plugin → Installed → <plugin> → Configure`, pushes a needs-config row,
  returns null (no server);
- success → returns `{[manifest.name]: mcpConfig}` — **the server is keyed by the bundle manifest's
  `name`, not by any plugin-side key**;
- failure → classified into `mcpb-download-failed` (URL + download/network text),
  `mcpb-invalid-manifest` (manifest/user-configuration text), else `mcpb-extract-failed`, pushed to
  the plugin's error list; returns null. **Per-entry isolation: one bad bundle never drops the
  plugin's other MCP servers.**

Env gates exist: `CLAUDE_CODE_SKIP_PLUGIN_MCP_BUNDLES` (skip bundle sources),
`CLAUDE_CODE_SKIP_PLUGIN_LOCAL_MCP_SERVERS`, `CLAUDE_CODE_SKIP_PLUGIN_MCP_SERVERS`,
`CLAUDE_CODE_SKIP_PLUGIN_MCP_SERVERS_EXCEPT` (allowlist) [source-verified] (P10). The SDK also
exposes `SdkPluginConfig.skipMcpDiscovery` — "the engine loads skills/hooks/agents/commands from
this plugin but does NOT read its .mcp.json or manifest mcpServers. Use when the SDK host owns this
plugin's MCP connections" (`sdk.d.ts:5860-5873`) [type-contract]. CRW does not use it today
(`claude-provider.ts:947-968` injects plain `{type:'local', path}`) [code-verified].

### 3.2 Main loader (`oet`) and cache (P5, P6, P11)

1. **Source read**: URL (`Ve(e)` = starts `http://`/`https://`) → download (§3.3); local →
   `readFileBytes(join(pluginRoot, source))` + record `mtimeMs`. Missing file → loud
   `MCPB file not found` error.
2. **Content hash**: `sha256(bytes).hex.substring(0,16)`.
3. **Cache probe**: cache dir = `join(pluginRoot, ".mcpb-cache")` (`Je`). Metadata record
   `{source, contentHash, extractedPath, cachedAt, lastChecked, sourceMtimeMs?}` (`Ft` schema).
   Reuse iff the recorded `extractedPath` still exists AND (for local sources) the source file
   exists AND its `floor(mtimeMs)` equals the recorded `sourceMtimeMs` — otherwise re-extract
   (`MCPB file modified: mtime … != cached …`). On reuse the manifest is re-read from
   `<extractedPath>/manifest.json`. [source-verified] (P11 `Rt`)
4. **Extract** (§3.4) → `<cacheDir>/<sha256-16>/`.
5. **Manifest validate**: `manifest.json` present → JSON parse → `McpbManifestSchema.safeParse`;
   failure → `Invalid manifest: <flattened field errors>` ("MCPB manifest schema validation
   failed"). `server` required ("MCPB manifest does not define a server configuration").
6. **user_config**: if the manifest declares any, load persisted values (§3.6), merge over
   defaults, validate (`x7`: required-not-empty, number min/max, directory/file must be path
   strings). Missing required → return `{status:"needs-config", manifest, extractedPath,
   contentHash, configSchema, existingConfig, validationErrors}` (extraction is cached anyway).
7. **Generate config** (§3.5), write cache metadata, return
   `{manifest, mcpConfig, extractedPath, contentHash}`.

**There is no dependency-install step anywhere in this flow, and no runtime resolution**: the
generator never reads `server.type` or `server.entry_point` (§3.5). Node bundles ship
`node_modules` inside the ZIP ("All dependencies must be bundled in `node_modules`" [doc-verified]
MANIFEST.md; the binary's plugin-integrity text corroborates: "A proved plugin ships bundled with
no install step: the digest covers the whole folder, node_modules included", P12). Python bundles
vendor `server/lib`/`server/venv` [doc-verified]; binary bundles are self-contained executables
[doc-verified]. The `uv` host-managed-deps model is spec v0.4 and absent from this CLI (§2.2).

### 3.3 Download (`$t`, P5)

axios-style GET, `timeout: 120000`, `maxRedirects: 5`, `responseType: "arraybuffer"`, progress
callback; bytes written to `<cacheDir>/<md5(sourceString).hex[0:8]>.mcpb` before hashing/extraction;
telemetry `mcpb download success/failure`. **No host allowlist / SSRF fence on this path** — any
HTTPS URL a plugin manifest names is fetched. [source-verified] + [analysis] (contrast with CRW's
app-plugin network broker, §6).

### 3.4 Extraction: hand-rolled ZIP reader + guards (P4, P13)

- **Reader `Mt`**: scans backwards for the EOCD signature (`101010256` = `0x06054B50`), supports
  Zip64 (locator `0x07064B50`, EOCD64 `0x06064B50`), walks the central directory (`0x02014B50`),
  inflates entries with **`inflateRawSync` from `node:zlib`**. Not a third-party unzip library.
  [source-verified]
- **Per-entry validation `ht`, run DURING the in-memory unzip — a bad entry throws before anything
  is written to disk** ("MCPB zip entry validation failed"):
  - `MAX_FILE_COUNT = 1e5` (100,000 files);
  - `MAX_FILE_SIZE = 536870912` (512 MiB per entry, declared `originalSize`);
  - `MAX_TOTAL_SIZE = 1073741824` (1 GiB cumulative uncompressed);
  - `MAX_COMPRESSION_RATIO = 50` (cumulative uncompressed/compressed — zip-bomb guard);
  - **path safety `zXn`**: rejects any `..` segment (`pF(e) = /(?:^|[\\/])\.\.(?:[\\/]|$)/`),
    rejects per-segment `/^\.\. [ .]*$/` (byte-exact via `od -c`, P13 — catches Windows
    trailing-space/dot normalization variants like `".. "`), and rejects
    `isAbsolute(normalize(name))`. [source-verified]
- **Disk writer `Dt`**: mkdir the destination; skip directory entries (names ending `/`); write
  `.json/.js/.ts/.txt/.md/.yml/.yaml` as UTF-8 text, everything else as raw Buffer; **preserve the
  executable bit**: the central-directory Unix mode map (`dpn`: made-by `>>8 === 3`, external-attr
  `>>16`) is applied as `chmod(path, mode & 0o755)` (`ret=493`) iff `mode & 0o111`. **No symlink
  recreation branch exists** — a ZIP symlink entry would be written as a regular file containing
  the target path, so symlink-escape is structurally out. [source-verified] (P5, P14) + [analysis]
  (symlink consequence). The writer itself does not re-check paths; it relies on the pre-write
  validation pass. [analysis]
- Observed residual, not audited further: a `"..."` segment passes both guards (neither regex
  matches it), and Windows collapses trailing dots — whether the writer's `join`+`mkdir` can be
  steered by such a name was not probed. [hypothesis] (would need a crafted-archive live probe;
  noted so a native reimplementation does not copy the gap blindly).

### 3.5 Config generation (`R` = `getMcpConfigForManifest`, P3)

Input `{manifest, extensionPath, systemDirs, userConfig, pathSeparator, logger}`:

1. `c = manifest.server?.mcp_config`; absent → undefined (loader then throws "failed to generate
   MCP server configuration").
2. **`platform_overrides`**: in this win32 build the branch is literally `if("win32" in
   c.platform_overrides)` — per-field `command/args/env` override when truthy. (Other-platform
   builds presumably carry their own platform key; constant-folded per build.) [source-verified]
   + [hypothesis] (cross-platform folding — only the win32 binary was probed).
3. Required-user-config-missing → warn + return undefined (skip).
4. Substitute `${…}` (§2.3) over `{command, args, env}` and return. **`server.type` and
   `entry_point` are never read.** The host wrapper `Se` passes `extensionPath = extractedPath`,
   `pathSeparator: "/"`, and attaches `configuredCommand` (the raw pre-substitution command/args
   when they differ from the generated ones — display metadata). [source-verified] (P3, P15)

So "runtime resolution" for node/python/binary bundles is **whatever `mcp_config.command` says** —
typically `node` + `["${__dirname}/server/index.js"]`, `python`/`uv` + a script path, or a bare
executable path for binary bundles. The spec corroborates: `mcp_config` "defines how the
implementing app should execute the MCP server"; only `uv` (unsupported here) has host-managed
execution. [doc-verified]

### 3.6 user_config persistence (P16)

Non-sensitive values live in the CLI settings layers' `pluginConfigs[pluginKey].mcpServers[name]`
(`uSe` merges across active settings sources); **`sensitive: true` values are stored separately as
`pluginSecrets` in the state file** (`Gbt` splits by the schema's `sensitive` flag, stringifies,
and routes). The `/plugin → Configure` TUI collects them. [source-verified]

### 3.7 Launch: ordinary stdio MCP transport, safe env subset (P17)

The generated config is merged into the plugin MCP map and connected like any stdio server. The
CLI bundles the MCP SDK's `StdioClientTransport`: spawn is
`spawn(command, args ?? [], {env: {...getDefaultEnvironment(), ...serverParams.env}, stdio:
["pipe","pipe", stderr ?? "inherit"], shell: false, windowsHide: win32, cwd})`.
`getDefaultEnvironment` inherits ONLY:

- win32: `APPDATA, HOMEDRIVE, HOMEPATH, LOCALAPPDATA, PATH, PROCESSOR_ARCHITECTURE, SYSTEMDRIVE,
  SYSTEMROOT, TEMP, USERNAME, USERPROFILE, PROGRAMFILES`;
- posix: `HOME, LOGNAME, PATH, SHELL, TERM, USER`;

skipping values starting with `"()"` (exported-shell-function guard). **A bundle server does not
inherit the CLI's secrets (`ANTHROPIC_API_KEY`, OAuth tokens, …) unless the manifest explicitly
declares them in `mcp_config.env`.** [source-verified]

---

## 4. Native today: exactly where and how a bundle entry is refused

### 4.1 The canonical form (manifest string) — refused at JSON parse

Trace for `plugin.json` `{"mcpServers": "./bundle.mcpb"}` [code-verified]:

1. `additions()` — `server/plugin-contributions.ts:134-143` — a string entry becomes
   `{path: "./bundle.mcpb"}`; **there is no suffix check anywhere in the loader** (a case-insensitive
   `mcpb|dxt` grep over `server/`, `shared/`, `src/` hits only the unrelated `mcpBoxes` UI variable
   in `SettingsPanel.tsx:948,1936` — no format-aware code exists).
2. `scanMcpServers()` — `plugin-contributions.ts:711-736` — resolves the path through the same
   containment gates as any JSON addition (`lexicalTarget` 206-214, `realInside` 221-236) and
   calls `readJsonDocument(real, 'mcp', declared=true, errors)` (241-267).
3. `readJsonDocument` reads the ZIP bytes as UTF-8 and `JSON.parse` throws a SyntaxError on the
   `PK…` magic → `report(errors, 'mcp', "<path>: <parse error>")` (71-74) → **`log.warn` +
   a `PluginContributionError{kind:'mcp'}` in the plugin record; the server never enters the map**.
   The plugin's commands/agents/hooks/skills and any other MCP entries still load (per-type +
   per-plugin containment, `collect` 740-747). A URL entry fails the same way with ENOENT
   (the URL is resolved as a relative path).

**What the user sees: nothing in the UI.** The refusal is "loud" only in the server log and the
record's `errors` array — and that array has **no consumer on native**: `PluginContributions.errors`
(`server/providers/native/ports.ts:138-159`) is produced but never read by `native-session.ts`
(grep: the only `.errors` reads are hooks/skill validation). Contrast the claude provider: the CLI
reports bundle failures as `plugin_errors` on every `system/init` frame, the pump folds them
(`server/session-pump.ts:800-817, 1415-1432`) into `session.pluginErrors` and broadcasts, and the
SettingsPanel plugins tab renders them. So today native is **quieter than claude** for a broken
bundle, not louder. [code-verified] + [analysis]

### 4.2 Non-canonical shapes — refused at transport construction

If a bundle-ish entry arrives as an inline OBJECT (e.g. `{"type":"mcpb", …}` or a string value
inside a `.mcp.json` map — both invalid per the CLI schema, §2.4), it flows through
`mergeMcpServers` (opaque values, `plugin-contributions.ts:695-709`) →
`mergePluginMcpServers` (`native-session.ts:440-454`) → `composeMcpServers` (5020-5022, user map
wins) → `NativeMcpConnections.entryOf` (`native/mcp/connections.ts:682-706`), which coerces any
unknown shape to `{type:'stdio'}` with no command → the host transport port
(`native-host-adapters.ts:114-117` → `createMcpTransport`, `server/mcp-config.ts:631-648`) throws
**`command is required for stdio`** (637) → the connection record lands `status:'failed'` with that
error text (`connections.ts:838-845`), visible in the MCP status UI. [code-verified]

### 4.3 The claude provider contrast

`claude-provider.ts:947-968` injects enabled plugin dirs as `Options.plugins: [{type:'local',
path}]`; the CLI discovers and extracts bundles internally (§3) and owns the connections. CRW does
no bundle handling on that path — support is free, and failures surface via `plugin_errors` (§4.1).
[code-verified] for the injection; [analysis] for headless reachability of the MCPB loader — the
recovered load path carries no interactive-only gate (the `/plugin → Configure` string is UX text,
not a gate), but a live probe with a real `.mcpb` plugin on the claude provider was not run
([hypothesis] flag in §7).

---

## 5. What a native extraction subsystem needs

Integration premise: the output of extraction is just a stdio server config
(`{command, args, env}`), which feeds the **existing** two-map composition unchanged —
`mergePluginMcpServers` → `composeMcpServers` → `NativeMcpConnections`
(`native-session.ts:440-454, 2504, 5020-5022`). The natural home is the host loader
(`server/plugin-contributions.ts`) behind the existing `NativePluginPort`
(`ports.ts:169-171`), exactly where the parity note's host-side-loader discipline points; the
neutral core needs no change. [code-verified] + [analysis]

| # | Component | CLI reference (§3) | Repo integration point | Hard part |
|---|---|---|---|---|
| 1 | Bundle detection | `iD` suffix test on manifest `mcpServers` string entries | `additions()` / `scanMcpServers` (`plugin-contributions.ts:134-143, 711-736`): branch on `.mcpb`/`.dxt` BEFORE `readJsonDocument` | trivial; also fixes today's misleading JSON-parse error (§4.1) |
| 2 | Safe unzip + containment | hand-rolled central-directory reader + `inflateRawSync`; `ht` guards (512 MiB/file, 1 GiB total, 100k files, 50× ratio), `zXn` path rules, no symlink recreation, exec-bit preservation (`mode & 0o755`) | new host module; **no zip library in `package.json` today** — either port the CLI's ~200-line reader (zlib is builtin) or add `fflate`/`yauzl` | untrusted-archive surface: zip-slip, zip-bomb, Windows path normalization (`"..."` residual, §3.4), exec-bit policy. Must extract to a staging dir + rename (the repo's `publishObjectCore` discipline), never in place |
| 3 | Manifest parse/validate | `McpbManifestSchema` (§2.2) | **zod ^4.3.6 is already a dependency** (`package.json`); schema is small and fully recovered | keep the CLI's exact acceptance (dxt_version refine, enum without `uv`) or deliberately diverge and document |
| 4 | Cache + invalidation | `<plugin>/.mcpb-cache/<sha256-16>/`, metadata + mtime fence | same layout is available (plugin dir is host-owned via `MpStore`); or a state-dir cache keyed by digest | writing inside the marketplace clone dir interacts with `gitPull` updates (the CLI accepts this; a state-dir cache avoids it) [analysis] |
| 5 | Config generation | `R`: platform_overrides + `${__dirname}`/`${user_config.*}`/systemDirs substitution | pure function, ~60 lines; `extensionPath` = extracted dir | platform_overrides keying must be runtime (`process.platform`), not build-folded; array-value expansion rules (§2.3) |
| 6 | user_config collection + storage | needs-config status, `/plugin → Configure` TUI, `pluginConfigs` + `pluginSecrets` split | **no native equivalent exists** — needs a UI surface (Settings/plugins tab or a dialog), a per-plugin persisted store, and a sensitive-value path | the biggest net-new subsystem; bundles with required config must either get the UX or keep a loud refusal |
| 7 | URL download | axios GET, 120 s, 5 redirects, no allowlist | CRW's app-plugin **network broker** (`server/app-plugins/host/network-broker.ts`: HTTPS-only, host allowlist, pinned-IP) is the in-repo precedent | SSRF policy + consent decision; plugin manifests are untrusted input |
| 8 | Launch wiring | stdio transport, safe env subset | `createMcpTransport` (`mcp-config.ts:631-648`) — **two policy collisions**: (a) `ALLOWED_MCP_COMMANDS` (56-63) rejects any command whose basename isn't an interpreter — a binary-type bundle's executable path is refused even after extraction; (b) env is `{...process.env, ...target.env}` (644-646) — full host env, unlike the CLI's subset (§3.7) | decide: extend the allowlist for verified extracted bundles (scoped exemption) vs refuse binary-type; switch bundle launches to a CLI-parity env subset. Both are trust-policy changes, not plumbing |
| 9 | Error surface | `mcpb-download-failed` / `mcpb-invalid-manifest` / `mcpb-extract-failed` + needs-config | native contribution `errors` currently log-only (§4.1); wire them to the session-info/`pluginErrors` channel the claude path already uses (`session-pump.ts:1415-1432`) | small, but required for parity of *refusals* too |

Connection timing is not a blocker: extraction happens in the discovery pass
(`startCommandReload`, `native-session.ts:2492-2514`) before the connection set is composed; the
30 s handshake deadline (`shared/mcp-timeouts.ts:11`) applies to the spawn, not the extraction.
[code-verified] + [analysis]

---

## 6. Trust-model fit

**The "plugins-as-data" line is narrower than it reads.** The parity note's data-only rule refuses
*in-process host code* (hooks.json `modules`, `plugin-contributions.ts:665-667`). But a plugin's
`.mcp.json` **stdio server already executes plugin-supplied commands out-of-process** on native —
the parity e2e test drives a real plugin stdio server through a turn (parity note, Testing). The
command allowlist (`mcp-config.ts:56-63`) constrains the executable to interpreters
(node/npx/python/uv/…), yet `node <plugin>/server.js` runs plugin code. So MCPB is **not** the first
code-execution surface for plugin contributions; it adds three *new* surfaces on top:
[code-verified] + [analysis]

1. **Untrusted archive handling** (zip-slip/bomb, §3.4) — new input-processing surface, containable
   with the recovered guards + staging-write discipline.
2. **Remote download** (§3.3) — the CLI fetches any manifest URL with no allowlist; CRW's own
   app-plugin system deliberately does the opposite (network broker SSRF fence, CLAUDE.md "App
   Plugins"). A native loader should adopt the broker stance, not the CLI's. [analysis]
3. **Non-interpreter executables** (binary-type bundles) — a direct collision with the stdio
   command allowlist, whose stated purpose is "prevent arbitrary code execution"
   (`mcp-config.ts:52-55`). Exempting extracted bundles weakens that fence for plugin-supplied
   binaries; keeping it means binary-type bundles stay refused even with extraction. This is a
   product/security decision, not an implementation detail. [code-verified] + [analysis]

Two further deltas a parity-minded implementation must decide:

- **Env inheritance**: native MCP children get the full server process env
  (`mcp-config.ts:644-646`); CLI MCP children get the safe subset (§3.7). A bundle launched through
  the existing native path inherits more than it would under claude. [code-verified]
- **Consent/gating precedents**: the CLI ships env kill-switches
  (`CLAUDE_CODE_SKIP_PLUGIN_MCP_BUNDLES`, §3.1) and the SDK ships `skipMcpDiscovery`
  (`sdk.d.ts:5860-5873`); CRW's app-plugin system gates background code on explicit consent +
  permission escalation on update (CLAUDE.md). An MCPB capability should likewise be **opt-in**
  (config flag or per-plugin consent), with URL downloads and binary-type execution as separately
  gateable verbs. [analysis]

Signature verification is NOT a boundary the CLI provides (§2.2) — trust derives from the
marketplace/install channel, same as CRW's `mp-store` git-clone model. [source-verified] + [analysis]

---

## 7. Options, effort, recommendation

**(a) Full host-side extraction subsystem behind `NativePluginPort`** (§5 rows 1–9).
Feasibility: **proven by the recovered CLI recipe** — no runtime resolution, no dependency
provisioning, no native-code sandboxing needed; the output is an ordinary stdio config the existing
composition already consumes. Mechanical core (rows 1–5, 9): ZIP reader + guards + zod schema +
cache + generator + error surfacing — roughly 1–2 focused weeks including tests, given zod is
present and the CLI code is a line-by-line reference. The schedule risk is rows 6–8: the
user_config UX (net-new dialog + sensitive storage), and the three trust-policy decisions
(binary allowlist exemption, env subset, URL consent). A defensible first slice: **local-file
bundles, node/python types only, no required user_config, opt-in flag** — every excluded case keeps
a loud, bundle-specific refusal. [analysis] (effort is an estimate, not a measured fact)

**(b) Delegate extraction to the CLI binary.** Probed: there is **no extract-only subcommand** —
`claude mcp add-from-claude-desktop` is a Desktop-config importer (Mac/WSL only), not a bundle
tool (P18). The only delegation shape is "spawn a throwaway headless session with the plugin
enabled, let the CLI populate `<plugin>/.mcpb-cache/`, then read the extracted `manifest.json` and
generate the config ourselves" — which depends on an undocumented internal cache layout, pays a
full session spawn per bundle, drifts with CLI versions, and still needs our own generator +
launch policy (the cache stores extracted files + metadata, not the generated config). It also
breaks native's no-CLI premise for a subsystem that §3 shows is small. **Rejected.**
[source-verified] (no entry point) + [analysis] (cost/fragility)

**(c) Keep the refusal, make it honest.** Detect `.mcpb`/`.dxt` in `additions()` and report a
dedicated `mcpb` error kind naming the format ("MCPB bundles are not supported on the native
provider") instead of today's incidental JSON-parse failure (§4.1); surface contribution errors to
the UI at parity with claude's `plugin_errors`. Hours of work; removes the misleading diagnostic
and the silent-UI gap regardless of whether (a) ever lands. [analysis]

**Recommendation: (c) now; (a) only on demonstrated demand, opt-in gated, with the trust decisions
made explicitly first; (b) rejected.** The single hardest part of (a) is **not extraction** — it is
the user_config/sensitive-value UX plus the binary-execution and env-inheritance policy calls;
those are product/trust decisions that should precede any code. [analysis]

**Open items needing a live probe** (none block the recommendation):
- Claude-provider headless bundle load end-to-end (a real `.mcpb` plugin through CRW's claude
  provider) — confirms §4.3's reachability inference. [hypothesis]
- Whether `compatibility.platforms`/`runtimes` is enforced anywhere at load — no consumer found in
  the recovered flow (`R` ignores `compatibility`); absence-of-gate is verified only to the read
  range. [source-verified to range] + [hypothesis]
- The `"..."` Windows path residual (§3.4) — crafted-archive probe if (a) proceeds. [hypothesis]

---

## 8. Reproduction command index

All probes against `D:\codes\claude-react-web\node_modules\@anthropic-ai\claude-agent-sdk-win32-x64\claude.exe`
(2.1.311), `rg -a -o` unless noted. Minified names collide across chunks; identify by function body.

| # | Concern | Command |
|---|---|---|
| P1 | server/compatibility schema + module head | `rg -a -o '.{0,700}mcp_config:.{0,120}' claude.exe` (the `import{ge,Sn,…}from"…chunk-713fn1wp.js"; var m=gc({command:ge()…` hit) |
| P2 | user_config schema, manifest `k`, refine, signature `w`, chunk exports | `rg -a -o 'ec\(\["string","number","boolean".{0,700}'`; `rg -a -o '.{0,100}privacy_policies:fr\(ge\(\)\).optional\(\).{0,500}'` |
| P3 | config generator `R` full body | `rg -a -o 'async function R\(t\)\{let\{manifest:i,extensionPath:n.{0,1500}'` |
| P4 | ZIP limits, `zXn`/`pF` path guards, `ht` validator, `net`, reader `Mt` head, zlib import | `rg -a -o '.{0,2400}MAX_FILE_SIZE:536870912.{0,2200}'`; `rg -a -o 'function pF\(e\)\{.{0,200}'`; byte-exact regex: `rg -a -o 'function zXn\(e\)\{.{0,130}' \| head -1 \| od -c` |
| P5 | loader `oet` flow, download `$t`, writer `Dt`, cache writer `je` | `rg -a -o '.{0,600}Extracting MCPB archive.{0,600}'`; `rg -a -o '.{0,1400}Extraction complete.{0,60}'` |
| P6 | cache schema `Ft`, `iD`/`Ve`/`K3s`/`Je`, needs-config flow | `rg -a -o '.{0,150}extractedPath.{0,150}'` |
| P7 | plugin MCPB path/URL schema `Zt` | `rg -a -o '.{0,300}Path to MCPB file relative to plugin root.{0,300}'` |
| P8 | `.mcp.json` server union `Wee`/`Xr`; manifest mcpServers union | `rg -a -o 'Wee=p\(\(\)=>.{0,700}'`; `rg -a -o 'Zit=p\(\(\)=>.{0,200}'`; `rg -a -o '.{0,250}Array of MCP server configurations.{0,250}'` |
| P9 | plugin MCPB entry loader `ROn` (error classes, needs-config, server naming) | `rg -a -o 'async function ROn\(e,n,r,s,h,y\)\{.{0,1200}'` |
| P10 | skip env gates | `rg -a -o 'CLAUDE_CODE_SKIP_PLUGIN_MCP_BUNDLES.{0,120}'`; `rg -a -o '.{0,100}Skipping MCPB source.{0,160}'` |
| P11 | cache invalidation `Rt` + loader head | `rg -a -o '.{0,700}Loading MCPB from source.{0,100}'` |
| P12 | no-install-step plugin integrity text | `rg -a -o '.{0,100}(npm install\|uv sync\|pip install\|node_modules).{0,100}' \| rg -a -i 'mcpb\|bundle\|extract'` |
| P13 | Unix-mode reader `dpn`; chmod mask | `rg -a -o 'function dpn\(e\)\{.{0,800}'`; `rg -a -o 'ret=[0-9o]+[,;].{0,60}'` (`ret=493` = 0o755) |
| P14 | (writer body — same P5 window; `y&73` exec test, `Tt` chmod, text-ext list) | see P5 |
| P15 | host wrapper `Se` (systemDirs, pathSeparator, configuredCommand) | `rg -a -o 'async function Se\(e,r,n=\{\}\)\{.{0,600}'` |
| P16 | user_config persistence `_Re`/`Gbt`/`uSe`/`x7` | `rg -a -o 'function _Re\(.{0,120}'`; `rg -a -o 'function Gbt\(e,n,r,s,a,f\)\{.{0,400}'`; `rg -a -o 'function uSe\(.{0,200}'`; `rg -a -o 'function x7\(e,r\)\{.{0,700}'` |
| P17 | stdio spawn env merge + default-env subset | `rg -a -o '.{0,160}_serverParams\.env.{0,220}'`; `rg -a -o '.{0,300}"LOGNAME".{0,200}'` (the `Or`/`Wi` platform lists + `Xt`/`Ao`) |
| P18 | no extract-only subcommand | `rg -a -o '.{0,80}add-from-claude-desktop.{0,160}'`; `rg -a -o '"(mcpb\|dxt)"[,:].{0,100}'` (only telemetry hits) |
| P19 | version constant | `rg -a -o 'CLAUDE_CODE_VERSION:\{.{0,300}'` |
| P20 | skipMcpDiscovery schema | `rg -a -o '.{0,400}does NOT read its \.mcp\.json or manifest mcpServers.{0,80}'` |

SDK/repo citations: `core-0bjz4v5z.mjs:49` (`Lm`/`Jm`), `sdk.mjs:154` (`bq`), `sdk.d.ts:5860-5873`
(`SdkPluginConfig`); `server/plugin-contributions.ts:71-74,134-143,206-236,241-267,665-667,695-736,740-747`;
`server/providers/native/native-session.ts:440-454,786,2492-2514,5020-5022`;
`server/providers/native/mcp/connections.ts:91-97,608-676,682-706,838-845`;
`server/providers/native/mcp/shared-record.ts:103-110,171-173`;
`server/mcp-config.ts:52-71,631-648`; `server/providers/native-host-adapters.ts:114-117`;
`server/providers/claude/claude-provider.ts:947-968`; `server/session-pump.ts:800-817,1415-1432`;
`server/providers/native/ports.ts:138-171`; `shared/mcp-timeouts.ts:11`; `server/claude-binary.ts:134-166`;
`package.json` (zod ^4.3.6; no zip library).

Official spec (fetched 2026-11-30, cross-validation only):
https://github.com/anthropics/mcpb — `README.md` (ZIP format, DXT rename, dependency bundling,
runtime guidance) and `MANIFEST.md` (spec 0.3 field reference, substitution variables, `uv` v0.4).