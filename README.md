<div align="center">

<h1>claude-react-web</h1>

<p><b>Run and steer AI coding agents from your browser — multi-session, permission-gated, git-aware.</b></p>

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
  <a href="#screenshots">Screenshots</a> ·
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

claude-react-web is a local browser and desktop UI for AI coding agents. It works with Anthropic's Messages API and OpenAI Chat Completions-compatible endpoints. One `npx` command starts a server that hosts both the API and the React client, giving you a coding agent in a real browser tab.

Each session runs its own agent loop inside the server process. Tool calls, subagents, interrupts, model switches, and permission changes all happen in-process. There is no CLI subprocess and no extra binary to install.

## Why claude-react-web?

- **Sessions outlive the terminal.** Conversations are saved to disk and resume after a restart. Work in three panels side by side (up to five), and return to any session later.
- **A real agent, not a chat wrapper.** You get tool calls, subagents, background tasks, plan mode, MCP, hooks, and skills. The few CLI capabilities not yet in the UI are listed in the [manual appendix](./docs/manual.en.md#appendix-capabilities-not-yet-exposed-in-the-ui).
- **You see every action before it runs.** In the default mode each tool call opens a dialog: allow once, allow for the session, or deny with a reason. Plan review and per-turn file rewind give you an undo path.
- **Everything stays on your machine.** One process, one port, no account, no telemetry. Your API key stays in a local config file.
- **Continue on your phone.** Bind to your LAN, scan the QR code, and pick up the same session on another device.

## Quick start

You need **Node.js 20+** and an API key for either **Anthropic** or an **OpenAI Chat Completions-compatible** endpoint.

```bash
npx claude-react-web
```

The server starts on `http://127.0.0.1:3456` and opens your browser. On first launch a setup wizard asks for your API key and optional base URL, then walks you through models, MCP import, and notifications.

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

You can also skip the wizard and write the credentials yourself. They live in `~/.claude-react-web/config.json`:

```json
{
  "authToken": "sk-ant-...",
  "baseUrl": "https://api.anthropic.com"
}
```

`authToken` is sent as a Bearer token, so it works with the official APIs and with compatible gateways (point `baseUrl` at the relay). [CONFIG.md](./CONFIG.md) documents every field, and [`config.example.json`](./config.example.json) is a starting template.

## Features

### Chat and sessions

- Three panels side by side by default (configurable up to five), organised into reorderable groups
- Live streaming over one multiplexed WebSocket per tab, with status for thinking, writing, and tool use
- **Steer mid-turn:** messages you send while the agent works are injected into the running turn
- Paste or drop images, and attach files as chips (up to 20 per message)
- Full-text message search, a question outline that jumps to any earlier prompt, AI recaps, and next-prompt suggestions
- Scheduled sends, composer snippets, `@file` mentions, and slash-command discovery
- A command palette (`Cmd/Ctrl+K`) and a full set of [keyboard shortcuts](./docs/manual.en.md#11-keyboard-shortcuts)

### Agents and background work

- Watch subagents in flight: the swarm pill expands into per-agent progress, current tool, and elapsed time
- Move a running task to the background with `Ctrl+B` and follow the task list live
- An embedded terminal per session
- Sessions keep working while you switch panels

### Control and safety

- Approval-gated tool calls in the default mode. A denial carries your reason back to the model, which re-plans instead of aborting
- Plan mode with review-and-take-over; `Shift+Tab` cycles permission modes (auto-accept, bypass)
- Interrupt any turn; switch model, permission mode, extended thinking, or effort mid-conversation
- **Per-turn file changes:** a changed-files card and diff for every turn, plus rewind to any message with a dry-run preview first

### Git and workspace

- Branch and dirty / ahead / behind status in every panel header, and a full panel for status, diff, branches, and stashes
- Stage, unstage, discard, commit, stash, checkout, and abort merges or rebases without leaving the app
- AI-written commit messages based on your actual diff
- Opt-in **git worktree per session**, so parallel agents don't touch each other's files

### Extensibility

- **MCP:** global and per-session servers, runtime reconnect and toggle, inline OAuth
- **Skills:** search and install from skills.sh or GitHub, with update checks
- Claude plugins, hooks, and custom agents, managed per session
- **App Plugins (Mods):** install from a marketplace or a local directory to add menus, commands, settings, and panels

### Access and operations

- LAN access with a QR code, protected by an access token
- Optional login auto-start (`claude-react-web daemon install`) that keeps the server supervised in the background
- Per-session cost, token, and context usage, plus a performance panel and structured logs
- Dark, light, and system themes with selectable skins
- `doctor` for environment checks and `update` for upgrades

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/manual/ch3-transcript.png" alt="Transcript with tool cards" width="100%"><br><b>Transcript &amp; tool cards</b><br><sub>Collapsible tool calls, thinking lines, and per-turn cost — <a href="./docs/manual.en.md#3-conversations-and-messages">manual §3</a></sub></td>
    <td width="50%"><img src="docs/screenshots/manual/ch6-subagent.png" alt="Subagents in flight" width="100%"><br><b>Subagents in flight</b><br><sub>Launch an agent, keep working, follow it live — <a href="./docs/manual.en.md#6-background-tasks-and-subagents">manual §6</a></sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/manual/ch5-permission-dialog.png" alt="Tool permission dialog" width="100%"><br><b>Tool permission dialog</b><br><sub>Approve once, for the session, or deny with a reason — <a href="./docs/manual.en.md#5-permissions-and-safety">manual §5</a></sub></td>
    <td width="50%"><img src="docs/screenshots/manual/ch7-git-panel.png" alt="Git panel" width="100%"><br><b>Git panel</b><br><sub>Stage, commit, branch, stash, and generate messages — <a href="./docs/manual.en.md#7-git-integration">manual §7</a></sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/manual/ch8-app-plugins.png" alt="App Plugins marketplace" width="100%"><br><b>App Plugins (Mods)</b><br><sub>Marketplace or local installs — <a href="./docs/manual.en.md#8-extending-it-mcp-plugins-agents-skills-hooks">manual §8</a></sub></td>
    <td width="50%"><img src="docs/screenshots/manual/ch9-usage.png" alt="Session usage and cost" width="100%"><br><b>Session usage &amp; cost</b><br><sub>Tokens, cache, and spend per session — <a href="./docs/manual.en.md#9-settings">manual §9</a></sub></td>
  </tr>
</table>

📖 The **[user manual](./docs/manual.en.md)** tours every screen with screenshots ([中文版](./docs/manual.zh-CN.md)).

## FAQ

**Can I sign in with a Claude Pro / Max subscription?**

No. Authentication is API-key only. There is no OAuth or subscription sign-in.

**Does it work with third-party or self-hosted gateways?**

Yes. A profile can target the Anthropic Messages API or an OpenAI Chat Completions-compatible endpoint (`protocol`). Set `baseUrl` to the gateway; `authToken` is sent as a Bearer token.

**Do I need Claude Code installed?**

No. The agent loop is built in. If you have old Claude Code transcripts, they stay readable and are converted to the app's own log format the first time you resume or fork them. The original file is never modified.

**Where is my data stored?**

Under `~/.claude-react-web/`: `config.json`, `sessions.json`, and one event log per session. Use `--state-dir` to move it.

**Port 3456 is already in use.**

Start with `-p <port>` or set `CRW_PORT`.

**Something else is wrong.**

Run `claude-react-web doctor`, then check the [troubleshooting chapter](./docs/manual.en.md#12-troubleshooting) of the manual.

## Security and privacy

- The server binds to `127.0.0.1` by default. Binding to any other host (for example `--host 0.0.0.0`) requires a web access token, which is generated for you if you don't pass `--token`. The startup banner prints a token-bearing URL and a QR code.
- Requests must address the server by loopback, a LAN interface IP, or the bound host. To use an mDNS `.local` name, bind with `--host <that-hostname>`. A tunnel or reverse proxy must rewrite `Host` to `127.0.0.1:<port>` and strip or rewrite `Origin` to `http://127.0.0.1:<port>`.
- Your `authToken` is read from the local config file and sent only to the `baseUrl` you configure. Besides agent turns, the server uses it for session recaps, AI commit messages, compaction summaries, the auto-classifier, the App Plugin `ai.request` broker, and the settings connection test.
- The app collects no telemetry. It contacts the npm registry to check for updates at startup and every 12 hours; set `updateCheckIntervalMs` to `0` to stop the periodic check.

## CLI reference

| Flag                           | Description                                                                                                                               |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `-p, --port <port>`            | Server port (default: `3456`, or `$CRW_PORT`)                                                                                             |
| `--host <host>`                | Bind host (default: `127.0.0.1`). Non-loopback hosts require an access token; see [Security](#security-and-privacy)                       |
| `--token <token>`              | Web access token. Visitors pass it once via `/?token=<token>`, then a cookie is set. Can also be pinned as `accessToken` in `config.json` |
| `-o, --open` / `--no-open`     | Open a browser on start (default: open)                                                                                                   |
| `--cwd <path>`                 | Default workspace for new sessions (also pre-fills the new-session form)                                                                  |
| `--model <name>`               | Default model advertised to new sessions (informational)                                                                                  |
| `--state-dir <path>`           | Where session metadata and `config.json` live (default: `~/.claude-react-web`)                                                            |
| `--config <path>`              | Use `config.json` at an explicit path, e.g. to share one config across worktrees                                                          |
| `--dev` / `--no-dev`           | Register the dev-only `appdebug` tools. Default: on from TypeScript source, off for `dist/cli.mjs`                                        |
| `--disable-app-plugins`        | Turn off the App Plugins (Mods) subsystem                                                                                                 |
| `--safe-mode`                  | Load App Plugins without background subprocesses (static UI contributions only)                                                           |
| `-V, --version` / `-h, --help` | Print version / help                                                                                                                      |

### Subcommands

Without a subcommand the web server starts. Subcommands manage the same persisted config the UI edits, so they work headless and in scripts. Common flags: `--json` for structured output, `--yes` to confirm destructive verbs, `--state-dir <path>` for a non-default state dir.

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

`claude-react-web <command> --help` prints the flags for each command.

<details>
<summary>Environment variables</summary>

Anthropic credentials come from `config.json`, never from environment variables. The variables below tune the server and are all optional.

| Variable                    | What it does                                                                                                               | Default     |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `CRW_PORT`                  | Server port when `--port` is not given                                                                                     | `3456`      |
| `CLAUDE_CONFIG_DIR`         | Claude config directory the app reads for legacy transcripts, `settings.json` (opt-in hooks bridge), and user-scope skills | `~/.claude` |
| `LOG_LEVEL`                 | Log verbosity (`error` / `warn` / `info` / `debug` / `trace`)                                                              | `info`      |
| `LOG_SCOPES`                | Comma-separated scope filter for logs (`*` matches all)                                                                    | all scopes  |
| `DEBUG_SESSION`             | `1` forces `LOG_LEVEL=debug` (back-compat alias)                                                                           | —           |
| `EVENT_LOOP_PROBE`          | `0` disables the event-loop stall probe                                                                                    | enabled     |
| `EVENT_LOOP_PROBE_MS`       | Event-loop probe sample interval, in milliseconds                                                                          | `5000`      |
| `EVENT_LOOP_PROBE_QUIET_MS` | Blocking threshold above which a probe window is reported                                                                  | `100`       |
| `METRICS`                   | `0` disables metrics collection (`GET /api/metrics` returns an empty snapshot)                                             | enabled     |

An `ANTHROPIC_API_KEY` in the `env` block of `~/.claude/settings.json` is offered only as a setup pre-fill; it never authenticates a request.

Set `CLAUDE_CONFIG_DIR` on the server process. A per-session `env.CLAUDE_CONFIG_DIR` is rejected, because it would split one session away from every reader. Project-scope skills always stay under `<cwd>/.claude/skills`.

</details>

## Contributing

Issues and pull requests are welcome. Run the full check before opening a PR:

```bash
npm install
npm run dev      # server on :3456 (tsx watch) + Vite on :5174 with /api proxied
npm run verify   # typecheck + lint + agent-notes check + tests + build
```

| Script              | What it does                                                                                |
| ------------------- | ------------------------------------------------------------------------------------------- |
| `npm run dev`       | Hot-reloading server and Vite dev server side by side                                       |
| `npm run build`     | `vite build` → `dist/client` and esbuild → `dist/cli.mjs`                                   |
| `npm run typecheck` | `tsc --noEmit` across the app, Node, desktop, browser-test, type-test, packages, and plugin configs |
| `npm run lint`      | ESLint (includes `react-hooks`)                                                             |
| `npm test`          | Vitest: server tests in Node, client tests in happy-dom                                     |
| `npm run desktop`   | Build and launch the Electron desktop app                                                   |
| `npm run release`   | Bump, changelog, tag, and push; see [RELEASING.md](./RELEASING.md)                          |

The suite has more than 1,000 test files. Add tests alongside behaviour changes.

Commits follow [Conventional Commits](https://www.conventionalcommits.org/) (`type(scope): subject`), enforced by a `commit-msg` hook and by CI. Record user-visible changes under `[Unreleased]` in [CHANGELOG.md](./CHANGELOG.md) as you go.

## Disclaimer

**This is an unofficial, community-built project.** It is not affiliated with, endorsed by, or sponsored by Anthropic. "Claude" and "Claude Code" are trademarks of Anthropic PBC. You are responsible for making sure your use complies with Anthropic's terms of service and usage policies.

## License

[MIT](./LICENSE)
