<div align="center">

<h1>claude-react-web</h1>

<p><b>在浏览器或桌面端运行并驾驭 AI 编程 Agent。</b></p>

<p>
  <a href="https://www.npmjs.com/package/claude-react-web"><img src="https://img.shields.io/npm/v/claude-react-web.svg" alt="npm 版本"></a>
  <a href="https://www.npmjs.com/package/claude-react-web"><img src="https://img.shields.io/npm/dm/claude-react-web.svg" alt="npm 下载量"></a>
  <a href="https://github.com/LoopGe/claude-react-web/actions/workflows/ci.yml"><img src="https://github.com/LoopGe/claude-react-web/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D20-green.svg" alt="Node.js 20+"></a>
</p>

<p>
  <a href="#快速开始">快速开始</a> ·
  <a href="#功能">功能</a> ·
  <a href="#命令行">命令行</a> ·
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

claude-react-web 是 AI 编程 Agent 的本地 Web 与桌面界面。支持 Anthropic Messages API 和 OpenAI Chat Completions 兼容协议，Agent 循环在服务进程内直接运行。

## 快速开始

需要 **Node.js 20+** 和一份 **Anthropic** 或 **OpenAI Chat Completions 兼容协议**的 API key。

```bash
npx claude-react-web
```

服务会在 `http://127.0.0.1:3456` 启动并打开浏览器。首次启动时，设置向导会创建一个 profile，并配置模型、导入 MCP 和开启通知。

其他安装方式：`npm i -g claude-react-web`、从 [GitHub Releases](https://github.com/LoopGe/claude-react-web/releases) 下载 macOS / Windows / Linux 桌面安装包，或从源码运行（`git clone`、`npm install`、`npm run build`、`npm run start`）。

Profile 保存在 `~/.claude-react-web/config.json`；全部字段见 [CONFIG.md](./CONFIG.md)，界面说明见[用户手册](./docs/manual.zh-CN.md)。

## 功能

- 持久化会话、分组、搜索、AI 摘要和提示词预测。
- 流式工具调用、子代理、后台任务、Agent Team、内置终端和运行中插话。
- 工具授权、Plan 审阅、进程沙箱、按轮次查看文件变更和文件回退。
- Git 工作台、AI 提交信息和可选的会话级 worktree。
- MCP、技能、插件市场、Hooks、自定义 Agent、App Plugins 和项目记忆。
- 局域网扫码访问与令牌、桌面端、用量统计、诊断和主题。

## 命令行

`claude-react-web --help` 列出服务端参数（`--port`、`--host`、`--token`、`--cwd`、`--model`、`--state-dir`、`--config`、`--safe-mode` 等）。绑定非回环地址时需要 Web 访问令牌。

管理子命令：`mcp`、`app-plugin`、`config`、`sessions`、`daemon`、`doctor`、`update` 和 `sandbox`，均支持 `--help`。

## 参与贡献

```bash
npm install
npm run dev      # 服务端 :3456 + Vite :5174
npm run verify   # typecheck、lint、测试、构建
```

仓库架构与约定见 [AGENTS.md](./AGENTS.md)；面向用户的改动请记录在 [CHANGELOG.md](./CHANGELOG.md)。

## 许可证

[MIT](./LICENSE)。本项目为非官方社区作品，与 Anthropic 无隶属关系。"Claude" 与 "Claude Code" 是 Anthropic PBC 的商标。
