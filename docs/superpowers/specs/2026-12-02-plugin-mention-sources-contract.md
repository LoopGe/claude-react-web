# Plugin-contributed mention sources — contract (phase 5.3)

Status: draft, implemented in the same phase. Scope: a plugin declares ONE extra
mention family (`@<prefix><id>`); the host asks it for candidates while the user
types and for the resolved text at send time. Everything is fail-open: a broken,
slow or disabled plugin leaves the token as literal prose.

Why this and not a fourth hard-coded payload kind: 5.1 established that adding a
source means adding one `PayloadFamily`, not editing the send route. A plugin
source is exactly that — a family whose `collect` is a pure text scan and whose
`build` crosses the process boundary.

## 1. Manifest

```json
{
  "contributes": {
    "mentionSources": [
      {
        "id": "com.example.jira",
        "prefix": "jira:",
        "title": "Jira",
        "icon": "link",
        "when": "session.active == true",
        "order": 10
      }
    ]
  }
}
```

| field | required | rules |
|---|---|---|
| `id` | yes | `<pluginId>.<name>`; unique across the host |
| `prefix` | yes | `^[a-z][a-z0-9-]{0,15}:$` — the token is `@` + prefix + id |
| `title` | yes | non-empty, ≤ 60 chars; the menu group header |
| `icon` | no | host icon id; unknown ids fall back to a generic glyph |
| `when` | no | same `when` grammar as other contributions; compiled at manifest validation, NOT evaluated when the menu lists sources yet (phase 5.3 gap — a conditional source is still offered) |
| `order` | no | menu order among sources, then title |

Reserved prefixes: `agent:`, `plugin:`, `url:`, `session:` — claimed by built-in
families. Prefixes are unique host-wide; the second declaration is a diagnostic
and is dropped (the first plugin keeps it).

There are **no command ids**. The methods below are not palette commands, so a
manifest cannot point them at `executeCommand`. The host calls the two fixed
method names and passes `sourceId` so one handler can serve several sources.

## 2. Wire (host → plugin)

Both are ordinary JSON-RPC requests on the existing stdio peer, sent only to the
owning plugin. They carry no transcript, no other session's state, and no other
plugin's source.

> **As built after the runtime v2 migration.** The stdio peer no longer exists:
> plugins run in-process, so the two requests became `ctx.mentions.register`
> handlers in `activate()` (`{ candidates?, resolve }`) and the manager forwards
> to `runtime.mentionCandidates` / `mentionResolve`. The request/response fields
> below are unchanged; only the transport and registration mechanism moved. See
> `docs/app-plugins/migration-v2.md` for the registration form.

### `mentions.candidates`

```ts
// request
{
  sourceId: string       // manifest source id
  query: string          // what the user typed after `@<prefix>` (≤ 200 chars)
  limit: number          // host suggests 12; a plugin may return fewer
  sessionId?: string
  cwd?: string
}
// response
{
  items: Array<{
    id: string           // becomes the token payload; see §3
    label: string        // menu line (≤ 120 chars)
    description?: string // menu subtitle (≤ 160 chars)
  }>
}
```

Timeout **3 s** (activation counts against it). `sessionId` is the session whose
composer opened the menu; `cwd` is reserved and not populated yet (the host has
no workspace at this layer), so a plugin must not depend on it. The host
validates every item and drops the invalid ones silently: `id` must match
`^[A-Za-z0-9][A-Za-z0-9._:/+%#-]{0,199}$`, `label` non-empty. At most 12 items
are kept, deduped by `id`; `order` is whatever the plugin returned (the host
does not sort candidates).

### `mentions.resolve`

```ts
// request
{ sourceId: string; id: string; token: string; sessionId?: string; cwd?: string }
// response
{ title?: string; text: string }   // ids not in the response keep the token literal
```

`token` is the exact draft span (`@jira:PROJ-123`) so the plugin can echo it.
`sessionId` is the target session (passed by the send pipeline); `cwd` is
reserved and not populated yet.
`text` is what the model receives; the host escapes it like any untrusted
payload (`escapeUntrusted`) and truncates at a line boundary to **8 KiB**,
marking the envelope `trimmed=1`. `title` (≤ 80 chars) overrides the ref label;
default is the token id.

Timeout **5 s**. A timeout, crash, non-2xx-shaped result or invalid JSON is
fail-open: the token stays literal, the family is dropped, the rest of the
envelope still ships, and one `warn` line names the source.

## 3. Token grammar

```
token   := "@" prefix id
prefix  := manifest prefix, e.g. "jira:"
id      := [A-Za-z0-9][A-Za-z0-9._:/+%#-]{0,199}
```

- A token needs a word boundary before `@` (same rule as the other families).
- The id stops at whitespace, `)`, `]`, `"`, `'`, `>`, `<`, `,`, `;` or end.
- Ids are **not** free-form prose: `@jira:PROJ-123` resolves, `@jira:see the doc`
  does not (the scan stops at the space).
- Resolution is only attempted for ids that came back from a catalog? No — the
  scan is purely syntactic, because the user may paste a token whose id the
  candidate list no longer holds. The plugin is the authority; an unknown id
  fails open.
- Plugin mentions share the ONE per-message cap (`MENTION_REF_LIMIT = 3`) with
  session and URL refs, allocated by document order.
- Kill switch: `mentions.payload.enabled` off ⇒ no sources listed, no resolution
  attempted, tokens are byte-identical prose.

## 4. Envelope

The group renders after the payload families (registry order: sessions, links,
then plugin sources in `order`), with the source title as the heading and one
`### @<prefix><id>` per resolved mention. `refs=` counts them like any payload.

## 5. Host API surface added in this phase

- `GET /sessions/:id/mention-sources` → `{ sources: [{ id, prefix, title, icon? }] }`
  (enabled sources only; empty under the kill switch). One request per composer
  mount, same latch/retry contract as the action catalog.
- `GET /sessions/:id/mention-sources/:sourceId?q=<text>&limit=<n>` → `{ items }`
  (validated + capped; 404 for an unknown/disabled source; empty under the kill
  switch).
- `AppPluginManager.mentionCandidates(...)` / `mentionResolve(...)` — the only
  server-side entry points (the phase 5.3 `callMentionMethod` wrapper is gone
  with the subprocess runtime); they reuse the same runtime-state guards as
  `executeCommand` (disabled, quarantined, re-consent, incompatible, safe mode).

## 6. Non-goals

- No iframe, no DOM, no image bytes: the plugin returns text.
- No streaming, no push notifications for mentions.
- No cross-session state: `sessionId` is passed for display only; a plugin that
  needs history must ask through the existing Host API and permission model.
- Scheduled sends stay outside the route composer (same known gap as phases 1
  and 4), so plugin mentions do not resolve there yet.
