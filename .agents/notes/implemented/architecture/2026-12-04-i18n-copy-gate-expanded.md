# Agent Note: i18n copy gate — .ts and runtime-string coverage

Status: implemented

## Problem

The P0 copy gate counted only static JSX text, copy-named JSX attributes and
literal object properties, and only in `.tsx`. That kept the ratchet honest for
the surfaces it saw, but an inventory of the remaining work found the gate was
blind to roughly as much copy as it measured:

1. **Runtime strings.** toasts, `setError` fallbacks, notification titles/bodies
   and label helpers passed copy as call arguments. `SettingsPanel.tsx`,
   `SessionList.tsx` and the tool views had reached a static count of 0 while
   still rendering English at runtime.
2. **`.ts` modules.** Status labels (`utils/session-status.ts`), plugin status
   copy (`utils/app-plugin-status.ts`), slash-command descriptions
   (`local-commands.ts`) and shortcut descriptions live outside `.tsx`.
3. **Rendered expressions.** Template literals, ternary branches and local
   variables (`const statusText = isResuming ? 'Resuming…' : 'Live'`) bypassed
   the literal-only rules even inside a migrated component.
4. **Non-camelCase names.** lower-case `message`/`body`/`text`/`summary`/
   `heading` props, default parameter values (`cancelLabel = 'Cancel'`) and
   SCREAMING_SNAKE label maps (`KIND_LABEL`, `SERVER_LABELS`) were not in the
   copy vocabulary.

At the old rules the checked-in baseline was 1434 strings / 130 files. The
expanded scan measures 2402 / 198 on the same tree.

## Decision

Keep one script and one ratchet; widen what it calls copy:

- **Scan `.ts` as well as `.tsx`** (test files, `.d.ts`, test utilities and the
  i18n runtime stay skipped). Parse with the matching ScriptKind.
- **One name vocabulary** for attributes, object properties, variable
  declarations, function returns and parameter defaults. `isCopyName` now
  covers the existing camelCase suffixes plus exact lower-case
  `message`/`body`/`text`/`summary`/`heading`, and `SCREAMING_SNAKE`
  `_LABEL(S)`/`_TEXT(S)`/… tables.
- **Count rendered expressions in copy-named positions**: string and
  no-substitution template literals, template substitutions, conditional
  branches, `+` concatenation and `||`/`??` fallbacks. A dynamic identifier
  (`<span>{status}</span>`) still does not count; the string must be visible
  at the call site.
- **Count known runtime sinks**: `toast.error/success/info/warning` and
  `toast.show` (the message argument, not the kind), `alert`/`confirm`/`prompt`,
  the `setError`/`setErr`/`setNotice`/`setMessage`/`setBulkProgress`/
  `setJsonError` setters, `notify`, `refuse`, `runOp`, `askThenRun`,
  `commitWithRollback`, `checkbox`, `label`, `tooltip`, and the
  `new Notification(...)` title. `COPY_CALL` is the extension point for new
  UI sinks.
- **Exclude code-shaped values, not prose**: JSON/shell examples, URLs, paths,
  `Tool(pattern)`-style grammar, `Ctrl+K` chords, single keycaps, product
  names and dictionary keys held in label maps. Internal diagnostics stay out
  via the `session-store/` and `client-debug/` skips; the deliberate
  non-copy constant modules (`settings-copy.ts`, `setup-copy.ts`) stay
  skipped.
- Regenerate the baseline once. The ratchet itself is unchanged: per-file
  counts only go down, and `--update` is still the only way to raise one.

## Alternatives considered

- **Scan every string literal in `src/`.** Rejected: parser errors, CSS,
  storage keys, routes and state-machine tokens would swamp the baseline and
  make "migrate to 0" mean deleting diagnostics. The gate should count copy
  the UI renders, not every quoted character.
- **Keep `.tsx`-only and add a second runtime-string gate.** Rejected: two
  inventories drift, and the first one would still report 0 for files with
  English toasts. One file/one count is what makes the ratchet reviewable.
- **Treat all dynamic expressions as copy.** Rejected: `<span>{status}</span>`
  and `<div className={…}>` are data and styling, not copy. Counting only
  copy-named positions keeps the signal actionable.
- **Count thrown `new Error(...)` messages.** Deferred: developer errors,
  server prose and transport text share the constructor. A later pass can add
  a custom UI-error class or a dedicated sink instead of widening `Error`.

## Consequences

- The baseline jump is intentional and isolated to one `--update` diff. Files
  that previously read 0 now expose their real remainder: `SettingsPanel`
  14, `SessionList` 11, `ToolCard` 14, `UsagePanel` 39, `AppearancePanel` 31,
  `ResetConfigDialog` 29, `ToastHost` 4, and the newly counted `.ts`
  modules (142 strings across 34 files).
- "Migrated to 0" now means no copy in static JSX, rendered expressions,
  copy-named data or known runtime sinks. A file cannot reach 0 while it still
  ships English toasts.
- Remaining out of scope is explicit in the script header: thrown/custom
  `Error` messages, text stored in data-shaped fields with non-copy names, and
  fully dynamic identifiers. New UI surfaces extend `COPY_CALL`/`isCopyName`
  rather than loosening the literal rules.
- `scripts/verify-i18n-copy.test.ts` grows to 16 cases covering `.ts` tables,
  returns, toast sinks, template/conditional rendering, defaults, lower-case
  properties, label maps, code-shaped exclusions, skip paths and the
  dictionary-import rule for `.ts`.
