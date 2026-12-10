# Agent Note: Desktop installers ship the bundled App Plugin marketplace

Status: implemented

## Problem

The packaged desktop app showed an empty Discover tab ("No marketplaces
added.") and never auto-installed the default bundled plugins, while the web
/ CLI host seeded the built-in "Claude React Web Plugins" marketplace on
first launch. `seedBuiltinMarketplace` resolves the bundled dir by walking
candidates from the module dir — `dist/plugins` beside `dist/cli.mjs`, or
`<repo>/plugins` two levels up under `tsx` dev. The desktop asar shipped only
`dist/desktop/{main.mjs,preload.cjs}` + `dist/client`, so from
`dist/desktop/main.mjs` neither candidate existed: boot logged
"bundled app plugins marketplace not found; skipping built-in seed" and the
store stayed empty. Dev runs of the desktop host (`electron .` from a
checkout) hit the repo-root candidate, which is why the gap only appeared in
installed builds.

## Decision

One filtered marketplace copy (`scripts/copy-plugins.mjs`, moved verbatim out
of `build.mjs`) is produced at `dist/plugins` by BOTH `build.mjs` and
`desktop/build.mjs`; `electron-builder.yml` `files` ships it into the asar and
`resolvePluginsDirFrom` gains the middle candidate
(`dist/desktop/main.mjs` → `../plugins` → `dist/plugins`). `asarUnpack`
includes `dist/plugins/**`: plugin service entries load through a dynamic
`import()` of a cache-busted `file:` URL (`app-plugins/runtime-v2/runner`),
which Node's ESM loader resolves outside Electron's asar fs patch, and
built-in-marketplace installs dev-link into this very dir, so plugin code
executes from exactly here at runtime — same "must be real files" family as
the koffi / node-pty unpacks, different loader.

## Alternatives considered

- **A second copy at `dist/desktop/plugins`** (hits the resolver's first
  candidate, zero runtime change). Rejected: `package.json` `files: ["dist"]`
  publishes everything under `dist`, so the npm tarball would carry the
  ~1.1 MB filtered marketplace twice, and one source feeding two outputs is
  drift bait.
- **Running `build:server` inside `desktop:package`** so `dist/plugins`
  exists at packaging time. Rejected: makes desktop CI build the whole CLI
  bundle (cli.mjs + daemon.mjs) just to obtain a directory copy.
- **`extraResources` remap to the asar root / `resources/`**. Rejected: needs
  a fourth walk-up candidate out of the asar and moves plugin code outside
  the asar's versioning story, buying nothing over `asarUnpack`.

## Consequences

`desktop/build.mjs` now writes `dist/plugins`, a dir `build.mjs` also owns.
Both write byte-identical content through the one helper, so the overlap is
idempotent rather than a conflict; the helper's rmSync-first keeps stale
files out of both the tarball and the asar.
