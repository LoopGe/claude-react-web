# Session badges

Plugin API **2.7** adds a generic session-row badge: a server-half plugin
declares badge presentation in its manifest and marks sessions at runtime
through `ctx.sessionBadges`. The host renders the badge in the sidebar session
card's title glyph cluster (next to the team lead marker and the user's pin),
with no plugin client bundle required.

## Manifest

```json
"contributes": {
  "sessionBadges": [
    {
      "id": "feishu",
      "title": { "en": "Bound to Feishu", "zh": "已绑定飞书" },
      "icon": "icon.svg",
      "order": 10
    }
  ]
}
```

| Field | Required | Notes |
| --- | --- | --- |
| `id` | yes | Local lowercase slug, qualified by the host to `<pluginId>.<id>`. |
| `title` | yes | Localized accessible label and hover tooltip. |
| `icon` | no | Relative asset path under the plugin dir, served by `/api/app-plugins/:id/assets/*`. Omitted or failed to load → a small dot fallback. |
| `order` | no | Sort order among badges on one session row (lower first; default 1000). |

The contribution is server-only: a manifest declaring `sessionBadges` does
not need `runtime.client`.

Root-level image files (`icon.svg`, `*.png`/`*.webp`/`*.gif`) and
everything under `assets/` are copied into the installed plugin store; nested
artwork elsewhere is not installed.

## Runtime API

```ts
ctx.sessionBadges.set('feishu', sessionId)   // idempotently mark one session
ctx.sessionBadges.clear('feishu', sessionId) // clear one session
ctx.sessionBadges.clear('feishu')            // clear every session for this badge
```

- `badgeId` accepts the local id (`feishu`) or the qualified id
  (`<pluginId>.feishu`). An undeclared badge id throws; an empty `sessionId`
  throws — both are plugin programming errors.
- After the activation's teardown starts, `set`/`clear` are ignored with a
  warning (the same closed gate as `ctx.widgets.update`).
- State is **ephemeral view state**: it is not persisted and not part of
  `SessionInfo`. The host clears every badge owned by a plugin when its
  runtime deactivates (disable, reload, uninstall, activation rollback); an
  `onStartup` plugin re-marks its sessions on the next activation.
- The host does not check whether `sessionId` exists. A badge for a session
  that is not in the sidebar is simply never displayed.

## Transport and rendering

- Runtime state travels over its own WS channel:
  `session-badges-snapshot` (on connect / full replace) and
  `session-badge-changed` (`{ badge: { pluginId, badgeId, sessionId }, present }`).
  Each frame carries only the state triple; the badge's title/icon/order come
  from the plugin registry's resolved contributions.
- The client hides a badge whose plugin/contribution is unknown (disabled,
  uninstalled, or a frame that arrived before the plugin snapshot), so stale
  ids cannot render ghost glyphs.
- Multiple badges on one session render sorted by `order`, then badge id.

```json
{ "engines": { "pluginApi": "^2.7.0" } }
```

A host on plugin API < 2.7 does not understand `sessionBadges` (the
contribution is ignored there) and reports a manifest requiring `^2.7.0` as
`incompatible` — declare the range whenever the plugin depends on badges.
