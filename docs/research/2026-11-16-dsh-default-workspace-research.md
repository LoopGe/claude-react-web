# DSH 默认工作区实现调研

> 2026-11-16。对象：`D:\codes\deepseek-harness`（下称 **DSH**）最新 `master` 的
> Web/Desktop 首次启动默认 Workspace，以及它与普通 Session cwd、启动目录回退、应用状态目录的关系。
>
> **版本与拉取记录**：调研前工作树干净，当前分支 `master`，upstream 为 `origin/master`，
> remote 为 `https://github.com/deepseek-ai/deepseek-harness.git`。从
> `fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159` 执行 `git pull --ff-only` 成功，最终固定在
> **`39163dd30f703a79079e2d2446545cff3c453738`**（2026-11-13，merge PR #8422）。拉取后仍为
> `master...origin/master`，无本地改动。未 stash、reset、discard，也未修改 DSH 工作树。
>
> DSH 事实只使用其当前 checkout 的源码、测试、仓库内官方文档和设计记录；§12 的 CRW 对照使用本仓源码与实际运行的聚焦测试。
> DSH 路径与行号均以以上 commit 为准，CRW 版本在 §12 单独标注。
> 本次 DSH 部分是静态源码调研：阅读了相关测试，但**未运行** DSH 测试、构建或 UI。文档与代码不一致时以代码为准。

---

## 0. 一句话结论与术语边界

**Web/Desktop 首次使用且没有任何 Workspace/Session 历史时，DSH 在 Host 账户的系统 Documents 下创建并登记
`<Documents>/deepseek-harness/default-workspace`，随后让首个空白 Session 的原始 cwd 指向这个共享目录；
应用自身的状态和 Workspace 登记信息则另存于 `$DSH_HOME`（默认 `~/.dsh`），不放在该工作区内。**

必须先分开四个概念：

| 概念 | 当前实现 | 关键证据 |
|---|---|---|
| **首次使用默认 Workspace 根目录** | `<系统 Documents>/deepseek-harness/default-workspace`；由 Host 解析、创建并 `realpath` 后登记 | `packages/api/workspace-controller/src/default-directory.ts:37-78`；`packages/workspace/workspace/src/index.ts:263-291` |
| **Session 原始项目目录** | 创建时优先取所选 `workspace.path`，写入不可变 `SessionHeader.cwd`；默认 Workspace 下多个 Session 可共用同一目录，没有 per-session 子目录 | `packages/api/session-controller/src/commands.ts:120-158`；`packages/workspace/workspace/src/entity.ts:110-150` |
| **Session 当前有效工作目录** | 初始为 header cwd，之后可由 `working_directory`/SDK 改动并持久化为 `working-directory/change`；它不改写 Workspace 归属或原始沙箱根 | `packages/session/working-directory/src/index.ts:52-67,98-107,136-143,188-195,217-237`；`docs/subsystems/working-directory.md:5-15` |
| **应用状态目录** | `$DSH_HOME`，默认 `~/.dsh`；Workspace 登记默认在 `~/.dsh/storages/workspace.json`，Session 日志根默认为 `~/.dsh/sessions` | `packages/util/home-paths/src/index.ts:11-18,66-72,125-137`；`packages/bundle/base/cordis.patch.yml:138-141,175-190`；`packages/storage/storage-json/src/single-unit.ts:21-35` |

另有一个容易混淆的 **Host 启动目录回退**：未指定 Workspace/cwd 的 Session 使用 `process.cwd()`；
无 header cwd 时的 working-directory fallback 和 sandbox fallback 也使用启动目录。它不是首次使用默认 Workspace 的
Documents 路径。详见 §7。

---

## 1. 配置项、环境变量与 CLI 参数

### 1.1 默认 Workspace 的直接配置

`WorkspaceController.Config` 只有两个与首次使用目录有关的字段（`packages/api/workspace-controller/src/index.ts:36-45,58-61`）：

| 配置 | 默认值 | 代码语义 |
|---|---|---|
| `documentsDirectory?: string` | 未设置，查询 Host OS 的 Documents | 指定后跳过 OS 查询；必须是完全限定路径，不能是相对路径、Windows drive-relative 或仅 `\rooted` 路径；不做 `~` 展开 |
| `documentsLookupTimeoutMs?: number` | `10000` | OS Documents 查询的正整数毫秒上限；与调用方 signal 合并取消 |

配置校验发生在 controller 构造时（同文件 `:71-76`），Documents 查询在 `initializeDefault` 内通过
`AbortSignal.any([signal, timeout])` 限时（`:95-111`）。仓库配置目录也列出同一合同
（`docs/config-catalog.md:345-362`）。

**没有找到专门的 `DSH_WORKSPACE` / `DSH_DEFAULT_WORKSPACE` 环境变量，也没有 `--workspace`、`--cwd` 或
`--documents-directory` 这类 shipped CLI 参数。** Web app 的参数只有 host/port/TLS/public URL/trusted host/no-open
（`apps/cli/reference/README.md:36-46`）。部署覆盖方式是现有 Cordis 配置层：profile `cordis.patch.yml`、
`$DSH_HOME/cordis.patch.yml` 或 repeatable `--patch`；后层替换目标行的整个 `config`，不是深合并
（`apps/cli/reference/README.md:11-15,28-34`）。Web bundle 默认挂载 `workspace-controller`，但未替它写死
`documentsDirectory`（`packages/bundle/web-app/cordis.patch.yml:157-160`）。

注意：源码里出现的 `DSH_WORKSPACE` 属于 experimental webworker VFS，`DSH_WORKSPACE_UPDATE_*` 属于 Desktop
更新测试，均不是本功能的目录覆盖变量（`packages/experimental/webworker-runtime/src/storage/paths.ts:20`；
`apps/desktop/scripts/test-workspace-updates.ts:64`）。

### 1.2 `$DSH_HOME` 只改变应用状态根，不改变默认 Workspace 的 Documents 路径

`home-paths` 定义 `DSH_HOME` 与默认目录名 `.dsh`（`packages/util/home-paths/src/index.ts:11-18`）：

- helper 的优先级是 **显式 configured 参数 > 非空白 `$DSH_HOME` > `~/.dsh`**；
- 支持 `~`、`~/...`、`~\...` 展开，最后经 `resolve()` 变成绝对路径；
- 空白/纯空白 `$DSH_HOME` 视为未设置；
- 默认根就是 Node `homedir()` + `.dsh`，三个桌面 OS 都走同一规则
  （同文件 `:66-72,82-109,124-137`；测试 `packages/util/home-paths/tests/home-paths.spec.ts:29-58`）。

CLI 启动调用 `resolveDshHome()` 时没有额外的 home flag（`apps/cli/src/profile-boot.ts:333`），所以普通 CLI 场景
实际就是 `$DSH_HOME` 或 `~/.dsh`。`documentsDirectory` 与 `$DSH_HOME` 是两套独立输入；设置后者不会把默认工作区
移动到 `$DSH_HOME` 下。

---

## 2. 各 OS 的准确默认路径与解析规则

核心函数是 `defaultWorkspaceDirectory()`（`packages/api/workspace-controller/src/default-directory.ts:37-78`）。
它只返回候选绝对路径，**自身不创建目录**；固定末两段为 `deepseek-harness/default-workspace`，固定 leaf 常量见
`packages/api/workspace-controller/src/default-workspace.ts:9-16`。

| Host OS | Documents 获取方式 | 默认合成路径 | 特殊处理 |
|---|---|---|---|
| **Windows** | 隐藏运行 `powershell.exe -NoLogo -NoProfile -NonInteractive`，调用 `[Environment]::GetFolderPath(MyDocuments, DoNotVerify)` | `<MyDocuments>\deepseek-harness\default-workspace`；普通未重定向账户通常是 `%USERPROFILE%\Documents\deepseek-harness\default-workspace`，但代码以 OS 返回值为准 | 支持重定向和 UNC Documents；拒绝 `C:relative`、`\rooted` 和普通相对路径；用 `win32.normalize/join` |
| **macOS** | 隐藏运行 `osascript`，求 `POSIX path of (path to documents folder from user domain without folder creation)` | `<Documents>/deepseek-harness/default-workspace`，通常为 `/Users/<user>/Documents/deepseek-harness/default-workspace` | 查询明确“不创建 folder”；用 POSIX path 规则 |
| **Linux** | 隐藏运行 `xdg-user-dir DOCUMENTS` | `<xdg DOCUMENTS>/deepseek-harness/default-workspace` | 空输出或规范化后等于 home 表示 XDG Documents 被禁用，直接报 `system Documents directory is unavailable`；**不会猜 `~/Documents`** |
| **其他平台** | 无自动查询分支 | 仅显式 `documentsDirectory` 可绕过系统查询 | 未配置时抛 `system Documents directory is unavailable on <platform>` |

三个平台及 Unicode/空格/重定向路径由 `packages/api/workspace-controller/tests/default-directory.host.spec.ts:5-47`
覆盖。历史设计也明确拒绝“查询失败就 fallback 到 `<home>/Documents`”，因为那会选一个未验证的位置
（`.agents/notes/archived/feature/2026-09-20-default-workspace.md:24-30`）。

**远程 Web 同样使用 Host 账户的 Documents，而不是浏览器所在机器。** 这是 controller 的 Host 职责和官方合同
（`packages/api/workspace-controller/README.md:31-45`；历史设计 `:32-36`）。

---

## 3. 首次启动端到端调用链

### 3.1 Host 初始化 Workspace（此步不创建 Session）

```text
Browser UiWorkspaceService.watchNavigation / restoreSelection
  → initializeDefaultWorkspace
  → Client WorkspaceController.initializeDefault
  → ClientWorkspaceModel.initializeDefault
  → Remote workspace.initializeDefault
  → Host WorkspaceController.initializeDefault
  → WorkspaceRegistry.initializeDefault(resolveDirectory)
  → defaultWorkspaceDirectory(config, signal)
  → mkdir(recursive) → realpath → createCanonical(..., firstUse=true)
```

准确位置：

1. UI 等 Workspace 与 Session 基线都 ready，且两者均为空时才尝试首次初始化
   （`packages/client/ui-workspace/src/client/navigation.ts:431-457,465-490`）。
2. Client service/model 调用 Remote 并合并 Host 返回的权威 row
   （`packages/api/workspace-controller/src/client/service.ts:136-140`；
   `packages/api/workspace-controller/src/client/model.ts:104-113`）。
3. Host controller 注入 Documents policy，调用 registry
   （`packages/api/workspace-controller/src/index.ts:95-112`）。
4. Registry 创建目录、规范化并持久化登记
   （`packages/workspace/workspace/src/index.ts:263-291,533-605`）。

`initializeDefault` 本身**只准备 Workspace，不创建 Session、不发消息**
（`packages/api/workspace-controller/src/index.ts:95-102`；测试
`packages/api/workspace-controller/tests/workspace-controller.host.spec.ts:594-603`）。

### 3.2 Client 接着创建/复用空白 Session

Host row 返回后，UI `connectWorkspace`：

- 优先复用同 Workspace、未归档、preset 匹配的空白 Session；
- 否则调用 `sessions.create({ workspaceId, ... })`；
- 选中返回的 Session 后 composer 才可编辑，**不会自动提交消息**
  （`packages/client/ui-workspace/src/client/navigation.ts:208-269,478-503`；
  `packages/client/ui-workspace/README.md:90-100`）。

完整 Web e2e 验证：首次启动只生成一个 Workspace 和一个无用户消息的空白 Session；reload 复用同一 Session；
发送后 `session.header.cwd === workspace.path`，路径正好是测试 Documents 下的固定目录
（`apps/web/tests/default-workspace.e2e.ts:18-71`）。

---

## 4. 首次使用资格、目录创建与失败语义

### 4.1 资格判定不是“侧栏看起来为空”

`WorkspaceRegistry.initializeDefault` 的规则（`packages/workspace/workspace/src/index.ts:263-291`）：

1. 若 durable `defaultWorkspaceId` 已存在，直接返回对应 entity，**不再查询 Documents**；登记已删除时返回 `undefined`。
2. 初次创建要求同时满足：
   - `workspaceIds` 为空；
   - `archivedSessionIds` 为空；
   - live Session store 为空；
   - persistent Session headers 为空。
3. Session store 不存在会抛错，不能把“peer 不可用”当成“无历史”。
4. Documents resolver 在 registry mutation queue 内执行；目录准备后再检查一次 live/persistent Session，防止等待 I/O 时
   另一入口已经创建 Session。
5. 非空 Workspace、任何 live/persisted/archived/cwd-less Session 都使自动初始化返回 `undefined`，由用户自行选目录。

对应测试在 `packages/workspace/workspace/tests/workspace.spec.ts:1386-1540`，覆盖并发只查询一次、隐藏历史、
目录准备期间出现 Session、无 Session store、删除后的 marker 等。

### 4.2 创建与 canonicalization

通过资格后（同文件 `:284-290`）：

- 要求候选路径完全限定，然后 `mkdir(path, { recursive: true })`；
- 已存在的目录和其中内容原样复用；
- 同位置是普通文件时创建失败，不写 Workspace/default marker；
- `realpathNormalize` 经 `fs.realpath` 解析尾斜杠、`..` 和 symlink，登记 canonical path；
- 初始 title 取**请求路径**的 leaf，而非 canonical target 的 leaf，因此默认 symlink 仍叫 `default-workspace`；
- 创建通过 `pendingMutation` + table/global 两段持久化提交，`defaultWorkspaceId` 与首次登记一起写入
  （`:533-605`；path 规则 `packages/workspace/workspace/src/paths.ts:9-57`）。

普通 `workspaceRegistry.create(path)` 与首次初始化不同：它要求目录**已经存在**，不会代为创建
（`packages/workspace/workspace/src/index.ts:239-261`）。

### 4.3 失败、取消与重试

- Documents 查询、mkdir、realpath 或登记失败会向 Remote 调用方传播；UI 显示一次短暂 warning toast，引导
  “Choose workspace”，本次启动不因后续 list 通知而自动重试
  （`packages/client/ui-workspace/src/client/navigation.ts:497-503`；
  `packages/client/ui-workspace/src/client/locales.ts:144`；e2e `apps/web/tests/default-workspace.e2e.ts:97-144`）。
- 失败时 default marker 未设置，下次启动可重试；但**目录解析成功后已经创建的目录不会因后续登记失败或调用取消而回滚**
  （`packages/workspace/workspace/README.md:62-69`；测试 `workspace.spec.ts:1531-1538`）。
- 一旦目录解析成功，caller cancellation 不会撤销创建/登记；Documents lookup 本身则可被 signal/timeout 取消
  （`packages/api/workspace-controller/README.md:40-45`）。
- lookup 在 registry mutation queue 内，其他 Workspace mutation 可能等待至 lookup timeout。

---

## 5. Workspace/Session 的持久化与隔离

### 5.1 Workspace 登记存哪里

`workspaceDomainSpec` 是 `name: 'workspace'`、version 2，包含 `workspaces` table 与 global state；global 中有
`defaultWorkspaceId`、`workspaceIds`、archive/pin set 和 pending mutation
（`packages/workspace/workspace/src/spec.ts:45-84`）。

shipped base composition 把 JSON storage root 固定为 `dshHomePath('storages')`
（`packages/bundle/base/cordis.patch.yml:175-190`）。workspace spec 未指定 layout，domain 默认是 `single`
（`packages/storage/storage-domain/src/spec.ts:34-47,148-162`），JSON backend 将 single unit 写到
`<root>/<name>.json`（`packages/storage/storage-json/src/single-unit.ts:21-35`），所以默认实际路径为：

```text
~/.dsh/storages/workspace.json
```

若 `$DSH_HOME` 被覆盖，则相应变为 `$DSH_HOME/storages/workspace.json`。Session JSONL 根另为
`$DSH_HOME/sessions`（`packages/bundle/base/cordis.patch.yml:138-141`）。这些都不在
`Documents/deepseek-harness/default-workspace` 内。

### 5.2 默认身份持久，删除登记不等于重置首次使用

- 成功创建后，重复调用复用 durable identity，重命名不会丢失它；不会再次做 Documents lookup。
- 删除默认 Workspace 的 registration 时，`defaultWorkspaceId` 被保留；之后即使列表为空也**不会再自动创建另一个默认工作区**。
  Web e2e 明确覆盖“explicitly deleted default absent on startup”
  （`apps/web/tests/default-workspace.e2e.ts:146-163`；registry 测试
  `packages/workspace/workspace/tests/workspace.spec.ts:1448-1460`）。
- 如果用户仅在 OS 中删除默认目录、但保留登记，重复 `initializeDefault` 只返回已登记 entity，**不会重建目录**；
  `Workspace.status()` 只报告 `missing-dir`，不改 record（`packages/workspace/workspace/src/entity.ts:181-188`）。
- 删除 registration 只移除项目记录与顺序，不删目录、文件、live Session 或持久日志；原 Session 变为 Ungrouped。
  之后手工重新添加同目录会得到一个新 Workspace，旧 Session 不自动回归
  （`packages/workspace/workspace/src/index.ts:319-329,608-651`；
  `packages/workspace/workspace/README.md:71-79,163-175`）。

### 5.3 默认目录不是 per-session 沙箱或 worktree

Workspace 模型允许同一 canonical path 下挂多个 Session；`attachSession` 只验证 header cwd canonical 后等于
Workspace path，并把 Session prepend 到同一账号列表（`packages/workspace/workspace/src/entity.ts:102-150`）。
没有为每个 Session 分配独立子目录。

`workspace-write` 沙箱在每次调用时以**不可变 `session.header.cwd`** 为 workspaceRoot；只有无 header cwd 的
Session/agentless call 才用配置的启动目录 fallback（`packages/sandbox/sandbox-policy/src/index.ts:95-117,196-229`）。
因此默认 Workspace 确实成为这些 Session 的写入边界，但它是**共享边界**，不是 Session 间文件隔离。

Git worktree 是另一个显式、experimental、默认关闭的可选 bundle，可让同一 Session 进入独立 checkout；
默认 Workspace 初始化不调用它。其 checkout 默认位于 `<current checkout>/.agents/worktrees/<name>`，文件和 branch
离开时常保留，archive cleanup 也有独立条件（`docs/subsystems/worktrees.md:3-17`；
`packages/experimental/worktree/README.md:25-43`）。不能把这层可选能力当成默认工作区隔离。

---

## 6. Session、fork、子代理和定时任务如何继承或覆盖

### 6.1 普通 Session：Workspace 优先，显式 cwd 其次，启动目录兜底

`SessionCommandController.create` 禁止同时传 `workspaceId` 和 `cwd`，随后按以下顺序选 cwd：

```ts
const cwd = workspace?.path ?? request.cwd ?? this.defaultCwd
```

其中 `this.defaultCwd` 在 `SessionController.init` 中固定为 `process.cwd()`。创建后，如果选了 Workspace，还会
`workspace.attachSession(sessionId)` 再验证 canonical cwd
（`packages/api/session-controller/src/commands.ts:103-158`；
`packages/api/session-controller/src/index.ts:190-196`）。

所以：

- 从默认 Workspace 新建：继承其 canonical path；
- 从其他 Workspace 新建：继承其他 Workspace path；
- API 直接传 cwd：使用显式 cwd，不会自动加入默认 Workspace；
- 两者都不传：使用 Host 启动目录， Ungrouped；
- 不存在“默认 Workspace path 覆盖同请求里的显式 cwd”的隐式合并，二者同时提供会直接 400。

### 6.2 当前 cwd 可以变，原始项目/归属不变

`working-directory` projection 初始读 `header.cwd`，后续 `working-directory/change` 改有效目录
（`packages/session/working-directory/src/index.ts:98-107`）。`set()` 可把后续相对文件操作、新进程、指令发现等
切到另一目录，但：

- immutable header 仍是原项目；
- Workspace membership 仍按 header；
- sandbox writable root 仍按 header；
- 已存在 terminal/persistent shell 保持自己的进程 cwd；
- 当前目录消失时优先恢复原项目，原项目也不可用则报错，**不会改选或重建默认 Workspace**
  （同文件 `:136-195,201-237`；`docs/subsystems/working-directory.md:5-15`）。

无原始 header cwd 的 Session 才使用 `workingDirectory.defaultDirectory ?? process.cwd()`
（`packages/session/working-directory/src/index.ts:69-95,136-143`）。

### 6.3 Fork：继承原始 cwd 和 Workspace 账号

fork 用 `source.header.cwd` 设置 child 的**原始项目目录**，并先找源 Session 直接所属的
Workspace；若源是 subagent，则沿 lineage 找祖先所属 Workspace，最后 attach child
（`packages/api/session-controller/src/commands.ts:264-311,569-579`）。

同时，`buildForkSeed` 会复制截至 `atSeq` 的完整事件前缀，所以 cut 之前的 `working-directory/change` 也进入 child，
projection 据此恢复其在 cut 点的**当前有效目录**；cut 之后父 Session 的改目录不会继承
（`packages/core/session/src/fork.ts:10-29`；`packages/api/session-controller/src/commands.ts:230-265`）。
因此“继承原始 cwd”与“继承 cut 点有效 cwd”是两件事，不能只用 header 判断 fork 后实际工作的目录。

### 6.4 子代理：默认继承父的“当前有效目录”，但保留原始项目

Subagent manager 在 admission 时：

- 未传 `cwd`：以父的 `workingDirectory.ensure(parent)` 当前有效目录为起点，解析 `'.'`；
- 相对 `cwd`：相对父的当前有效目录解析；
- 绝对 `cwd`：直接使用显式值
  （`packages/subagent/subagent/src/manager.ts:494-500`）。

本地 child 的 `SessionHeader.cwd` 仍保留父的 original project；其有效 cwd 可以是 admission 时继承/覆盖的目录，
冷恢复也读自己的 directory log。测试同时验证：父之后再改 cwd 不影响已启动 child，child header 仍为 origin
（`packages/subagent/subagent/tests/working-directory.spec.ts:50-88`；官方说明
`docs/subsystems/subagent.md:7-12`）。

### 6.5 定时/自动化任务：UI 默认选默认 Workspace，但可覆盖

手动创建任务的 UI：

- Workspace 下拉项的 value 是 canonical `workspace.path`；
- 初始 cwd 选择 **stored title 仍为 `default-workspace`** 的 Workspace，否则第一个 Workspace，再否则空字符串；
- 用户可改选其他 Workspace；
- 从“现有 Session”切到新建 Session 目标时也用这个初始 cwd
  （`packages/client/ui-schedule/src/client/TaskEditorFields.tsx:33-50,113-121,159-190`；
  `packages/client/ui-schedule/src/client/TaskDetail.tsx:202-215`）。

这里是 UI 的 title 判断，不是读取 durable `defaultWorkspaceId`：默认 Workspace 被重命名后，初始选择退化为列表第一项；
任何用户手工采用且标题恰为 `default-workspace` 的目录也会被当作该 UI 默认项。

**当前文档与代码在此处有不一致。** `default-workspace.ts:18-23` 和
`packages/api/workspace-controller/README.md:38` 称同名标题除显示外“没有其他行为依赖”，但上述
`TaskEditorFields.tsx:36-45` 明确用它选择定时任务的初始 cwd。以代码为准：该标题不改变 Workspace 的 durable
identity 或首次初始化资格，却会影响定时任务编辑器的初始目录选择。

任务 delivery 通过 `sessionController.create({ sessionId, cwd?, agentPreset? })` 创建目标 Session；省略 cwd 时回到
§6.1 的 Host 启动目录，指定 cwd 时使用该目录。若该 cwd 已登记为 Workspace，runtime 再 `resolveByPath(cwd)` 并
attach；attach 失败只 log warning，不阻止提醒投递（`packages/schedule/schedule/src/runtime.ts:418-451,465-501`）。
`new_once` 创建后复用目标，`new` 每次创建新 Session；两者都不是另建一个任务专属工作区根。

---

## 7. “调用目录是默认 workspace root”与 Documents 默认工作区的关系

CLI README 写有 “The invoking directory is the default workspace root”
（`apps/cli/README.md:20`），CLI reference 也说 base-backed modes 使用 invoking directory
（`apps/cli/reference/README.md:131-135`）。结合当前代码，它指的是以下三条 **fallback/deployment root**：

1. `SessionCommandController` 在未给 Workspace/cwd 时使用 `process.cwd()`
   （`packages/api/session-controller/src/index.ts:190-196`；`commands.ts:133`）；
2. `working-directory` 对无原始目录 Session 的默认 fallback 是 `process.cwd()`
   （`packages/session/working-directory/src/index.ts:69-95`）；
3. base composition 把 sandbox policy 的 fallback `workspaceRoot` 配为 `process.cwd()`，正常有 Session header 时仍被
   header cwd 覆盖（`packages/bundle/base/cordis.patch.yml:237-247`；
   `packages/sandbox/sandbox-policy/src/index.ts:196-229`）。

它**不推翻** Web 首次启动的 Documents 路径。当前 controller、registry 与 e2e 都明确创建
`<Documents>/deepseek-harness/default-workspace`。因此阅读文档时必须把“默认 workspace root（启动目录兜底）”
与“Default Workspace（首次使用创建的 durable Workspace）”当作不同语义，而不是同一路径的两个名字。

---

## 8. UI 与日志展示

### 8.1 名称和路径

- 磁盘目录与 stored title 固定为语言中立的 `default-workspace`，切语言不会产生第二个目录
  （`packages/api/workspace-controller/src/default-workspace.ts:9-16`）。
- `workspaceDisplayTitle(title, localizedDefault)` 只在 title 恰好等于该常量时显示读者语言下的 Default workspace；
  其他 title 原样显示。用户手工采用/重命名为同名的普通 Workspace 也会得到同样标签。这不改变 durable identity
  或首次初始化资格，但定时任务 UI 也用这个 title 选择初始目录，见 §6.5 的文档/代码差异
  （同文件 `:18-30`；`packages/api/workspace-controller/README.md:36-38`；
  `packages/client/ui-schedule/src/client/TaskEditorFields.tsx:41-45`）。
- hero chip、Workspace picker、侧栏 row/hover/search/rename/delete 都走同一显示规则；hero 还负责在 Session/Workspace
  尚未 ready 时避免把已删除目录名闪回（`packages/client/ui-conversation/src/client/skeleton/ConversationContent.tsx:89-108`；
  `packages/client/ui-workspace/README.md:96-100`）。
- Workspace hover card 显示 title、path、创建时间；POSIX home 下可缩写为 `~`
  （`packages/client/ui-workspace/src/client/rows/Rows.tsx:175-188,348-355`）。
  Picker 在同名项需要区分时显示路径 suffix，并用 native tooltip 带完整 path
  （`packages/client/ui-workspace/src/client/WorkspacePicker.tsx:114-141`）。
- 定时任务编辑器的 Workspace 项同时显示标题和 `PathLabel` 路径
  （`packages/client/ui-schedule/src/client/TaskEditorFields.tsx:159-164`）。

### 8.2 错误与日志

- 默认创建失败是 warning toast：英文 `Unable to create default workspace. Use Choose workspace to select a folder.`，
  中文 `无法创建默认工作区，请通过“选择工作区”选择文件夹`；失败时不创建 composer，用户可从 Choose workspace
  打开 composed folder picker 恢复（`apps/web/tests/default-workspace.e2e.ts:97-144`；
  `apps/web/tests/expected/default-workspace/failure.expected.md:1`）。
- 默认 Workspace 初始化成功后，如果 Session 创建失败，Workspace 登记仍保留；普通 Session restoration error
  走 `console.warn('initial Session restoration failed:', reason)`
  （`packages/client/ui-workspace/src/client/navigation.ts:445-451`；
  `packages/client/ui-workspace/README.md:96-100`）。
- 定时任务 Session attach Workspace 失败由 Host 以 `ctx.logger.warn` 记录，但 delivery 继续
  （`packages/schedule/schedule/src/runtime.ts:482-501`）。
- 在 `WorkspaceController.initializeDefault` / `WorkspaceRegistry.initializeDefault` 的正常成功路径上，当前源码没有
  专门的“default workspace created at …”日志；路径主要由 durable record、Remote projection 和上述 UI 呈现。
  初始化错误通过 Remote 与 toast 传播，而不是静默 fallback 到另一个目录。

---

## 9. 清理与保留策略

### 9.1 产品内操作

| 操作 | 默认工作区目录/文件 | Workspace 登记 | Session 日志 |
|---|---|---|---|
| 删除 Workspace registration | **全部保留** | 删除 row/order，但保留 `defaultWorkspaceId`，禁止再次自动初始化 | 保留，Session 变 Ungrouped |
| 从 OS 删除目录 | 用户自己删除 | record 保留，status 可变 `missing-dir`；初始化不会自动重建 | 保留；已有归属在 missing-dir 特例下保留 |
| 首次初始化中途失败 | 已创建目录可能保留 | 未成功提交则允许重试 | 此步尚未创建 Session |
| 删除/卸载应用状态 | 不在默认清理脚本范围 | 随 `$DSH_HOME` 删除才消失 | 随 `$DSH_HOME` 删除才消失 |

核心非破坏性合同见 `packages/workspace/workspace/src/index.ts:319-329` 与
`packages/workspace/workspace/README.md:71-79,163-175`。

### 9.2 Desktop 卸载

官方卸载清理脚本删除 `$HOME/.dsh` / `%USERPROFILE%\.dsh` 和 Desktop app-data/cache，但**没有列出
`Documents/deepseek-harness/default-workspace`**；Windows 卸载器通常还保留 Harness home，脚本才是可选的显式清理
（`docs/user/guide/desktop-uninstall-cleanup.md:16-60`）。因此：

- 普通删除 Workspace、卸载应用本身都不会清掉用户工作区文件；
- 用户若手动清除 `$DSH_HOME` 后重新安装，历史/default marker 消失，首次初始化资格可重新成立；已有 Documents
  默认目录会被复用而不是清空；
- 自定义 `$DSH_HOME` 不在官方脚本的自动删除范围，需要用户单独检查。

Optional experimental worktree 的 archive cleanup 只针对它创建的 Git checkout，且保留 branch；它不是默认 Workspace
的清理机制（`packages/experimental/worktree/README.md:35-43,87-94`）。

---

## 10. 关键测试证据索引

本次未执行测试，以下是仓库内对当前行为的直接 pin：

- OS Documents 解析、UNC、空格/Unicode、XDG disabled、非法路径：
  `packages/api/workspace-controller/tests/default-directory.host.spec.ts:5-47`。
- Host Remote 创建/复用默认 Workspace、不创建 Session、跳过不合格首次使用：
  `packages/api/workspace-controller/tests/workspace-controller.host.spec.ts:585-613`。
- Registry 并发、目录复用、失败重试、删除 marker、历史资格、symlink title、准备期间竞态：
  `packages/workspace/workspace/tests/workspace.spec.ts:1386-1540`。
- 完整 Web 首次启动/reload/首条消息、picker、目录冲突、显式删除后不重建：
  `apps/web/tests/default-workspace.e2e.ts:18-164`。
- 子代理 cwd 继承、显式覆盖和冷恢复：
  `packages/subagent/subagent/tests/working-directory.spec.ts:50-88`。

---

## 11. 不确定性与范围限制

1. **未做运行时验证**：没有执行 DSH 测试、安装、Desktop 卸载或真实 OS Documents 重定向；Windows/macOS/Linux 的
   结论来自当前实现和测试预期，不是本机运行日志。
2. **路径中的 `<Documents>` 是 OS 返回值，不应硬编码为 home/Documents**：Windows 可重定向/UNC，Linux 可自定义或禁用；
   “通常路径”只是便于理解的例子。
3. **默认 JSON 文件路径基于 shipped base composition**：部署可替换 storage backend/root，因此
   `~/.dsh/storages/workspace.json` 是默认组合，不是所有自组 Host 的强制位置。
4. **“没有专门环境变量/CLI flag/成功日志”是当前 commit 的检索结论**：已查 launcher/app 参数、配置 catalog、
   workspace 相关源码；不推断未来版本或第三方 patch 不会新增入口。
5. 前十一节只陈述 DSH 实现，不把 DSH 的 Workspace 组织模型等同于 Git worktree、进程 sandbox 或 Session
   持久化格式；claude-react-web 的对照与建议集中在下一节。

---

## 12. 对 claude-react-web 的启示

CRW 对照固定在 `3f39c4e500704116a9083584b09e3f0ec0bd5d6d`；以下路径相对
`D:\codes\claude-react-web`，行号也以该 commit 为准。本节只把源码已证实的行为写为现状，后续改造均为建议，未修改实现。

### 12.1 CRW 已经有统一默认 cwd，不需要再复制一套

| 入口/层级 | 当前行为 | 证据 |
|---|---|---|
| Web CLI | `--cwd` 非空时作为 host 默认值，否则使用 `process.cwd()`；从哪个目录启动就默认在哪个项目工作是有意语义 | `server/cli/args.ts:63-65,128-132`；`server/default-cwd.ts:97-108`；`server/cli.ts:120-129` |
| Desktop | 启动时先 `chdir(homedir())`，再从持久化 Session 中选最近且仍存在的 cwd；没有可用历史时回退到 home | `desktop/main.ts:240-282`；`server/default-cwd.ts:37-70` |
| 单一默认值 | `createServerContext` 只解析一次，`GET /config`、`GET /config/full`、`GET /fs/home` 和 Session 创建共享 `serverDefaultCwd()` | `server/bootstrap.ts:203-213`；`server/default-cwd.ts:110-135`；`server/fs-routes.ts:66-74` |
| 新建表单 | 拖拽传入的 `initialCwd` 优先，其次是浏览器 recent cwd，最后才是服务端默认值 | `src/components/session-list/NewSessionDialog.tsx:65-76`；对应测试 `NewSessionDialog.test.tsx:895-921` |
| 真正创建 | `POST /sessions` 对省略、空字符串或纯空白 cwd 注入同一默认值；显式 cwd 不变 | `server/routes/sessions.ts:406-412`；`server/default-cwd.ts:73-95` |
| 状态目录 | Web 默认 `~/.claude-react-web`；Desktop 默认 `<Electron userData>/state`，均独立于普通 Session cwd | `server/persistence.ts:169-173`；`desktop/main.ts:273-282` |
| 隔离 | 新建时勾选 `isolateWorktree` 才创建 `<stateDir>/worktrees/<sessionId>` 和 `crw/...` 分支；默认关闭，非 Git 或无 commit 的目录不能使用 | `server/session-manager.ts:1847-1869`；`server/session-worktree.ts:38-40,90-115`；`src/components/session-list/NewSessionDialog.tsx:664-693` |

因此，若需求只是“新建会话应有合理默认目录”，CRW 已具备完整链路，无需引入 DSH 的 WorkspaceController、
WorkspaceRegistry 或 durable `defaultWorkspaceId`。CRW 的 `groupId` 是 UI 分组输入，创建时会从 POST body 中移除，
不是文件系统 Workspace 身份（`src/App.tsx:1960-1967`）。

本次实际运行了 `server/default-cwd.test.ts`、`server/routes/sessions-create-cwd.test.ts` 和
`server/fs-routes.test.ts`：3 个文件、62 个测试全部通过。这验证的是 CRW 当前默认 cwd 行为，不是 DSH 测试。

### 12.2 建议只补“Desktop 首次使用的应用自有目录”

如果真实需求是“首次打开 Desktop，不选项目也能进入一个安全的空白工作区”，建议做一个小改动：

1. **保留 Web 的 `process.cwd()` 语义。** 不要把 CLI 用户从当前项目重定向到 Documents。
2. **只替换 Desktop 的无历史 fallback。** 将目前的 `homedir()` 改为
   `<Documents>/claude-react-web/default-workspace`；有可用最近项目时仍优先最近项目。Desktop 可直接使用
   Electron `app.getPath('documents')`，不必复制 DSH 的 PowerShell/osascript/xdg 查询层。
3. **只对应用自有的默认目录自动 `mkdir({ recursive: true })`，随后 `realpath`。** 普通显式 cwd 仍要求目录已经存在，
   不能因为用户拼错路径就静默新建另一个项目。目录创建或规范化失败应显示错误并保留目录选择入口，不猜测
   `~/Documents`，也不悄悄换到 home。
4. **沿用现有单一默认值链路。** `GET /config`、`GET /fs/home`、新建表单和 `POST /sessions` 已读取同一来源；
   主要改动应落在 `desktop/main.ts` 的 fallback 解析及可测试的纯 helper，而不是另加一套前端默认路径。
5. **不把共享默认目录描述成隔离。** 多个未隔离 Session 会共享该目录；需要独立 checkout 时继续使用现有显式
   worktree 选项。默认工作区与 worktree 是两种正交能力。

建议路径有意放在用户可见的 Documents，而不是 `~/.claude-react-web` 或 Desktop `userData/state`：stateDir 用于配置、
索引、日志和应用管理的 worktree，重置或清理应用状态不应顺便成为用户代码的存放位置。这与 DSH 将
Documents 工作区和 `$DSH_HOME` 分开的设计一致。

### 12.3 最小方案不复制 DSH 的 Workspace 生命周期

上述方案只借鉴**路径、首次使用创建和失败可见性**，不新增 Workspace Registry。因此它不会自动获得 DSH 的
canonical-path Workspace 身份、Workspace/Session 有序归属，或“删除默认 Workspace 登记后永不自动重建”的语义。
CRW 若只按 Session 历史判断首次使用，删除全部 Session 后仍可能再次选择并复用同一默认目录；已有文件不会被清空，
但产品文案不能宣称与 DSH 的 deletion marker 相同。

只有确认需要“项目作为长期实体、跨 Session 管理归属、删除登记与删除文件分离”时，才值得另立 Workspace 模型。
那将是独立项目，不应夹带在默认目录小改动中。固定默认项目设置也应与“最近项目优先”分开定义优先级，不能用一个
含义不清的 cwd 字段同时表示两种策略。

### 12.4 实施与验收边界

最小实施范围：

- `desktop/main.ts`：将 Documents 默认目录注入现有 `resolveDefaultCwd`，仅在无可用历史时准备该目录；
- `server/default-cwd.ts` 或一个新的纯路径 helper：承载可单测的路径合成/选择逻辑，不引入 Electron 依赖到 Web server；
- 测试：无历史、最近目录有效/失效、目录已存在且非空、目标为普通文件、Documents 不可用、创建失败后可手选目录、
  reload 复用，以及显式 cwd 和 worktree 行为不变；
- 无需改变 `POST /sessions` 的优先级，也无需自动创建 Session 或发送首条消息。

这一步是默认目录策略调整，不是 Session/Workspace 架构重写。
