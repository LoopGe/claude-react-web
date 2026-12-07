# Agent Note: i18n P3 — the transcript (message rows, tool cards, frames)

Status: implemented

## Problem

P3 is the conversation body: every card and row the user reads while working
— message rows (`MessageView`, `TurnTailRow`, `WorkingBubble`, the frame views),
the tool-card family (bash / grep / glob / web / edit / skill / task / plan /
question), the structured report cards and the Tools tab. The gate counted
1080 strings over 34 files in these three directories; the visible ones were
only part of it.

What made it harder than P0–P2:

1. **Copy split mid-sentence.** `{total - n} more line{s} ({total} total)`,
   `+{added} −{removed} lines`, `{n} active`, `exit {code}`, `saved {n}%`,
   `Recap (${trigger})`, `Context usage ${pct} percent, …`. Every one is a
   template string the gate cannot see, so each file had to be read by hand.
2. **Module-level label maps.** `STARTUP_FAILURE_LABELS` (19 rows),
   `RATE_LIMIT_TYPE_LABELS` (6) and `OVERAGE_DISABLED_REASON_LABELS` (13) are
   plain string tables outside any component, so no hook could reach them —
   and their unknown-value fallback must still print the raw SDK enum.
3. **Three-way ternaries carrying copy.** `status === 'approved' ? 'Approved'
   : …`, `timedOut ? 'timeout' : interrupted ? 'interrupted' : \`exit …\``.
   The gate sees neither branch.
4. **Hooks cannot sit below an early return.** Ten components opened with
   `if (!input || typeof input !== 'object') return <div …>` before the first
   `useT`, which `react-hooks/rules-of-hooks` rejects — a real ordering bug, not
   a lint nit.
5. **Glyphs and flags that are not copy.** `Σ`, `-i`, `cell {id}`, `head:{n}`,
   `glob:` / `type:` chips.

## Decision

1. **One new namespace, `transcript`.** Message rows, tool cards and frame
   views share one vocabulary (`msg.*`, `tool.*`, `turn.*`, `edit.*`,
   `recap.*`, `rate.*`, `memory.*`, `monitor.*`, `report.*`, `plan.*`,
   `question.*`, `copy.*`). Two screens describing the same object keep sharing
   a key — `copy.command` is used by both `BashToolView` and `BashMessage`.
2. **Label maps store keys, the renderer translates.** `STARTUP_FAILURE_LABELS`
   and both rate-limit maps became `Record<string, TranscriptKey>`; the render
   site does `key ? t(key) : rawEnum`, preserving the "unknown SDK member still
   reads OK" behaviour. `TranscriptKey` is imported from the `en` dictionary
   file, so a typo in the map is a type error rather than a raw key on screen.
3. **Plurals via `t.plural`, not string concatenation.**
   `diff.moreLines`, `edit.edits`, `edit.lineCount`, `question.titleCount`,
   `monitor.events`, `tool.childCalls`, `tool.childAgents`. Count-only chips that
   have no noun (`{count} active`) stay single templates.
4. **Hooks first.** `const t = useT('transcript')` goes on the first line of
   every component body, above any early return; the two components that render
   through `memo(function …)` got the hook in the same position.
5. **Non-copy literals become expressions, not keys.** `{'Σ'}` and `{'-i'}` are
   wrapped in expression containers (they are glyphs, not words), and
   `&ldquo;`/`&rdquo;` became one key `msg.quotedText` (`“{text}”`) so Grep and
   WebSearch quote their pattern identically in both locales.
6. **The Tools tab joins `settingsPanel`, not `transcript.`** It is a settings
   surface (`panel.tools.*`), and its two placeholder examples moved to
   `settings-copy.ts` as `TOOLS_ALLOWED_PLACEHOLDER` / `TOOLS_DISALLOWED_PLACEHOLDER`
   — tool names are identifiers, never translated.

## Alternatives considered

- **Per-component namespaces** (`toolCard`, `turnRow`, …): rejected — the
  families share so much vocabulary that thirteen namespaces would duplicate
  `copy.*` and the chip words.
- **Translating the label maps in place with a locale switch inside the
  module**: rejected — no reactive path (the module cannot subscribe to the
  preference), and a stale import would pin the language at module load.
- **Keeping `react-hooks/rules-of-hooks` disables instead of moving the hook**:
  rejected — the early return is a real render-order change, so a suppressed
  warning would hide a genuine bug class.

## Consequences

- `scripts/i18n-copy.baseline.json` tightens to **1428 strings / 128 files**
  (from 1560 / 153). The transcript directories are at zero; the two leftovers
  seen during the run were a flag glyph and an expression, both now expressions.
- Strict locale parity now covers ~230 new keys. Dictionary tests
  (`shared/i18n`) stay the cheapest regression: they caught a mistyped key in
  the rate-limit map before typecheck did, because `TranscriptKey` is derived
  from the `en` object.
- **The gate is blind to exactly the shapes this phase was made of.** Counting
  strings before a migration is not enough; each file has to be read for
  ternaries, templates and label maps. Two `grep` sweeps were needed after the
  gate reported zero.
- The Tools tab's `placeholder` examples now live in `settings-copy.ts`; a
  future tool rename touches one constant instead of two inline strings.
- Not done in this phase (deliberately): the "error toast `code → dictionary`"
  mapping from the research report §7. P3 shipped the *rendering* copy; toasts
  that surface `e.message` verbatim still show server prose, and the tests that
  assert on that prose were not touched.


## Addendum: the structured-error channel

Closing P3 meant shipping the one thing the report called out as "the channel
already exists, only coverage is missing": server prose stays English, the
client localizes from the machine-readable `code`.

- New `errors` namespace (`shared/i18n/dictionaries/{en,zh}/errors.ts`), keys
  `control.{connectionClosed,timeout,spawnFailure}.{title,hint}`. The English
  values are **byte-identical** to `shared/control-errors.ts`, which is what
  keeps every pre-existing `en` assertion green and makes a locale switch the
  only thing that changes.
- `src/i18n/errorText.ts` is the resolver: `CONTROL_ERROR_KEYS` is typed as a
  full `Record<ControlErrorCode, …>` so a new classifier code fails to compile
  instead of silently staying English; `useControlErrorText` returns `null` for
  unmatched messages (callers keep showing raw text only), and unknown codes
  fall back to the classifier's own strings.
- `McpFailedPanel` now renders `text.title` / `text.hint` from the hook. The
  raw `error` line in the middle stays untouched — it is transport prose, not
  copy.
- `useApiErrorDetail()` exposes the same lookup for `ApiError.hint` (the
  server-attached hint on `{ error: { code, message, hint } }` bodies). It is
  **not yet wired into toasts on purpose**: the toast *templates* around it
  (`Couldn't reconnect MCP server "${name}": …`) are still English literals the
  gate cannot see, so localizing only the detail line would produce mixed-
  language toasts — worse than today. Those templates are P4 work.
- The classifier's English `title`/`hint` fields stay on `ControlErrorInfo`:
  the server writes them into the response body and the CLI prints them, and
  those surfaces are not localized.

Verification: `npm run typecheck` (5 configs), `npx eslint`, new
`src/i18n/errorText.test.tsx` (5 cases: code coverage, en parity, zh switch,
unknown-message null, toast-detail fallback), plus `SettingsPanel.test.tsx`
and `shared/i18n` (dictionary parity now covers 6 more keys). Baseline absorbs
foreign `App.tsx` drift (65 → 67) in the same worktree.

Resolved 2026-12-04: the toast templates that blocked `useApiErrorDetail()` are
localized in the `runtime` namespace; see
[i18n runtime batch — toasts, notifications and status labels](../feature/2026-12-04-i18n-runtime-toasts-status.md).
