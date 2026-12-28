<div align="center">

<h1>claude-react-web</h1>

<p><b>在浏览器里运行并驾驭 AI 编程 Agent —— 多会话、权限可控、深度集成 Git。</b></p>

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
  <a href="#界面截图">界面截图</a> ·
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

claude-react-web 是 AI 编程 Agent 的本地浏览器与桌面界面，支持 Anthropic Messages API 和 OpenAI Chat Completions 兼容协议。一条 `npx` 命令启动一个服务，同时提供 API 和 React 客户端，让你在浏览器标签页里使用编程 Agent。

每个会话在服务进程内运行自己的 Agent 循环。工具调用、子代理、打断、切换模型和权限都在进程内完成，没有 CLI 子进程，也不需要额外安装二进制。

## 为什么选 claude-react-web？

- **会话不随终端消失。** 对话保存在磁盘上，重启后可以恢复。默认三栏并排（最多五栏），随时回到任意会话。
- **真正的 Agent，不是聊天套壳。** 工具调用、子代理、后台任务、Plan 模式、MCP、Hooks、技能都在。少数尚未在界面开放的 CLI 能力列在[手册附录](./docs/manual.zh-CN.md#附录界面尚未开启的能力)。
- **每个动作执行前都看得见。** 默认模式下每次工具调用都会弹出对话框：允许一次、本会话允许，或拒绝并说明理由。Plan 审阅和按轮次的文件回退提供了反悔的余地。
- **一切留在你的机器上。** 单进程、单端口，无需账号，无遥测。API key 只存在本地配置文件里。
- **手机上接着用。** 绑定局域网后扫码，即可在另一台设备上继续同一个会话。

## 快速开始

需要 **Node.js 20+** 和一份 API key（**Anthropic** 或 **OpenAI Chat Completions 兼容协议**均可）。

```bash
npx claude-react-web
```

服务会在 `http://127.0.0.1:3456` 启动并打开浏览器。首次启动会出现设置向导，填写 API key 和可选的 Base URL，再依次配置模型、导入 MCP、开启通知。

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

也可以跳过向导，自己写入凭证。凭证位于 `~/.claude-react-web/config.json`：

```json
{
  "authToken": "sk-ant-...",
  "baseUrl": "https://api.anthropic.com"
}
```

`authToken` 以 Bearer token 形式发送，因此官方 API 和兼容网关都能用（把 `baseUrl` 指向中转即可）。全部字段见 [CONFIG.md](./CONFIG.md)，[`config.example.json`](./config.example.json) 可作为起点模板。

## 功能

### 对话与会话

- 默认三栏并排（可配置到五栏），按可拖动排序的分组组织
- 每个标签页一条多路复用 WebSocket 实时推送，显示思考、输出、工具调用等状态
- **运行中插话：** Agent 工作时发出的消息会注入正在进行的这一轮
- 粘贴或拖入图片，文件以附件标签发送（每条消息最多 20 个）
- 消息全文搜索、可跳回任意历史提问的问题大纲、AI 摘要、下一句提示词预测
- 定时发送、输入框快捷短语、`@文件` 引用、斜杠命令自动发现
- 命令面板（`Cmd/Ctrl+K`）和一整套[快捷键](./docs/manual.zh-CN.md#11-快捷键)

### Agent 与后台任务

- 实时观察子代理：聚合胶囊可展开为每个代理的进度、当前工具和耗时
- 用 `Ctrl+B` 把运行中的任务转入后台，并实时跟踪任务列表
- 每个会话内置终端
- 切换面板时会话照常推进

### 权限与安全

- 默认模式下工具调用需要授权。拒绝时附带的理由会回传给模型，模型会重新规划而不是中断
- Plan 模式支持审阅后接管；`Shift+Tab` 循环切换权限模式（auto-accept、bypass）
- 随时打断任意一轮；对话中途切换模型、权限模式、扩展思考或 Effort
- **按轮次的文件变更：** 每轮都有变更文件卡片和 diff，可回退到任意消息，回退前先给出 dry-run 预览

### Git 与工作区

- 每个面板标题栏显示分支和 dirty / ahead / behind 状态，另有完整面板展示状态、diff、分支和 stash
- 不离开应用即可 stage、unstage、discard、commit、stash、checkout，以及中止 merge / rebase
- 依据真实 diff 由 AI 撰写提交信息
- 可选的**会话级 git worktree**，让并行的 Agent 互不干扰彼此的文件

### 可扩展性

- **MCP：** 全局与会话级服务器、运行时重连和启停、内联完成 OAuth
- **技能：** 从 skills.sh 或 GitHub 搜索安装，并检查更新
- Claude 插件、Hooks、自定义 Agent，均按会话管理
- **App Plugins（Mods）：** 从市场或本地目录安装，为应用添加菜单、命令、设置和面板

### 访问与运维

- 局域网扫码访问，由访问令牌保护
- 可选的开机自启（`claude-react-web daemon install`），在后台托管运行服务
- 按会话统计费用、Token 和上下文用量，另有性能面板和结构化日志
- 深色、浅色、跟随系统主题，支持多套皮肤
- `doctor` 检查环境，`update` 检查升级

## 界面截图

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/manual/ch3-transcript.png" alt="对话与工具卡片" width="100%"><br><b>对话与工具卡片</b><br><sub>可折叠的工具调用、思考行与每轮开销 —— <a href="./docs/manual.zh-CN.md#3-对话与消息">手册 §3</a></sub></td>
    <td width="50%"><img src="docs/screenshots/manual/ch6-subagent.png" alt="运行中的子代理" width="100%"><br><b>运行中的子代理</b><br><sub>派发后继续干活，实时跟踪结果 —— <a href="./docs/manual.zh-CN.md#6-后台任务与子代理">手册 §6</a></sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/manual/ch5-permission-dialog.png" alt="工具授权对话框" width="100%"><br><b>工具授权对话框</b><br><sub>允许一次、本会话允许，或拒绝并说明理由 —— <a href="./docs/manual.zh-CN.md#5-权限与安全">手册 §5</a></sub></td>
    <td width="50%"><img src="docs/screenshots/manual/ch7-git-panel.png" alt="Git 面板" width="100%"><br><b>Git 面板</b><br><sub>暂存、提交、切分支、stash 与生成提交信息 —— <a href="./docs/manual.zh-CN.md#7-git-集成">手册 §7</a></sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/manual/ch8-app-plugins.png" alt="App Plugins 市场" width="100%"><br><b>App Plugins（Mods）</b><br><sub>市场安装或本地目录安装 —— <a href="./docs/manual.zh-CN.md#8-扩展mcp插件agent技能hooks">手册 §8</a></sub></td>
    <td width="50%"><img src="docs/screenshots/manual/ch9-usage.png" alt="会话用量与费用" width="100%"><br><b>会话用量与费用</b><br><sub>每个会话的 Token、缓存与花费 —— <a href="./docs/manual.zh-CN.md#9-设置">手册 §9</a></sub></td>
  </tr>
</table>

📖 **[用户手册](./docs/manual.zh-CN.md)** 逐屏介绍每个界面，配有截图（[English](./docs/manual.en.md)）。

## 常见问题

**能用 Claude Pro / Max 订阅登录吗？**

不能。只支持 API key 认证，没有 OAuth 或订阅登录。

**能接第三方或自建网关吗？**

可以。Profile 支持 Anthropic Messages API，也支持 OpenAI Chat Completions 兼容端点（按 `protocol` 选择）。把 `baseUrl` 设为网关地址，`authToken` 会以 Bearer token 发送。

**需要先安装 Claude Code 吗？**

不需要，Agent 循环是内置的。已有的 Claude Code 会话记录仍可读取，首次 resume 或 fork 时会转换为本应用自己的日志格式，原文件不会被改动。

**数据存在哪里？**

在 `~/.claude-react-web/` 下：`config.json`、`sessions.json`，以及每个会话一份事件日志。用 `--state-dir` 可以换位置。

**3456 端口被占用了。**

用 `-p <port>` 启动，或设置 `CRW_PORT`。

**遇到其他问题。**

先运行 `claude-react-web doctor`，再查看手册的[常见问题与排错](./docs/manual.zh-CN.md#12-常见问题与排错)一章。

## 安全与隐私

- 服务默认绑定 `127.0.0.1`。绑定到其他地址（例如 `--host 0.0.0.0`）时必须有 Web 访问令牌，未传 `--token` 会自动生成。启动横幅会打印带令牌的 URL 和二维码。
- 请求必须通过回环地址、局域网网卡 IP 或绑定的主机名访问服务。想用 mDNS `.local` 名称访问，请用 `--host <该主机名>` 绑定。隧道或反向代理需要把 `Host` 改写为 `127.0.0.1:<port>`，并去掉 `Origin` 或改写为 `http://127.0.0.1:<port>`。
- `authToken` 从本地配置文件读取，只发往你配置的 `baseUrl`。除 Agent 对话外，服务端还会用它做会话摘要、AI 提交信息、压缩摘要、自动分类、App Plugin 的 `ai.request` 代理，以及设置中的连接测试。
- 应用不收集遥测。它会在启动时和每 12 小时访问 npm registry 检查更新；把 `updateCheckIntervalMs` 设为 `0` 可停止定期检查。

## 命令行参考

| 参数                           | 说明                                                                                                           |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `-p, --port <port>`            | 服务端口（默认 `3456`，或 `$CRW_PORT`）                                                                        |
| `--host <host>`                | 绑定地址（默认 `127.0.0.1`）。非回环地址必须有访问令牌，见[安全与隐私](#安全与隐私)                            |
| `--token <token>`              | Web 访问令牌。访问者首次通过 `/?token=<token>` 提供后写入 Cookie。也可在 `config.json` 中用 `accessToken` 固定 |
| `-o, --open` / `--no-open`     | 启动时是否打开浏览器（默认打开）                                                                               |
| `--cwd <path>`                 | 新会话的默认工作目录（同时预填新建会话表单）                                                                   |
| `--model <name>`               | 向新会话通告的默认模型（仅提示性质）                                                                           |
| `--state-dir <path>`           | 存放会话元数据与 `config.json` 的目录（默认 `~/.claude-react-web`）                                            |
| `--config <path>`              | 指定 `config.json` 的路径，例如在多个 worktree 间共用一份配置                                                  |
| `--dev` / `--no-dev`           | 注册仅供开发的 `appdebug` 工具。默认：从 TypeScript 源码运行时开启，`dist/cli.mjs` 下关闭                      |
| `--disable-app-plugins`        | 关闭 App Plugins（Mods）子系统                                                                                 |
| `--safe-mode`                  | 加载 App Plugins 但不启动后台子进程（仅静态界面贡献）                                                          |
| `-V, --version` / `-h, --help` | 打印版本 / 帮助                                                                                                |

### 子命令

不带子命令即启动 Web 服务。子命令管理的是界面编辑的同一份持久化配置，因此可以在无界面环境和脚本中使用。通用参数：`--json` 输出结构化结果，`--yes` 确认破坏性操作，`--state-dir <path>` 指定非默认状态目录。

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

`claude-react-web <command> --help` 打印各命令的参数。

<details>
<summary>环境变量</summary>

Anthropic 凭证只从 `config.json` 读取，从不读环境变量。下面的变量用于调节服务端，全部可选。

| 变量                        | 作用                                                                                 | 默认值      |
| --------------------------- | ------------------------------------------------------------------------------------ | ----------- |
| `CRW_PORT`                  | 未传 `--port` 时的服务端口                                                           | `3456`      |
| `CLAUDE_CONFIG_DIR`         | 应用读取的 Claude 配置目录：旧会话记录、`settings.json`（可选 hooks 桥）与用户级技能 | `~/.claude` |
| `LOG_LEVEL`                 | 日志级别（`error` / `warn` / `info` / `debug` / `trace`）                            | `info`      |
| `LOG_SCOPES`                | 按作用域过滤日志，逗号分隔（`*` 匹配全部）                                           | 全部作用域  |
| `DEBUG_SESSION`             | 设为 `1` 等价于 `LOG_LEVEL=debug`（向后兼容别名）                                    | —           |
| `EVENT_LOOP_PROBE`          | 设为 `0` 关闭事件循环阻塞探针                                                        | 开启        |
| `EVENT_LOOP_PROBE_MS`       | 事件循环探针采样间隔（毫秒）                                                         | `5000`      |
| `EVENT_LOOP_PROBE_QUIET_MS` | 阻塞超过该时长（毫秒）的采样窗口才会上报                                             | `100`       |
| `METRICS`                   | 设为 `0` 关闭指标采集（`GET /api/metrics` 返回空快照）                               | 开启        |

`~/.claude/settings.json` 的 `env` 块中的 `ANTHROPIC_API_KEY` 只用作设置页预填，不会用于认证任何请求。

`CLAUDE_CONFIG_DIR` 请设置在服务端进程上。会话级的 `env.CLAUDE_CONFIG_DIR` 会被拒绝，否则单个会话会与其他读方脱节。项目级技能始终位于 `<cwd>/.claude/skills`。

</details>

## 参与贡献

欢迎提交 Issue 和 Pull Request。提 PR 前请跑一遍完整检查：

```bash
npm install
npm run dev      # 服务端 :3456（tsx watch）+ Vite :5174（已代理 /api）
npm run verify   # typecheck + lint + agent-notes 检查 + 测试 + 构建
```

| 脚本                | 作用                                                                                    |
| ------------------- | --------------------------------------------------------------------------------------- |
| `npm run dev`       | 热重载服务端与 Vite 开发服务器并行                                                      |
| `npm run build`     | `vite build` → `dist/client` 与 esbuild → `dist/cli.mjs`                                |
| `npm run typecheck` | 对应用、Node、桌面端、浏览器测试、类型测试、packages 和 plugins 各套 tsconfig 执行 `tsc --noEmit` |
| `npm run lint`      | ESLint（含 `react-hooks`）                                                              |
| `npm test`          | Vitest：服务端测试跑在 Node，客户端测试跑在 happy-dom                                   |
| `npm run desktop`   | 构建并启动 Electron 桌面应用                                                            |
| `npm run release`   | 升版本、写更新日志、打 tag 并推送，见 [RELEASING.md](./RELEASING.md)                    |

测试套件有 1000 多个测试文件。行为变更请一并补测试。

提交信息遵循 [Conventional Commits](https://www.conventionalcommits.org/)（`type(scope): subject`），由 `commit-msg` hook 和 CI 强制检查。面向用户的改动请随手记录在 [CHANGELOG.md](./CHANGELOG.md) 的 `[Unreleased]` 段。

## 免责声明

**本项目为非官方社区作品**，与 Anthropic 无隶属、背书或赞助关系。"Claude" 与 "Claude Code" 是 Anthropic PBC 的商标。请自行确保你的使用符合 Anthropic 的服务条款及使用政策。

## 许可证

[MIT](./LICENSE)
