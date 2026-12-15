# Agent Note: POSIX sandbox backends (S6)

Status: implemented

## Problem

S2/S3 gave the native process sandbox a host seam and a Windows ACL runner, but
Linux and macOS had no backend. Selecting `workspace-write` on those platforms
therefore failed closed for every confined Bash/Monitor call, so the default
could not be considered for a flip until the same file-effect boundary existed
on POSIX hosts.

## Decision

Add three provider implementations under `server/sandbox/` and select one per
platform in `server/sandbox/local.ts`:

- **Linux — bwrap first (`bwrap.ts`)**: probe `bwrap` with the read-only base
  profile around `true`; when usable, confine with
  `bwrap --ro-bind / / --dev /dev --unshare-pid --proc /proc --die-with-parent
  --tmpfs /tmp --bind <root> <root>... -- <argv>`. The workspace and explicit
  additional writable roots are canonicalized and deduped; `/tmp` is a fresh
  process-private tmpfs. Enforcement is `full`; denials speak
  `read-only file system`; `bwrap: ` is the runner-failure signature.
- **Linux — Landlock fallback (`landlock.ts`)**: when the bwrap probe fails,
  resolve the prebuilt `landlock-run` launcher from the optional
  `@deepseek-ai/node-addon-system-linux-{x64,arm64}` packages (BSD-3-Clause,
  shipped as native optional dependencies; esbuild never bundles it). The
  launcher sets `no_new_privs`, installs a Landlock allow-list ruleset on itself
  and execs the command, so the restriction is inherited by descendants. Grants
  are `--ro / --rw /dev/null --rw /tmp --rw <workspace> --rw <extras>`. Its
  `--probe` report selects `full` or `partial` enforcement; denials speak
  `permission denied`; launcher failure is exit 125 plus `landlock-run: `.
- **macOS — Seatbelt (`seatbelt.ts`)**: probe `sandbox-exec`, then confine with
  `sandbox-exec -p <SBPL> -- <argv>`. The profile is allow-default with
  `(deny file-write*)` and allows only `/dev/null` plus `(subpath ...)` grants
  for the canonical workspace, explicit additional directories, `/tmp` and
  `os.tmpdir()` (canonicalized because Seatbelt matches resolved paths).
  Enforcement is `full`; denials speak `operation not permitted`;
  `sandbox-exec: ` is the runner-failure signature.
- **Selection (`local.ts`)**: Windows delegates to the unchanged ACL provider;
  Linux probes bwrap then Landlock; macOS probes Seatbelt; unsupported
  platforms and failed probes return `undefined`, which keeps the S2 fail-closed
  behavior (`SANDBOX_UNAVAILABLE`, command never spawned). The production
  `createLocalSandboxProvider()` caches the selection for the process lifetime;
  `selectLocalSandboxProvider(options)` exposes probe/path/platform injection
  for tests.
- **Root validation (`roots.ts`)**: explicit additional writable roots must
  exist and be directories; they are canonicalized and deduped before profile
  generation. A bad extra root rejects `confine()` before any child spawns.
  Windows process confinement still ignores extra roots.
- **Desktop packaging**: `desktop/electron-builder.yml` unpacks the Linux
  platform packages from `app.asar` and `resolveLandlockLauncher()` rewrites an
  `app.asar` path to its `app.asar.unpacked` twin so the launcher can be spawned
  from the real filesystem.

The native core is untouched: it still reaches the sandbox only through
`NativeSandboxPort`, and `host-free.test.ts` / `neutrality.test.ts` remain the
boundary pins. S6 landed while the default was still `off`; D1 later flipped
the built-in default to `workspace-write`
([sandbox default on](../feature/2026-12-15-sandbox-default-workspace-write.md))
once the POSIX backends existed.

## Alternatives considered

- **Use only bwrap on Linux.** Rejected: bwrap needs unprivileged user namespaces
  (or setuid packaging) and is frequently unavailable in containers/hardened
  hosts; Landlock is an independent syscall family with no mount privileges.
- **Use only Landlock on Linux.** Rejected: older kernels report partial ABI
  coverage (the WSL2 6.6 kernel here probes `partial`), and bwrap's mount
  profile is the closest match to the workspace-write vocabulary when usable.
- **Implement a Landlock launcher in Node via koffi.** Rejected: koffi is an
  optional dependency and would require raw `landlock_*` syscalls, `execvp`/
  stdio/signal preservation, and our own ABI negotiation; the published static
  launcher is already contract-tested and fail-closed.
- **Depend on `@deepseek-ai/node-addon-system` (the JS entry) instead of the
  Linux platform packages.** Rejected: the entry's macOS optional package would
  install an unrelated `system.node` flock addon on macOS; depending directly on
  the two Linux packages keeps installs platform-matched.
- **Skip probing on macOS because Seatbelt is the sole candidate (DSH's
  choice).** Rejected: this repo has no runner-failure classifier yet (S4 is
  deferred), so probing lets `SessionInfo.sandbox` report the unavailable reason
  instead of claiming Seatbelt/full and later failing inside spawn.
- **Grant the host `/tmp` under bwrap, as Landlock/Seatbelt do.** Rejected:
  bwrap's profile deliberately mounts a fresh tmpfs so two commands cannot pass
  files through host temp; the difference is documented in the manual.

## Consequences

Linux and macOS `workspace-write` now provide a real OS file-write boundary for
Bash and Monitor; bwrap/Seatbelt grant additional directories, while the
Windows ACL backend keeps its partial-enforcement limits and extra-root gap.
Temp semantics differ by backend: bwrap's `/tmp` is ephemeral and private,
Landlock allows the host `/tmp`, and Seatbelt allows `/tmp` plus the per-user
temp directory. Older Landlock kernels report `partial` honestly. Seatbelt
relies on macOS's deprecated-but-shipped `sandbox-exec`; a missing or refusing
executable fails the probe and the backend is unavailable.

The Linux fallback adds two Linux-only optional dependencies (prebuilt
executables, unpacked from asar for desktop); when they are skipped or the
architecture is unsupported, bwrap is still probed and the host fails closed if
neither backend is usable.

Verification: cross-platform unit tests cover profile args, root validation,
Landlock probe parsing/package resolution, runner dialects and platform-chain
selection; POSIX-only tests execute fake probe scripts. `posix.e2e.test.ts`
runs real confinement for bwrap, Landlock and Seatbelt when the host backend is
available and skips otherwise. Linux path verified in WSL Ubuntu with real
`bwrap` (full) and the real `landlock-run` launcher (partial on WSL2 kernel
6.6); macOS Seatbelt could not be executed on this Windows host and is covered
by unit tests plus the auto-skipping e2e test. Related:
[the native sandbox seam](2026-12-14-native-sandbox-seam.md),
[the Windows ACL runner](2026-12-14-windows-acl-runner.md).