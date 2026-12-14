# Agent Note: App Plugin desired state and per-host materialization

Status: implemented

## Problem

Once web and desktop share one state root, `app-plugins/registry.json` and
`app-plugins/marketplaces.json` were whole-document last-writer stores, and
`plugin-store/` plus `marketplace-cache/` were mutable directories shared by
both processes. Each `AppPluginRecord` mixed:

- shared intent — installed version, `enabled`, source, granted permissions,
  `manifestHash`;
- host runtime — `runtimeState`, `lastError`, crash timestamps.

A host writing from its boot snapshot erased the other host's installs or
toggles. Merging the registry alone could not fix it: an `active` value from
one process is not the other process's state, and both hosts loaded the same
files from a mutable directory.

## Decision

### Three planes, not one registry

Borrowed from DSH (`docs/architecture.md`: desktop and CLI share product data
but keep packages, activation and lockfiles separate; profile package.json +
patches are the desired state; `packages/boot/plugin-manager` holds the
profile lock across package operations; `packages/boot/plugin-market` caches
Git content in lock-protected bare repositories):

1. **Shared desired state** — `<stateDir>/app-plugins/desired.json`.
   Install/remove/enable/disable/grants/pending-consent/marketplace sources and
   the one-time bundled-defaults set. Every mutation is a field-scoped patch
   applied to the freshly read document under `desired.json.lock`; a host
   disabling a plugin does not overwrite another host's concurrent grant.
   There is no tombstone: the file is a complete map and removal is an
   explicit op.
2. **Shared immutable artifacts** — `<stateDir>/app-plugins/artifacts/<id>/<version>/`.
   Published versions are read-only. `PluginStore.stage` serializes publishes
   with an in-process queue plus `<version>.lock`, and reuses an existing
   version after verifying its manifest hash instead of replacing it. An
   update writes a new version directory; each host keeps its own active
   pointer to one of them.
3. **Host-local materialization/runtime** — `hosts/<host>/registry.json`
   stores `installedVersion` (the pointer), source path, manifest/hash,
   `lastError`/crash timestamps. `runtimeState` stays in memory. Activation
   failure now changes only this host's state (`quarantined` + `lastError`);
   it never writes the shared `enabled` intent.

`AppPluginStore` remains the manager's `AppPluginRecord` view, but its
`load()` merges desired + this host's registry and its `upsert` splits writes:
intent fields become a desired patch, host facts become the host registry.
Runtime changes use `upsertHost`, which never touches desired.

### Reconciliation

- Boot: `AppPluginStore.load()` reads desired + the host registry;
  `AppPluginManager.initialize()` calls `syncDesired(true, true)`. Desired-only
  plugins (the desktop's first boot) are materialized from their source or
  pinned marketplace content; host-only records are dropped/deactivated.
- Poll: the existing 2 s settings timer calls `AppPluginManager.syncDesired()`.
  A desired revision change materializes/merges each entry and applies
  enabled/grants changes locally. A desired removal deactivates and removes
  the local pointer; the shared artifact is retained for the other host (GC is
  a later phase).
- Permission escalation: a pinned update that declares more permissions sets
  `pendingConsent` in desired and `permission-required` locally; the other
  host sees the same gate before activating. Materialization and revalidation
  also compare the manifest's declared permissions with the shared grant
  directly, so a legacy record without `pendingConsent` still gates. An
  activation crash is quarantined on that host only.

### Migration

`migrateAppPluginState` runs once before the stores are constructed:

- legacy `app-plugins/registry.json` → `desired.json` (pinned to the installed
  version + manifest hash, source mapped to builtin/local/marketplace) and
  `hosts/web/registry.json`;
- `plugin-store/` → `app-plugins/artifacts/` (version directories unchanged;
  copied records point at the new root);
- `default-installed.json` → `desired.defaultsHandled` (the marker is kept as
  a rolling-upgrade mirror);
- legacy marketplaces → desired sources; the legacy marketplace store stays in
  place until the marketplace phase;
- the legacy registry is archived as
  `hosts/web/registry.legacy.json`.

The legacy tree is adopted by the web host. A desktop host starts with an empty
registry and materializes desired on its first boot.

### Host operations, GC and rollback (phase 3)

- Every mutating public operation (`install`, `enable`, `disable`, `uninstall`,
  `setPermissions`, `putConfiguration`, `revalidatePlugin`, `syncDesired`) runs
  through an in-process `OperationQueue` and the host's
  `hosts/<host>/package-ops.lock`. A second process waits up to a bounded
  budget and gets 409 `another app plugin operation is in progress`; the
  pointer flip cannot race an uninstall or a concurrent install.
- A failed update host write restores the previous in-memory/host pointer
  (`persistInstalled`). The desired update is intentionally retained; a
  `reconcileRequested` flag forces the next `syncDesired` to retry it even
  when the desired revision is already in this store's cache.
- Linked plugins carry `version.manifestHash` and materialization writes the
  current hash back to desired, so a source change materialized on one host
  makes the other re-read the same directory.
- `collectAppPluginArtifacts` runs under `artifacts/.gc.lock` on boot and every
  6 hours. It keeps pinned desired versions and every live host's active
  pointer, keeps unreferenced versions for a 7-day grace, and removes the rest.
  Host liveness uses a 5-minute `lastSeenAt` heartbeat written by
  `AppPluginStore.heartbeat`; a registry older than 30 days is ignored. Windows
  in-use deletions are skipped and retried.

### Marketplaces: shared sources, shared bare cache, per-host checkouts (phase 4)

- `desired.json` is the shared marketplace list (URL/local path + subdir).
  `hosts/<host>/marketplaces.json` is the per-host parsed catalog; the old
  shared catalog is adopted by the web host on first read and archived by
  migration.
- One shared bare cache per `sha256(url + ref)` lives under
  `app-plugins/market-cache/<hash>.git`. Fetches are serialized by
  `<cache>.lock`; a host materializes
  `hosts/<host>/marketplace-checkouts/<id>/` by cloning the cache locally and
  checking out the exact commit. No working tree is shared.
- Add writes desired first, clones/parses, and rolls desired back on failure;
  remove drops desired, uninstalls dependent plugins and deletes the local
  checkout. The artifact GC also removes unreferenced bare caches after the
  grace.
- A marketplace install pins the checkout commit in the plugin's desired
  version; the other host resolves the same marketplace source, fetches that
  commit (by SHA when necessary) into its checkout, and installs the same
  content. A legacy working clone remains the web host's checkout; its shared
  bare cache is created lazily on refresh.

### Shared config/secrets/storage under locks (phase 5)

- `config.json`, `secrets/<id>.json`, and storage `global`/`workspace` scopes
  are shared by both hosts. Every write is a read-merge-write under
  `<file>.lock` (`server/app-plugins/json-file-lock.ts`: in-process queue +
  cross-process `acquireFileWriteLease`); only lock acquisition is retried.
  Reads cache by `mtimeMs:size` and reload when the other host wrote.
- Config merges only the incoming values into the CURRENT file, so two hosts
  editing different keys both survive. `changed` is computed against the
  effective config after the merge, so a no-op PUT still skips the runtime
  reload. Secrets merge per key; storage merges per key and enforces the
  quota against the merged document.
- The storage `cache` scope is host-local under
  `hosts/<host>/data/<id>/storage/cache.json`; `global`/`workspace` stay
  shared. The runtime pool receives the host id and passes the cache dir to
  `StorageService`.
- `deleteData` removes shared config/global/workspace, the shared secrets
  file and this host's cache. Another host's cache is its own concern.
- A plugin that caches a config value in its own module state at activation
  still needs to re-read through `ctx.config.get()` (which sees the fresh
  file); the host does not force a service reload for a remote config edit.

### Client status and cross-host refresh (phase 6)

- `AppPluginClientInfo` carries `host`, `desiredVersion` (pinned installs
  only), `pendingUpdate` (the desired pointer is not materialized here yet)
  and the shared `pendingConsent` version/permissions. Runtime state and the
  installed pointer are host-local, so the UI names the host that produced
  them.
- The Plugin Center header says which host the statuses come from; a card
  and the detail Source section show a pending version; the permission
  reason names the version waiting for consent.
- App-plugin snapshot/state/contributions events publish the payload-free
  `settings-changed('app-plugins')` tag. REST-backed panels (the marketplace
  catalog) refetch when either host changes desired; widget events are
  excluded because they are stream data, not settings.

## Alternatives considered

**Merge the registry with `sharedAcrossProcesses`.** It still shares mutable
plugin directories and clone caches, and merging `runtimeState` corrupts the
manager's view of which process actually loaded the code. Rejected.

**Lock-only shared registry.** Serializes JSON writes but not install/update/
uninstall or Git working-tree operations. Rejected.

**Full per-host isolation (DSH's exact desktop/CLI split).** Safest, but the
user would install and enable each plugin twice; this fails the consistency
requirement. The split adopted here keeps one shared intent across hosts.

**Share a mutable plugin-store.** An update or GC on one host can replace or
delete files the other host has loaded (Windows also blocks the rename).
Rejected in favour of immutable version directories + per-host pointers.

## Consequences

- One immutable artifact is shared by both hosts; updates and uninstalls do not
  duplicate disk for the same version. Per-host pointers allow one host to stay
  on the old version while the other updates.
- A crash/quarantine is host-local; the global Enabled switch is untouched.
  The user can Retry on that host or Disable globally.
- Desired writes are field-scoped, so a disable and a grant on different hosts
  both survive. Same-field concurrent edits remain last-writer.
- Uninstall drops this host's pointer; the shared artifact is collected by
  the 6-hour/boot GC only after every live host stops referencing it and the
  7-day grace passes. The other host may still be running it. The same sweep
  removes unreferenced marketplace bare caches.
- Re-publishing the same id/version with different manifest content is refused
  (the published directory is immutable); bump the version, or use a
  dev-linked install for a directory that changes under the same version.
- Marketplace catalogs and checkouts are per host; only the bare object cache
  is shared, and fetches are locked. A marketplace install is pinned to the
  checkout commit, so hosts install the same content.
- Config, secrets and storage are shared read-modify-write under a file lease;
  a same-key concurrent edit remains last-writer.
- Both hosts must run this version. An older host writing the legacy
  `registry.json` is ignored by the new code.

## Testing

- `server/app-plugins/desired-store.test.ts`: field-scoped patches from two
  store instances preserve each other's fields; pending-consent clear; remove
  and defaults; one-shot initial write.
- `server/app-plugins/app-plugin-split.test.ts`: web install → desktop
  materialization from desired; per-host pointers; disable/uninstall
  propagation; a web activation crash stays host-local; legacy migration into
  desired + hosts/web + artifacts, re-run no-op.
- Existing suites updated: `plugin-store.test.ts` (immutable publish/reuse),
  `app-plugin-manager.test.ts` (host registry source), marketplace install
  paths, runtime activation now quarantines instead of globally disabling.
- `server/app-plugins/operation-queue.test.ts`: serial order and rejection
  recovery.
- `server/app-plugins/artifact-gc.test.ts`: pinned/host/young retention,
  stale-host release, empty-id cleanup, corrupt-desired no-op, heartbeat,
  shared marketplace-cache sweep.
- `server/app-plugins/marketplace-cache.test.ts`: one bare cache -> independent
  web/desktop checkouts; pinned commit fetched by SHA.
- `server/app-plugins/marketplace-desired.test.ts`: desired local marketplace
  materialized on both hosts and removed; builtin exemption.
- `server/app-plugins/marketplace-ops.test.ts` / `marketplace-install.test.ts`:
  add persists desired; an installed marketplace plugin pins its checkout
  commit.
- `server/app-plugins/configuration-store.test.ts`,
  `secrets-service.test.ts`, `storage-service.test.ts`: cross-instance merge,
  concurrent writes, revision reload, cache-scope isolation and quotas.
- `app-plugin-manager.test.ts`: deleteData clears shared data/secrets and the
  host cache.
- `app-plugin-manager.test.ts`: failed host write restores the pointer and the
  next reconcile retries from desired; client info carries host, desired
  version and the pending-consent version.
- `server/app-plugin-settings-bridge.test.ts`: snapshot/state/contributions
  events publish `app-plugins`, widget events do not.
- `PluginCenterPage.status.test.tsx`: host label, pending version on the card
  and source section, consent reason names the version.
- `AppPluginMarketplaceSection.test.tsx`: an `app-plugins` settings change
  refetches the catalog list.
- `npm run typecheck`, app-plugin vitest, builds, changed-file eslint,
  `verify:agent-notes`.