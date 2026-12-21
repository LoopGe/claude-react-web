# Agent Note: Plugin-level icons in Plugin Center

Status: implemented

## Problem

Plugin Center only knew one kind of plugin artwork: `contributes.connector.icon`, rendered on the
Connectors pane and read from the marketplace catalog for uninstalled connectors. Every other
plugin — including the first-party translator, system-stats, quota-monitor, git-tools,
claude-plugins and computer-use plugins — fell back to the same generic `IconLayers` glyph on the
Installed list, Discover catalog and plugin detail header. Tool-server rows always used
`IconWorkflow`, so a server contributed by a plugin with its own icon still looked generic, and
host built-in servers had no identity at all.

## Decision

Add a **top-level `icon`** field to the manifest v2 contract and make every plugin surface read
it through one shared renderer.

- **Manifest contract.** `PluginManifest.icon?: string` is an optional relative asset path under
  the plugin dir, validated with the existing `validateRelativePath` containment rules
  (`shared/app-plugins/manifest-validator.ts`, `schemas/app-plugin-v2.json`). It travels to the
  client as `AppPluginClientInfo.icon` and to the marketplace catalog as
  `AppPluginMarketplacePlugin.icon`, both through the existing plugin asset routes
  (`/api/app-plugins/:id/assets/*` and
  `/api/app-plugins/marketplaces/:id/plugins/:name/assets/*`). The install whitelist already
  copies top-level image files and `assets/**`, so no store change was needed.
- **One renderer.** `src/components/PluginCenter/PluginIcon.tsx` provides `PluginAssetIcon`
  (renders the URL-encoded asset `<img>`, falls back to the caller's generic glyph when the path
  is missing or the image fails) plus `pluginAssetUrl` and `toolServerIconSrc`. Installed cards,
  the detail header, Discover catalog rows and connector rows all use it. Connectors prefer
  `contributes.connector.icon` and fall back to the manifest `icon`.
- **Tool-server rows.** `ToolServerRow` asks the plugin registry for the owning plugin's icon
  first (e.g. git-tools, marketplace-tools). Host built-in servers under the synthetic
  `HOST_TOOL_PLUGIN_ID` have no plugin manifest, so they map by server id to dedicated SVGs
  shipped in `public/tool-server-icons/` (`skills-tools`, `mcp-tools`, `agent-tools`, `appdebug`,
  `history-tools`) with a `default.svg` app-C fallback; an unknown built-in never renders broken.
  A non-built-in server whose plugin declares no icon keeps the generic `IconWorkflow` glyph.
- **First-party artwork.** Six plugins that had no icon (`translator`, `system-stats`,
  `quota-monitor`, `git-tools`, `claude-plugins`, `computer-use`) got a 36×36 `icon.svg` in the
  style-A language: a coloured rounded square with a white glyph, distinct per plugin. The seven
  connector plugins keep their existing brand SVGs and now also declare them as the top-level
  `icon`, so Installed/Discover/detail show the same mark as Connectors.

This extends, without replacing, the connector-icon rules in the
[connector platform](../../implemented/architecture/2026-12-16-connector-platform.md): a connector's
`contributes.connector.icon` remains the connector-specific override and the manifest `icon` is the
plugin-level fallback.

## Alternatives considered

**Reuse `contributes.connector.icon` as the plugin icon.** Rejected: most plugins are not
connectors and have no `contributes.connector`, and coupling the card's identity to the
connector declaration would leave every non-connector plugin generic again.

**Host icon-id mapping for first-party plugins.** Rejected: the host would need a hardcoded
plugin-id table, and third-party plugins could never supply their own artwork. The top-level
path keeps the contract uniform and author-owned.

**Serving icons from the client bundle or inline data URLs in the manifest.** Rejected: data
URLs bloat the manifest and catalog; the existing asset route already has containment, MIME and
size rules, and the marketplace route already serves uninstalled plugin assets.

## Consequences

- Every bundled plugin now has an explicit icon; a third-party plugin without one keeps the
  existing generic glyphs, and a broken asset degrades the same way.
- The catalog enrichment adds one optional `icon` field; the schema, validator, client DTO and
  docs are updated together.
- `public/tool-server-icons/` is a small static roster keyed by built-in server id. A new host
  built-in falls back to `default.svg` until its SVG is added.
