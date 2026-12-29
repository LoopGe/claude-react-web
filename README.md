<div align="center">

<h1>claude-react-web</h1>

<p><b>Run and steer AI coding agents from your browser or desktop — multi-session, permission-gated, git-aware.</b></p>

<p>
  <a href="https://www.npmjs.com/package/claude-react-web"><img src="https://img.shields.io/npm/v/claude-react-web.svg" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/claude-react-web"><img src="https://img.shields.io/npm/dm/claude-react-web.svg" alt="npm downloads"></a>
  <a href="https://github.com/LoopGe/claude-react-web/actions/workflows/ci.yml"><img src="https://github.com/LoopGe/claude-react-web/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D20-green.svg" alt="Node.js 20+"></a>
  <a href="#contributing"><img src="https://img.shields.io/badge/PRs-welcome-brightgreen.svg" alt="PRs welcome"></a>
</p>

<p>
  <a href="#quick-start">Quick start</a> ·
  <a href="#features">Features</a> ·
  <a href="#faq">FAQ</a> ·
  <a href="#cli-reference">CLI</a> ·
  <a href="#contributing">Contributing</a> ·
  <a href="./CHANGELOG.md">Changelog</a>
</p>

<p>
  <b>English</b> · <a href="./README.zh-CN.md">简体中文</a> ·
  <a href="./docs/manual.en.md">User manual</a>
</p>

</div>

<p align="center">
  <img src="docs/screenshots/manual/ch1-overview.png" alt="claude-react-web UI" width="100%" />
</p>

<!-- Maintainers: README.zh-CN.md mirrors this file. Update both together. -->

claude-react-web is a local web and desktop UI for AI coding agents. It works with Anthropic Messages API and OpenAI Chat Completions-compatible endpoints, runs the agent loop in-process (no CLI subprocess), and keeps sessions on disk. One `npx` command serves both the Hono API and the React client.

## Quick start

Requires **Node.js 20+** and an API key for **Anthropic** or an **OpenAI Chat Completions-compatible** endpoint.

```bash
npx claude-react-web
```

The server starts at `http://127.0.0.1:3456` and opens your browser. On first launch, the setup wizard creates a profile and walks through models, MCP import, and notifications. You can also edit `~/.claude-react-web/config.json` (`profiles`); [CONFIG.md](./CONFIG.md) documents every field.

<details>
<summary>Other ways to install</summary>

**Global install**

```bash
npm i -g claude-react-web
claude-react-web
```

**Desktop app.** Installers for macOS (`.dmg`), Windows (`.exe`), and Linux (`.AppImage`) are attached to each [GitHub Release](https://github.com/LoopGe/claude-react-web/releases). The macOS build is unsigned, so Gatekeeper asks for confirmation on first open.

**From source**

```bash
git clone https://github.com/LoopGe/claude-react-web.git
cd claude-react-web
npm install
npm run build
npm run start
```

</details>

## Features

- **Sessions:** Persistent history, session groups, sidebar pins/ordering, full-text search, question outline, AI recaps, and next-prompt suggestions.
- **Agent loop:** Streaming responses, tool cards, subagents, background tasks, Agent Team, embedded terminal, and mid-turn steering.
- **Review and safety:** Approval-gated tool calls (allow once / for the session / deny with a reason), plan review, process sandbox, live model/permission/thinking/effort switches, per-turn file changes, and file rewind with a dry-run preview.
- **Git:** Status, diff, branches, stashes, stage/commit/discard, merge/rebase abort, AI commit messages, and optional per-session git worktrees.
- **Extensibility:** MCP servers, skills, Claude plugin marketplaces, hooks, custom agents, App Plugins (marketplace, local directory, or `/create-plugin`), and project memory.
- **Input:** Images and files (up to 20 per message), `@file` mentions, slash commands, snippets, scheduled sends, and automations.
- **Access and operations:** LAN access with a QR code and access token, optional login auto-start, per-session cost/token/context usage, diagnostics and logs, themes/skins, `doctor`, and `update`.

The [user manual](./docs/manual.en.md) covers every screen and setting in detail ([中文版](./docs/manual.zh-CN.md)).

## FAQ

**Can I sign in with a Claude Pro / Max subscription?**
No. Authentication is API-key only; there is no OAuth or subscription sign-in.

**Does it work with third-party or self-hosted gateways?**
Yes. A profile can target the Anthropic Messages API or an OpenAI Chat Completions-compatible endpoint (`protocol`). Set `baseUrl` to the gateway; `authToken` is sent as a Bearer token.

**Do I need Claude Code installed?**
No. The agent loop is built in. Existing Claude Code transcripts remain readable and are converted to the app's own log format the first time you resume or fork them; the original file is never modified.

**Where is my data stored?**
Under `~/.claude-react-web/`: `config.json`, `sessions.json`, and one event log per session. Use `--state-dir` to move it.

**Port 3456 is in use, or something else is wrong?**
Start with `-p <port>` (or `CRW_PORT`), run `claude-react-web doctor`, and check the [troubleshooting chapter](./docs/manual.en.md#12-troubleshooting).

## Security and privacy

- The server binds to `127.0.0.1` by default. Binding to another host (for example `--host 0.0.0.0`) requires a web access token, auto-generated if `--token` is omitted.
- Requests must address the server by loopback, a LAN interface IP, or the bound host. A tunnel or reverse proxy must rewrite `Host` to `127.0.0.1:<port>` and strip or rewrite `Origin` to `http://127.0.0.1:<port>`.
- `authToken` stays in the local config and is sent only to the configured `baseUrl`. It is also used for session recaps, AI commit messages, compaction summaries, the auto-classifier, the App Plugin `ai.request` broker, and connection tests.
- No telemetry. The app checks the npm registry for updates at startup and every 12 hours; set `updateCheckIntervalMs` to `0` to disable it.

## CLI reference

| Flag | Description |
| --- | --- |
| `-p, --port <port>` | Server port (default `3456`, or `$CRW_PORT`) |
| `--host <host>` | Bind host (default `127.0.0.1`); non-loopback hosts require an access token |
| `--token <token>` | Web access token, passed once via `/?token=<token>` (or `accessToken` in config) |
| `-o, --open` / `--no-open` | Open a browser on start (default: open) |
| `--cwd <path>` | Default workspace for new sessions |
| `--model <name>` | Default model advertised to new sessions |
| `--state-dir <path>` | State directory (default `~/.claude-react-web`) |
| `--config <path>` | Explicit `config.json` path |
| `--dev` / `--no-dev` | Register dev-only `appdebug` tools |
| `--disable-app-plugins` | Turn off the App Plugins subsystem |
| `--safe-mode` | Load App Plugins without background subprocesses |
| `-V, --version` / `-h, --help` | Print version / help |

### Subcommands

Without a subcommand the web server starts. Subcommands manage the same persisted config as the UI and support `--json`, `--yes`, and `--state-dir <path>`.

```
claude-react-web mcp list | add <name> | update <name> | remove <name> | enable <name> | disable <name> | test <name>
claude-react-web marketplace add <url> | list | remove <id-or-url>
claude-react-web app-plugin marketplace add <url> | list | remove <id>
claude-react-web app-plugin list | install <marketplaceId>:<pluginName> | uninstall <id>
claude-react-web config get [key] | set <key> <value>
claude-react-web sessions list | delete <id>
claude-react-web daemon install | uninstall | status | start | stop
claude-react-web doctor
claude-react-web update
```

### Environment variables

Anthropic/OpenAI credentials come from `config.json`, never from environment variables. Optional server tuning: `CRW_PORT` (port), `CLAUDE_CONFIG_DIR` (Claude config directory, default `~/.claude`), `LOG_LEVEL` / `LOG_SCOPES` (logging), `METRICS=0` (disable metrics), and `EVENT_LOOP_PROBE=0` (disable the event-loop probe). Other tuning variables are documented in [CONFIG.md](./CONFIG.md).

## Contributing

```bash
npm install
npm run dev      # server on :3456 (tsx watch) + Vite on :5174
npm run verify   # typecheck + lint + agent-notes + i18n/installer gates + tests + build
```

`npm run build` builds `dist/client` and `dist/cli.mjs`; `npm run desktop` builds and launches the Electron app; `npm run release` bumps the version, updates the changelog, tags, and pushes (see [RELEASING.md](./RELEASING.md)). The suite has more than 1,000 test files — add tests alongside behaviour changes.

Commits follow [Conventional Commits](https://www.conventionalcommits.org/) (`type(scope): subject`), enforced by a `commit-msg` hook and CI. Record user-visible changes under `[Unreleased]` in [CHANGELOG.md](./CHANGELOG.md).

For repository architecture and conventions, see [AGENTS.md](./AGENTS.md).

## Disclaimer

**This is an unofficial, community-built project.** It is not affiliated with, endorsed by, or sponsored by Anthropic. "Claude" and "Claude Code" are trademarks of Anthropic PBC. You are responsible for making sure your use complies with Anthropic's terms of service and usage policies.

## License

[MIT](./LICENSE)
