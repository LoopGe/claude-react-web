# Agent Note: Windows ACL runner (S3)

Status: implemented

## Problem

S2 landed the process-sandbox seam but no enforcing backend. On Windows the
only in-box mechanism that confines file writes without a VM/container is a
restricted token (`WRITE_RESTRICTED`) whose restricting SIDs are granted write
ACEs on the workspace and a private temp directory. Git Bash/MSYS cannot run
under that token (S0), so the backend must execute **PowerShell** while Bash and
Monitor stay outside it.

## Decision

- Vendor DSH's `sandbox-windows-acl` + `win32-process` (MIT, see NOTICE.md)
  into `server/sandbox/windows-acl/`, stripped of Cordis/skill/control-pipe
  wiring. The runner stays a **separate process** so the tool's `killTree`
  reaps the whole tree; it inherits the tool's stdio pipes and mirrors the
  child's exit code (127 + `windows-acl-run:` means the runner itself failed).
- `provider.ts` builds the runner argv (never loads FFI in the host):
  `node|electron-as-node <runner> --workspace <canonical> --temp <root>
  --mode workspace-write -- <argv>`. The workspace is canonicalized
  (`realpathSync.native`, `\\?\` stripped) so the standing ACE/SID is stable
  across short/long spellings. Additional writable roots are deliberately not
  passed: the Windows process backend grants workspace + private temp only.
- Runner artifacts: `dist/sandbox-runner.mjs` (web) and
  `dist/desktop/sandbox-runner.mjs` (desktop, added to electron-builder files).
  The hidden `__sandbox-run` CLI subcommand remains a dev/fallback entry; the
  desktop spawn sets `ELECTRON_RUN_AS_NODE=1` because `process.execPath` is
  Electron there.
- Per-command private temp: the runner creates a random `dsh-*` child under the
  provider's temp root, grants it a unique SID, rewrites TMP/TEMP, and removes
  it on exit. This is a deliberate S3 simplification of the plan's
  per-session temp (the provider would otherwise need its own FFI grant
  lifecycle); workspace ACEs stay standing as the cross-session reuse cache.
- Tool gating is platform-aware (`ToolDef.sandboxed`): PowerShell is sandboxed;
  Bash and Monitor are NOT sandboxed on Windows (Git Bash cannot start under
  the token) and are sandboxed on POSIX through the S6 backends. The S0 facts
  are encoded here rather than re-discovered at runtime.
- `claude-react-web sandbox cleanup <dir>` revokes every ACE for the canonical
  workspace write SID via `revokeWorkspaceGrant`; it never touches other SIDs.

## Alternatives considered

- **Run the ACL code in a worker thread.** Rejected: the child must inherit the
  tool's stdio pipes; relaying them through a worker adds a second boundary and
  an interleaving problem for no gain.
- **Hidden CLI subcommand only.** Rejected: the desktop runs the server
  in-process in Electron main, where `process.execPath` is Electron and the
  CLI entry is not the app entry; a dedicated runner artifact next to
  `main.mjs` plus `ELECTRON_RUN_AS_NODE` is the portable path.
- **Sandbox Git Bash anyway.** Rejected by S0: MSYS fails at named-object
  creation under the write-restricted token (Low or not).
- **Provider-managed per-session temp grants.** Deferred: it needs the
  provider to link koffi and own grant lifecycles; the runner-owned
  per-command temp is sufficient to ship and keeps the host FFI-free.
- **Pass additional directories to the runner.** Rejected: the vendored runner
  accepts one workspace + temp; the file tools honor additional directories
  through F1.

## Consequences

With `sandbox: { "mode": "workspace-write" }`, Windows PowerShell commands run
confined (partial enforcement: hard links, unrestricted reads, AppContainer ACL
edges); outside/user-temp writes are denied; the workspace ACE is standing and
removable with `sandbox cleanup`; Bash/Monitor are unchanged. First tool use in
a large workspace pays the ACE propagation cost measured in S0 (~2.4s/5k files,
~9.8s/20k). The runner is `partial`, so the UI must say so (S5).

Verification (real machine): ACL runner e2e through the native session —
PowerShell inside write OK, outside write denied, Bash raw OK, runner tree
killed on tool timeout (child PID gone); provider argv unit tests; built
`dist/cli.mjs __sandbox-run`, tsx dev subcommand, desktop runner artifact build;
`sandbox cleanup` removed the canonical SID from `icacls`; 809-test regression
(bounded parallelism), typecheck, eslint, build, host-free/neutrality.

The TypeScript runner and its koffi FFI described here were later replaced by the standalone Rust executable; see [Rust Windows ACL sandbox runner](2026-12-23-rust-windows-acl-sandbox-runner.md).
