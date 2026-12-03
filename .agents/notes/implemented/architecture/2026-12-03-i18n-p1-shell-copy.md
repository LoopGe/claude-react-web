# Agent Note: i18n P1 — shell copy migrated behind the runtime

Status: implemented

## Problem

P0 landed the runtime, the host preference and the copy gate, but moved no
copy. P1 takes the shell: the left column (`SessionList`, `SessionNavStrip`,
`session-list/SessionContextMenu`), the titlebar menu (`DesktopAppMenu`), the
toast host, both chat empty states, and the first-run wizard (`SetupPage`,
`SetupWebImport`, `setup-steps.ts`) — roughly 250 user-visible English
strings, several with shapes the P0 runtime could not express:

1. **Counted nouns.** The sidebar writes `3 sessions`, `1 pending permission`,
   `2 unread updates` and injects the number as its own highlighted span
   (`<HoverValue>`). A `count === 1 ? … : 's'` branch does not survive
   translation — 中文 has one plural form and puts the classifier (个) in a
   different slot.
2. **Sentences that wrap an element.** `Pre-filled from <code>path</code>. Edit
   to override.` — the `<code>` carries wrapping styles a single interpolated
   string cannot reproduce, and on Windows the wrapped value is an unbreakable
   backslash path.
3. **Literals that are not copy.** `https://api.anthropic.com`, `sk-ant-...`,
   `https://registry.npmjs.org`, `latest`, `Alt`, `N`. They read identically in
   every locale, which the dictionary parity test rejects by design (a zh value
   equal to its en value is a missing translation, not a URL).
4. **The gate counted JSX only.** `SessionContextMenu` builds its items as
   `{ label: 'Restart' }` object literals — 28 strings in a file the P0 gate
   scored at 8.

## Decision

1. **Four namespaces, registered in `dictionaries/index.ts`:** `common`
   (cross-feature vocabulary + toast region label + titlebar menu trigger),
   `nav` (left column + context menu), `chat` (empty states + env chips),
   `setup` (both wizard screens). `settings` stays P0's.
2. **`t.plural(base, count, params)` instead of ICU.** `translatePlural` picks
   `.one` / `.other` by `Intl.PluralRules` category (falling back to `.other`,
   and then to the visible key), and always injects `{count}`. Semantic suffix
   keys hold only the noun phrase (`session` / `sessions`, `个会话`), so the
   number stays a separate `<HoverValue>` span in both locales and 中文 word
   order is never split.
3. **Split sentences around elements.** Every `<code>` / `<kbd>` inside a
   sentence became `…Prefix` / `…Suffix` key pair rendered around the element
   (the rule and its reason are in `dictionaries/en/setup.ts`). Values carry no
   leading/trailing whitespace — the parity test rejects that — so the JSX owns
   the separating space.
4. **Non-copy literals go to `src/components/setup-copy.ts`.** Eight constants
   with a comment each, the same treatment the gate already gives `URL` / `MCP`
   inside JSX. A URL in the dictionary would either fail parity or force a
   second exception mechanism.
5. **Keys are dotted.** The parity test demands
   `^[a-z][a-zA-Z0-9]*(\.[a-zA-Z0-9]+)+$`, which rules out the flat
   `close` / `create` spelling I started with and yields grouped keys
   (`action.close`, `menu.appMenu`, `section.ungrouped`, `toast.notifications`).
6. **Gate: count object-literal props too.** `findCopyLiterals` gained a
   `ts.isPropertyAssignment` branch (same copy-attribute/suffix rules, `…Key` /
   `…Id` suffixes exempt), recorded as `prop:<name>`. Rescanning the repo found
   209 more strings than the baseline knew about — the sidebar menu being the
   bulk of it. That is the gate doing its job, not scope creep.
7. **`setup-steps.ts` keeps `subtitle` as a key, `short` in English.** `subtitle`
   is body copy; `short` only appears in the progress dots' aria-label whose
   shape a screen-reader test pins. The table is a pure data module, so it names
   keys (`step.subtitle.1..7`) and declares `StepSubtitle` locally — the gate
   forbids components importing the dictionary tables.

## Alternatives considered

- **ICU messages (`react-intl` / `intl-messageformat`).** Rejected again for
  this phase: `setup` has two pluralized noun phrases, and ICU would mean a
  second parser plus a translation format that no other part of CRW uses.
  `.one` / `.other` suffix keys cover the shipped locales; a locale with
  `few` / `many` adds suffixes and the lookup already falls back to `.other`.
- **One placeholder sentence with the element inlined** (`'Pre-filled from
  {path}. Edit to override.'`). Rejected: the wrapping element disappears into
  a plain string and Windows paths blow the card width out (already documented
  in several call sites' comments).
- **Exempting `file`/URL literals inside the gate.** Rejected: an exception list
  in the checker is invisible at the call site. Constants with a comment sit
  next to the usage, which is where a reviewer looks.
- **Also translating `setup-steps.ts`'s `short`.** Deferred: it would change
  the aria-label structure `SetupPage.test.tsx` deliberately keys on, and the
  label already reads `第 1 步，共 7 步：Auth Token（当前步骤）` in zh — the
  step *name* is the only English left, and it is a proper noun-ish label
  ("MCP", "Updates").
- **Localizing `utils/notifications.ts`'s tooltip in the same change.** Deferred
  to P3: the strings are shared with `App.tsx`, the module has no locale
  channel, and `tt()` lives in `runtime.ts` which the gate forbids components
  from importing. It needs a signature change, so it belongs with the
  transcript/notification pass.

## Consequences

- **P1 moves copy only.** No behaviour changes except one deliberate one:
  `probeClaudeMcp` / `probe` / `runImport` / `finalize` now list `t` in their
  dependency arrays because their error fallbacks are translated. A language
  switch mid-wizard rebuilds them (and may re-probe a still-unsettled step);
  the alternative was a stale closure rendering the previous language's error.
- **The wizard gate count is 0** for `SetupPage.tsx` and `SetupWebImport.tsx`
  (and 0 for the other seven files) with the baseline ratchet holding everyone
  else. Reaching 0 exposed six strings the gate cannot see — `.catch` fallbacks
  and strings passed as a helper's label argument (`checkbox('Import …')`) —
  plus three `aria-label` templates; all six are now keys (`errors.*`,
  `models.removeAria`, `mcp.importAria`, `web.importFailed`,
  `web.importCredentials`, `autostart.warn`). Expect the same blind spot in
  every later file: the gate counts literals, not reachability.
- **The baseline absorbs concurrent work.** `--update` ran twice this phase for
  other lines' WIP (`FilePicker` 5→6, the new `MemoryStoreList`, and later
  `PluginCenterModal` 9→10 + new `ToolServersPane` 0→12). Current baseline:
  1995 strings / 163 files. If a future review wants the ratchet to describe
  only this line's files, those updates have to be reverted by hand; the
  checker has no notion of authorship.
- `t` is now a hook dependency in five callbacks. It is memoized on
  (locale, namespace), so it only changes on a language switch — no extra
  renders otherwise.
- Still open, unchanged by this phase: `notificationTooltip` (P3),
  `index.html`'s static `lang="en"` (Provider overwrites it after mount, so
  the pre-mount document still claims English), Poppins having no CJK glyphs,
  and Electron `'auto'` reading only `navigator.languages` (prepend
  `app.getLocale()` before `environmentLanguages()`).
- Verification for this phase: `verify:i18n-copy` (0 in all nine files,
  idempotent), `eslint` on the changed files, 174 tests across the 11 affected
  component/i18n suites, and the wizard suites at 74. `npm run typecheck` was
  green when P1 was written and is red at hand-off on two other lines' files
  (`GitCommitRows.test.tsx`, `WorktreeChanges.tsx`).
