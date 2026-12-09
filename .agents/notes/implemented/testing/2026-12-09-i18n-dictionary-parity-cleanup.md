# Agent Note: dictionary parity cleanup and a duplicate-key guard

Status: implemented

## Problem

After a burst of concurrent commits the dictionary parity test on `main` was
red, and a duplicate-key mistake slipped through in a follow-up commit:

1. `transcript.workRun.separator` carried a padded value (`' · '`), which the
   "never ships an empty, padded or invisible-character string" rule rejects.
2. Twelve values were identical between en and zh. Most are legitimately
   non-translatable (`WebSocket`, `HTTP`, `ID`, pure placeholder templates,
   `v{version}`, an example server id), but `setup.baseUrl.label` should have
   been translated.
3. Duplicate keys inside a dictionary object literal collapse silently in
   JavaScript and are not rejected by `tsc`; the parity test imports the
   deduped object, so it could never see them. A concurrent commit plus a
   follow-up commit produced exactly that duplicate block.

## Decision

1. **Move separator spacing to the call sites.** `workRun.separator` is now
   `·` in both locales; `WorkRunRow` adds the spaces in `.join(…)` and in the
   aria-label template. Dictionary values stay unpadded.
2. **Translate the base-URL label.** `setup.baseUrl.label` is `基础 URL` in zh.
3. **Extend `IDENTICAL_OK` explicitly, with comments.** Protocol/product nouns
   (`WebSocket`, `HTTP`, `ID`), pure format templates (`{count}/{max}`,
   `{value}k`, `·`, `“{text}”`, `v{version}`, `{id} · v{version}`) and the
   example MCP server id (`my-mcp-server`) may legitimately match in both
   locales. The list remains exact-match only; nothing is exempt by shape.
4. **Add an AST duplicate-key test.** `dictionaries.test.ts` now parses each
   `dictionaries/<locale>/*.ts` source file with TypeScript, extracts the
   exported object literal's property names, and fails on duplicates. The
   runtime object cannot reveal them.

## Alternatives considered

- **Allow padded values for separator-style keys.** Rejected: it weakens the
  rule for every key. Spaces at the call site are visible and can be styled or
  changed without touching translators.
- **Translate every identical value mechanically.** Rejected for protocol
  names and pure templates; forcing `{count}/{max}` or `v{version}` into
  different spellings would be wrong. The explicit allow-list keeps the
  translation check meaningful.
- **Detect duplicates with a regex over source lines.** Rejected: values span
  lines and can contain key-like text. The TypeScript AST is already a
  dependency and gives exact property names.

## Consequences

- `shared/i18n/dictionaries.test.ts` is green again (7 tests) and now catches
  duplicate keys as well as key-set/placeholder/padding/identical-value
  problems.
- The i18n copy gate is unchanged at **191 strings / 60 files**; this cleanup
  touches dictionary values and tests, not copy coverage.
- The `WorkRunRow` commit contains only the separator-spacing hunk; a peer's
  concurrent work-run changes stay in the working tree.
- Future identical values must either be translated or added to
  `IDENTICAL_OK` with a reason, and a duplicated key now fails locally before
  it can be committed.