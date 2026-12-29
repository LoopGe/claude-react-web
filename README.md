<div align="center">

<h1>claude-react-web</h1>

<p><b>Run and steer AI coding agents from your browser or desktop.</b></p>

<p>
  <a href="https://www.npmjs.com/package/claude-react-web"><img src="https://img.shields.io/npm/v/claude-react-web.svg" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/claude-react-web"><img src="https://img.shields.io/npm/dm/claude-react-web.svg" alt="npm downloads"></a>
  <a href="https://github.com/LoopGe/claude-react-web/actions/workflows/ci.yml"><img src="https://github.com/LoopGe/claude-react-web/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D20-green.svg" alt="Node.js 20+"></a>
</p>

<p>
  <a href="#quick-start">Quick start</a> ·
  <a href="#features">Features</a> ·
  <a href="#cli">CLI</a> ·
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

claude-react-web is a local web and desktop UI for AI coding agents. It supports Anthropic Messages API and OpenAI Chat Completions-compatible endpoints and runs the agent loop in-process.

## Quick start

Requires **Node.js 20+** and an API key for **Anthropic** or an **OpenAI Chat Completions-compatible** endpoint.

```bash
npx claude-react-web
```

The server starts at `http://127.0.0.1:3456` and opens your browser. On first launch, the setup wizard creates a profile and configures models, MCP import, and notifications.

Other installs: `npm i -g claude-react-web`, a [desktop installer](https://github.com/LoopGe/claude-react-web/releases) for macOS / Windows / Linux, or from source (`git clone`, `npm install`, `npm run build`, `npm run start`).

Profiles live in `~/.claude-react-web/config.json`; [CONFIG.md](./CONFIG.md) documents every field, and the [user manual](./docs/manual.en.md) covers the UI.

## Features

- Persistent sessions, groups, search, AI recaps, and prompt suggestions.
- Streaming tool calls, subagents, background tasks, Agent Team, embedded terminal, and mid-turn steering.
- Approval-gated tools, plan review, process sandbox, per-turn file changes, and file rewind.
- Git workbench with AI commit messages and optional per-session worktrees.
- MCP, skills, plugin marketplaces, hooks, custom agents, App Plugins, and project memory.
- LAN access with a QR code and token, desktop app, usage stats, diagnostics, and themes.

## CLI

`claude-react-web --help` lists server flags (`--port`, `--host`, `--token`, `--cwd`, `--model`, `--state-dir`, `--config`, `--safe-mode`, …). Non-loopback hosts require a web access token.

Management subcommands: `mcp`, `app-plugin`, `config`, `sessions`, `daemon`, `doctor`, `update`, and `sandbox`; each supports `--help`.

## Contributing

```bash
npm install
npm run dev      # server :3456 + Vite :5174
npm run verify   # typecheck, lint, tests, build
```

See [AGENTS.md](./AGENTS.md) for repository architecture and conventions; record user-visible changes in [CHANGELOG.md](./CHANGELOG.md).

## License

[MIT](./LICENSE). This is an unofficial community project, not affiliated with Anthropic. "Claude" and "Claude Code" are trademarks of Anthropic PBC.
