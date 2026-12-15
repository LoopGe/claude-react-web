# Agent Note: Ask-aware sandbox with one-shot escalation

Status: implemented

## Problem

Under the default `workspace-write` process sandbox, Always ask (`default`)
treated every shell command and file mutation as an unconditional consent gate,
even when the call was already confined to the workspace, while the sandbox's
own boundary was invisible to the permission broker. That made Always ask
noisier than intended on confined work and gave a model denied by the sandbox
no sanctioned way to ask the user for one exact exception: the old system-prompt
rule ("a denied command must not be retried unconfined") left the model stuck
or tempted to route around the refusal. The read-only fast path already
auto-approved read-only tools under Always ask, but mutating sandbox-aware
operations had no equivalent.

## Decision

- **Ask-aware broker branch.** When the permission mode is Always ask
  (`default`) and `sandbox.mode` is `workspace-write`, the broker's new branch
  runs after the read-only fast path and before the acceptEdits/bypass/dontAsk/
  auto branches. Shell calls whose boundary is `process` auto-allow confined
  (input sanitized) when an enforcing backend is available; file mutations whose
  boundary is `write-fence` (`Write`/`Edit`/`NotebookEdit`) auto-allow
  non-sensitive targets inside the live cwd/additional writable roots after the
  F1 realpath check. Sensitivity is decided on the canonical real target
  returned by that check, so a non-sensitive lexical alias (symlink/junction,
  e.g. `notes/config` → `.git/config`) to a sensitive path still takes the
  normal prompt. An
  out-of-fence file mutation is denied with the sandbox marker plus a one-shot
  escalation hint instead of a prompt. Calls with boundary `none` keep the
  normal prompt.
- **DSH-aligned transient fields.** Escalation is requested by two transient
  tool-input fields, `sandbox_permissions: "danger-full-access"` and a
  non-empty `justification`, advertised in the tool schema
  (`withSandboxEscalationSchema`) only for sandboxable tools. This follows DSH's
  separation of sandbox policy from approval policy; `danger-full-access` is an
  escalation-only target,
  not a configurable `SandboxMode` (`config.sandbox.mode` stays
  `off | workspace-write`). These fields are engine control fields only for
  escalation-capable tools (boundary `process` or `write-fence`, conveyed to
  the broker as `sandboxBoundary`): for them the broker parses and validates
  the pairing once (`shared/sandbox-escalation.ts`), rejects malformed fields
  as a model-correctable deny without a pending, and strips both fields from
  every allow path. On other tools (boundary `none`) same-named inputs are
  ordinary tool input and pass through untouched.
- **One-shot, broker-approved escalation.** A valid escalation creates a normal
  permission pending carrying `sandboxEscalation: { requestedMode, justification }`
  and `suppressAlwaysAllowRule: true`. The dialog shows the reason and a
  one-time notice; approving returns a `SandboxEscalationGrant` with no
  persisted permission rule (even if the client asks for session persistence),
  and the native loop passes it only through `ToolContext.sandboxEscalation`
  (execution context, never input). For a process tool the call runs without
  `ToolContext.sandbox`; for a file tool the path fence is widened for that
  call only. The next call re-resolves the sandbox normally.
- **Why F1 file-fence escalation is broker-approved one-shot.** The file
  tools' realpath fence is userspace, not OS-enforced; auto-widening it for a
  model-supplied flag would let the model write anywhere without user consent.
  Routing it through the same pending/grant path as process shell escalation
  keeps one approval mechanism, one sanitized input path, and one execution-only
  grant, while preserving the `suppressAlwaysAllowRule` guarantee that the
  exception is exact and never session-wide.
- **Backend unavailable fails closed for process-boundary shell calls.** When
  the configured `workspace-write` sandbox has no usable backend, the broker
  denies a `process`-boundary shell call (`SANDBOX_UNAVAILABLE`) before
  pending/escalation handling, even when the call carries valid escalation
  fields. Prompting to approve an unconfined shell run would turn a broken
  sandbox into a one-click bypass of the mode the user configured; instead the
  user must fix the host backend, switch the sandbox off, or use
  bypassPermissions explicitly. The host's system prompt states the same. The
  F1 userspace file fence is independent of the process backend: when no
  backend is available, non-sensitive in-workspace `Write`/`Edit`/`NotebookEdit`
  still auto-allow, and an out-of-fence file mutation with a valid escalation
  request still opens a broker-approved one-shot pending.
- **Relationship to the read-only fast path.** The Always-ask read-only
  allowlist stays first and unchanged and never depends on sandbox facts. A
  read-only tool is not escalation-capable (boundary `none`), so same-named
  inputs are ordinary input and pass through untouched, and it receives no
  grant, because reads are not approval gates and cannot be escalated.
- **Non-Ask modes unchanged.** `auto`, `acceptEdits`, `bypassPermissions`,
  `dontAsk` and `sandbox.mode = off` keep their previous behavior. On
  escalation-capable tools, meaningful escalation fields presented there are
  denied before their auto-allow branches (the bypass early-return path in
  `native-session.ts` rejects meaningful fields and strips blank ones on
  capable tools), while early allow paths (the memory-root exemption and hook
  allows) strip control fields without granting escalation; same-named inputs
  on non-capable tools pass through untouched. The old "denied command must not
  be retried unconfined" rule remains true for those modes.

## Alternatives considered

- **Prompt normally for every out-of-workspace mutation instead of deny + hint.**
  Rejected: the model needs a structured way to explain why an exact operation
  must leave the sandbox; deny + hint + fields makes the retry explicit and
  bundles the justification into the approval dialog.
- **Let the model pass a flag that directly widens the fence / skips
  confinement.** Rejected: model input must never grant execution privileges;
  the grant has to come from a broker decision after user approval and travel
  only through the execution context.
- **Offer "Allow for session" for an escalation.** Rejected: the session rule
  would grant more than this exact operation, breaking the one-shot contract
  (`suppressAlwaysAllowRule: true`); the escalation is deliberately not
  persisted.
- **Prompt the user to approve a process-boundary shell escalation when the
  backend is unavailable.** Rejected: fail-closed is the sandbox contract for
  shell confinement; a host without an enforcing process backend must not
  present an unconfined shell approval as an ordinary choice. (The F1 file
  fence does not depend on that backend, so it keeps its one-shot file
  escalation pending.)
- **Make `danger-full-access` a fourth configurable sandbox mode.**
  Rejected: that would let users (or a config typo) globally disable the
  boundary and collapse the difference between a standing policy and a single
  approved exception. Keeping it escalation-only preserves the two-mode config.
- **Trust shell stderr/exit codes to detect sandbox denial and auto-escalate.**
  Deferred: OS-level denials surface as ordinary command output and are not
  structurally marked; the schema plus system-prompt guidance lets the model
  ask, and a later structured denial marker could tighten the loop.

## Consequences

- Under Always ask + workspace-write, confined shell calls and non-sensitive
  in-workspace file mutations run without a dialog; the dialog appears for
  sensitive paths, out-of-fence file mutations with escalation, and
  non-sandboxable tools. The permission dialog has a distinct `role="note"`
  `.perm-escalation` notice with the model's justification and the one-shot
  note; "Allow for session" stays hidden.
- Tradeoffs knowingly accepted:
  - Shell OS denials are not structurally marked, so the model must recognize
    the failure from output and choose to retry with the advertised fields;
    nothing forces or automatically parses the denial.
  - The sandbox still covers file writes only; network, reads, process
    visibility and MCP server processes remain outside the boundary, so a
    confined shell call is not a network or read gate.
  - `auto` mode is unchanged: it does not get sandbox-aware auto-allow or the
    escalation affordance.
  - Out-of-workspace `Edit` still requires a prior read observation, and
    `Read` has no escalation (reads are not fenced by the process sandbox and
    the read-only fast path never grants escalation), so `Write` is the
    reachable path for creating new files outside the workspace; `Edit` only
    works on a target already observed in session state.
- Verification: `shared/sandbox-escalation.test.ts` (parse/helpers/schema),
  `server/permission-broker.test.ts` Ask-aware sandbox suite (auto-allow,
  fence denial/hint, escalation pending/grants, malformed fields, backend
  unavailable, non-Ask rejection, sanitized inputs), loop/native-session grant
  propagation tests, file-tool and path-fence tests, and the PermissionDialog
  UI tests for the escalation notice and i18n keys. Related:
  [read-only fast path](../feature/2026-12-15-ask-mode-readonly-fast-path.md),
  [native sandbox seam](2026-12-14-native-sandbox-seam.md),
  [sandbox default on](../feature/2026-12-15-sandbox-default-workspace-write.md),
  [file tool realpath fence](../bug-fix/2026-12-14-file-tool-realpath-fence.md).
