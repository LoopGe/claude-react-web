# Agent Note: i18n — the structured-output dialog

Status: implemented

## Problem

`StructuredPanel` was the largest remaining single file: 32 strings covering
the prompt/schema form, five permission-mode labels, the advanced fields, the
result footer and three run-error messages. Two module-level shapes could not
reach a hook: the `PERMISSION_MODES` label table and `errorMessage()`.

The dialog is app-level and session-agnostic (one-shot outputFormat run), so
neither `chat` nor any session namespace was a natural home.

## Decision

1. **A new `structured` namespace with dotted groups.** `dialog.title`,
   `prompt.*`, `schema.*`, `advanced.*`, `field.*`, `mode.*`, `result.*`,
   `run.*` and `error.*`. The dotted-key parity rule rejects single-segment
   keys, so every entry carries a group even when the group has one member.
2. **`PERMISSION_MODES` stores a key, not a label.**
   `{ value, key }` with `key: StructuredKey`; the option renders `t(m.key)`.
3. **`errorMessage` takes a `TFunction<'structured'>`.** The three subtype
   messages and the `schema must be a JSON object` throw are keyed; server
   `errors[]` entries are still joined verbatim as data.
4. **Shared verbs stay in `common`.** Close, Cancel and Copy reuse
   `action.close` / `action.cancel` / `action.copy`; the local `Copied` (no
   exclamation) is `result.copied` because `common.action.copiedConfirmation`
   is `Copied!`.

## Alternatives considered

- **Put the copy in `chat`.** Rejected: the dialog has no session, no WS, no
  persistence; it is an app-level utility surface.
- **Reuse `nav.shortcut.structuredOutput` for the title.** Rejected: that key
  lives in the shortcut vocabulary; a dialog title should be owned by the
  dialog.
- **Keep single-segment keys.** Rejected by the dictionary parity test: keys
  must be dotted so they can never be mistaken for English copy.

## Consequences

- Baseline tightens **314 → 282 strings / 72 → 71 files**; the file is at 0.
- The permission-mode labels keep their exact English wording (including the
  typographic apostrophe in `Don’t ask`), and `Show/Hide advanced options`
  uses two full keys so zh word order is free.
- The result meta line keeps its ` · ` separator in JSX and localizes
  `turns: {count}` / `cost: ${cost}` separately.
- Tests pin `/advanced options/`, the prompt placeholder and the `Run`
  button; all English values are unchanged.