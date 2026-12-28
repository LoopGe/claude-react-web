# Claude React Web — App Plugin Marketplace

This repository is the **App Plugin marketplace** for [`claude-react-web`](https://github.com/LoopGe/claude-react-web).
Add it as a marketplace in the app (`Extensions → Discover`) and install plugins from it.

## Add this marketplace

In `claude-react-web`, open **Extensions → Discover**, paste this repo's URL into the
Marketplace section, and click **Add**:

```
https://github.com/<owner>/<this-repo>.git
```

The host clones the repo, reads `app-plugins-marketplace.json`, and lists the plugins below.
Click **Install** on any plugin to install it (you consent to its declared permissions on
install), then enable it.

## Plugins

| Name | Description |
|---|---|
| `translator` | Select text in a message → right-click → Translate. Uses the host's LLM to translate into a configurable target language and shows the result in a popover. Caches translations. |
| `system-stats` | Live CPU/GPU/memory/disk usage widget in the bottom-left corner. |
| `quota-monitor` | Queries API subscription quota / balance for Volcengine Ark, Zhipu, Kimi, MiniMax, ZenMux, OpenCode Go and generic relays. |
| `git-tools` | Git operations bound to the session working directory, exposed to the agent as `mcp__git-tools__*` tools. |
| `claude-plugins` | Claude compatibility: git-repo plugin marketplaces (skills/commands/agents/hooks/MCP), Claude CLI session import, and CLAUDE.md / project auto-memory sources. |
| `memory` | Learned project memory: writable memory store with an index, turn-start recall, background consolidation (dream), per-session controls, and a session side-panel audit list. |
| `linear` | Connect Linear's hosted MCP server through the host OAuth account flow. |
| `notion` | Connect Notion's hosted MCP server through the host OAuth account flow. |
| `tencent-docs` | Connect Tencent Docs' hosted MCP server through the host OAuth account flow. |
| `wecom` | Connect the official WeCom CLI (wecom-cli) with pinned guides and scan-to-authorize account flow. |
| `feishu` | Connect the official Lark/Feishu CLI (lark-cli) with app linking and sign-in from the plugin page. |
| `dingtalk` | Connect the official DingTalk CLI (dws) with pinned guides and sign-in from the plugin page. |
| `tencent-meeting` | Connect the official Tencent Meeting CLI (tmeet) with its pinned guide and sign-in from the plugin page. |
| `computer-use` | Observe and operate Windows desktop windows through a native helper with per-application approval and packaged-app identity matching. |

## Marketplace format

A marketplace is a git repo containing:

- `app-plugins-marketplace.json` — the catalog: `{ "name", "appPlugins": [{ "name", "dir", "description", "version" }] }`.
- One subdirectory per plugin (the `dir`), each a valid App Plugin: a `crw-plugin.json` manifest
  (v2) + pre-built ESM entries (`dist/service.mjs` for the optional service half and
  `dist/client.mjs` for the optional client half). See `translator` or `claude-plugins` for references.

If `app-plugins-marketplace.json` is absent, the host auto-scans top-level subdirectories for a
`crw-plugin.json`. Plugin `dir`s are containment-checked (no `..` / absolute / symlink escape).

## For maintainers

This directory is also the **source of truth** for the official plugins, co-developed with the
`claude-react-web` host (it lives under the host repo's `plugins/`). The host repo's
`"files"` field does not publish this source directory directly; the host build bundles the
selected plugins into `dist/plugins/`.

To publish this marketplace as its own GitHub repo (the recommended distribution — a small
plugin-only repo clones fast for users), split `plugins/` out of the host repo and push it:

```bash
# from the host repo root
git subtree split --prefix=plugins -b marketplace-main
git push <marketplace-repo-remote> marketplace-main:main
```

Re-run on every change to keep the marketplace repo in sync.
