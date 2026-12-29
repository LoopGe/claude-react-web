<div align="center">

<h1>claude-react-web</h1>

<p><b>在浏览器或桌面端运行并驾驭 AI 编程 Agent —— 多会话、权限可控、深度集成 Git。</b></p>

<p>
  <a href="https://www.npmjs.com/package/claude-react-web"><img src="https://img.shields.io/npm/v/claude-react-web.svg" alt="npm 版本"></a>
  <a href="https://www.npmjs.com/package/claude-react-web"><img src="https://img.shields.io/npm/dm/claude-react-web.svg" alt="npm 下载量"></a>
  <a href="https://github.com/LoopGe/claude-react-web/actions/workflows/ci.yml"><img src="https://github.com/LoopGe/claude-react-web/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D20-green.svg" alt="Node.js 20+"></a>
  <a href="#参与贡献"><img src="https://img.shields.io/badge/PRs-welcome-brightgreen.svg" alt="欢迎 PR"></a>
</p>

<p>
  <a href="#快速开始">快速开始</a> ·
  <a href="#功能">功能</a> ·
  <a href="#常见问题">常见问题</a> ·
  <a href="#命令行参考">命令行</a> ·
  <a href="#参与贡献">参与贡献</a> ·
  <a href="./CHANGELOG.md">更新日志</a>
</p>

<p>
  <a href="./README.md">English</a> · <b>简体中文</b> ·
  <a href="./docs/manual.zh-CN.md">用户手册</a>
</p>

</div>

<p align="center">
  <img src="docs/screenshots/manual/ch1-overview.png" alt="claude-react-web 界面" width="100%" />
</p>

<!-- 维护提示：本文件与 README.md 一一对应，改动请同步两份。 -->

claude-react-web 是 AI 编程 Agent 的本地 Web 与桌面界面。支持 Anthropic Messages API 和 OpenAI Chat Completions 兼容协议，Agent 循环在服务进程内直接运行（无需 CLI 子进程），会话持久化到本地磁盘。一条 `npx` 命令即可同时提供 Hono API 和 React 客户端。

## 快速开始

需要 **Node.js 20+** 和一份 **Anthropic** 或 **OpenAI Chat Completions 兼容协议**的 API key。

```bash
npx claude-react-web
```

服务会在 `http://127.0.0.1:3456` 启动并打开浏览器。首次启动时，设置向导会创建一个 profile，并引导配置模型、导入 MCP 和开启通知。也可以直接编辑 `~/.claude-react-web/config.json`（`profiles`）；全部字段见 [CONFIG.md](./CONFIG.md)。

<details>
<summary>其他安装方式</summary>

**全局安装**

```bash
npm i -g claude-react-web
claude-react-web
```

**桌面应用。** 每个 [GitHub Release](https://github.com/LoopGe/claude-react-web/releases) 都附带 macOS（`.dmg`）、Windows（`.exe`）和 Linux（`.AppImage`）安装包。macOS 版本未签名，首次打开时 Gatekeeper 会要求确认。

**源码运行**

```bash
git clone https://github.com/LoopGe/claude-react-web.git
cd claude-react-web
npm install
npm run build
npm run start
```

</details>

## 功能

- **会话：** 持久化历史、会话分组、侧栏置顶与排序、全文搜索、问题大纲、AI 摘要和下一句提示词预测。
- **Agent 循环：** 流式回复、工具卡片、子代理、后台任务、Agent Team（多代理协作）、内置终端，以及运行中插话。
- **审阅与安全：** 工具调用授权（允许一次 / 本会话允许 / 拒绝并说明理由）、Plan 审阅、进程沙箱、对话中途切换模型/权限/思考/Effort、按轮次查看文件变更，以及带 dry-run 预览的文件回退。
- **Git：** 状态、diff、分支、stash、暂存/提交/丢弃、中止 merge/rebase、AI 提交信息，以及可选的会话级 git worktree。
- **可扩展性：** MCP 服务器、技能、Claude 插件市场、Hooks、自定义 Agent、App Plugins（市场、本地目录或 `/create-plugin`）和项目记忆。
- **输入：** 图片与文件（每条消息最多 20 个）、`@文件` 引用、斜杠命令、快捷短语、定时发送和自动化任务。
- **访问与运维：** 局域网扫码访问与访问令牌、可选开机自启、按会话统计费用/Token/上下文、诊断与日志、主题/皮肤、`doctor` 和 `update`。

每个界面的详细说明见[用户手册](./docs/manual.zh-CN.md)（[English](./docs/manual.en.md)）。

## 常见问题

**能用 Claude Pro / Max 订阅登录吗？**
不能。只支持 API key 认证，没有 OAuth 或订阅登录。

**能接第三方或自建网关吗？**
可以。Profile 支持 Anthropic Messages API，也支持 OpenAI Chat Completions 兼容端点（按 `protocol` 选择）。把 `baseUrl` 设为网关地址，`authToken` 会以 Bearer token 发送。

**需要先安装 Claude Code 吗？**
不需要，Agent 循环是内置的。已有的 Claude Code 会话记录仍可读取，首次 resume 或 fork 时会转换为本应用自己的日志格式，原文件不会被改动。

**数据存在哪里？**
在 `~/.claude-react-web/` 下：`config.json`、`sessions.json`，以及每个会话一份事件日志。用 `--state-dir` 可以换位置。

**3456 端口被占用，或遇到其他问题？**
用 `-p <port>`（或 `CRW_PORT`）启动，运行 `claude-react-web doctor`，并查看手册的[常见问题与排错](./docs/manual.zh-CN.md#12-常见问题与排错)一章。

## 安全与隐私

- 服务默认绑定 `127.0.0.1`。绑定到其他地址（例如 `--host 0.0.0.0`）时必须有 Web 访问令牌，未传 `--token` 会自动生成。
- 请求必须通过回环地址、局域网网卡 IP 或绑定的主机名访问服务。隧道或反向代理需要把 `Host` 改写为 `127.0.0.1:<port>`，并去掉或改写 `Origin` 为 `http://127.0.0.1:<port>`。
- `authToken` 只保存在本地配置文件中，且只发往你配置的 `baseUrl`。服务端还会用它做会话摘要、AI 提交信息、压缩摘要、自动分类、App Plugin 的 `ai.request` 代理以及连接测试。
- 不收集遥测。应用会在启动时和每 12 小时访问 npm registry 检查更新；把 `updateCheckIntervalMs` 设为 `0` 可关闭。

## 命令行参考

| 参数 | 说明 |
| --- | --- |
| `-p, --port <port>` | 服务端口（默认 `3456`，或 `$CRW_PORT`） |
| `--host <host>` | 绑定地址（默认 `127.0.0.1`）；非回环地址必须有访问令牌 |
| `--token <token>` | Web 访问令牌，首次通过 `/?token=<token>` 提供（或配置 `accessToken`） |
| `-o, --open` / `--no-open` | 启动时是否打开浏览器（默认打开） |
| `--cwd <path>` | 新会话的默认工作目录 |
| `--model <name>` | 向新会话通告的默认模型 |
| `--state-dir <path>` | 状态目录（默认 `~/.claude-react-web`） |
| `--config <path>` | 指定 `config.json` 路径 |
| `--dev` / `--no-dev` | 注册仅供开发的 `appdebug` 工具 |
| `--disable-app-plugins` | 关闭 App Plugins 子系统 |
| `--safe-mode` | 加载 App Plugins 但不启动后台子进程 |
| `-V, --version` / `-h, --help` | 打印版本 / 帮助 |

### 子命令

不带子命令即启动 Web 服务。子命令管理的是界面编辑的同一份持久化配置，支持 `--json`、`--yes` 和 `--state-dir <path>`。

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

### 环境变量

Anthropic/OpenAI 凭证只从 `config.json` 读取，从不读环境变量。可选的服务端调节项：`CRW_PORT`（端口）、`CLAUDE_CONFIG_DIR`（Claude 配置目录，默认 `~/.claude`）、`LOG_LEVEL` / `LOG_SCOPES`（日志）、`METRICS=0`（关闭指标采集）、`EVENT_LOOP_PROBE=0`（关闭事件循环探针）。其余调节项见 [CONFIG.md](./CONFIG.md)。

## 参与贡献

```bash
npm install
npm run dev      # 服务端 :3456（tsx watch）+ Vite :5174
npm run verify   # typecheck + lint + agent-notes + i18n/installer 检查 + 测试 + 构建
```

`npm run build` 构建 `dist/client` 和 `dist/cli.mjs`；`npm run desktop` 构建并启动 Electron 桌面应用；`npm run release` 升版本、写更新日志、打 tag 并推送（见 [RELEASING.md](./RELEASING.md)）。测试套件有 1000 多个测试文件，行为变更请一并补测试。

提交信息遵循 [Conventional Commits](https://www.conventionalcommits.org/)（`type(scope): subject`），由 `commit-msg` hook 和 CI 强制检查。面向用户的改动请记录在 [CHANGELOG.md](./CHANGELOG.md) 的 `[Unreleased]` 段。

仓库架构与约定见 [AGENTS.md](./AGENTS.md)。

## 免责声明

**本项目为非官方社区作品**，与 Anthropic 无隶属、背书或赞助关系。"Claude" 与 "Claude Code" 是 Anthropic PBC 的商标。请自行确保你的使用符合 Anthropic 的服务条款及使用政策。

## 许可证

[MIT](./LICENSE)
