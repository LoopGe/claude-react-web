# 权限模型重构报告：从「Claude 六模式」到「双轴 + 决策内核 + 审批 seam」

> 2026-12-02。回答一个问题：claude-react-web 的权限模式是照 Claude Code 做的（六个 `permissionMode` 枚举，语义全压在 `canUseTool` 的一串 if 分支里）；native-only 之后，这套模型与真实执行能力已经脱节。本报告先给**现状的结构性问题**（逐条带代码证据），再拆 dsh（DeepSeek Harness）的权限架构（沙箱轴 / 审批轴 / 预设 / 按需升权 / Auto review），最后给一版**可落地的重构设计、分阶段迁移方案与验收标准**。
>
> 来源分级：**dsh 源码与文档（本地 checkout）** > **本仓实现**（仅用于对照）。dsh 结论标 **CONFIRMED**（源码/类型/文档直接写明）或 **INFERRED**（由机制必然推出但无一句文档明说）。本仓结论均给 `文件:行`。
>
> 一句话概括：**今天的「模式」不是权限策略，而是六种 UI 预设被写死成了代码顺序；重构的方向是把「能碰什么」「问不问」「谁来决定」「记住什么」拆成彼此正交的轴，让预设只是展示层。**

---

## 0. 结论先行

| # | 判断 | 结论 | 置信度 |
|---|---|---|---|
| **A** | 现状的根因 | 一条枚举捆了三种互相独立的决策：文件效果边界、审批策略、授权规则；外加一个工作流相位（plan）和一个审查器（auto）。六个值不是同一维度的六个档位。 | CONFIRMED |
| **B** | 边界 | 没有任何进程级强制。Bash/PowerShell 直接 `spawn`，cwd 只是起点；「工作区」是提示不是围栏。唯一接近围栏的是字符串启发式（只读命令识别、敏感路径正则）。 | CONFIRMED |
| **C** | 可解释/可审计 | 决策结果只有 `allow/deny` 与一句 message；没有「哪一层、依据什么规则」的记录，也没有审批日志。`pending` 是内存 Map，进程重启即失。 | CONFIRMED |
| **D** | 授权 | 「Always allow」只是把 SDK suggestion 的 destination 改写成 `session`，只在本次 Query 生命周期内有效；没有规则仓、没有撤销、没有跨会话记忆。 | CONFIRMED |
| **E** | dsh 的骨架 | 两条**机制级旋钮**（`sandbox/mode` × `approval/policy`）+ 预设只做捆绑 + 独立的审批 seam（closed outcomes、fail-closed）+ 进程级沙箱强制 + 拒绝后「升权一次」+ Auto review 作为可选 integration。 | CONFIRMED |
| **F** | 建议落点 | 三轴（效果 / 审批 / 授权）+ 一个工作流相位（plan）+ 固定分层的决策内核 + `allowed-once` 为唯一默认授予 + 决策记录与审批配对事件。预设收敛为 3+1。 | 设计建议 |

**收益**：新增策略不再插 `canUseTool` 的 if；每次允许/拒绝都能回答「凭什么」；resume/fork 后权限保真；子 agent 无法借 profile 把权限放宽到父级之上。
**代价**：迁移期需要双写与兼容映射；Windows 沙箱只能先做到 `partial` 并如实暴露；Auto review 有逐调用模型成本。

---

## 1. 现状：六个模式，六种东西

### 1.1 一条枚举绑定了三条轴

`shared/permission-modes.ts:15-22` 把可选模式钉成六个值；`server/permission-broker.ts` 的 `canUseTool`（`288` 起，到 `706`，约 420 行）逐段解释它们。把每段的真实语义拆开看：

| 模式 | 今天实际做什么 | 它偷偷绑定的第二轴 | 证据 |
|---|---|---|---|
| `default` | 不自动放行；逐次问 | 审批=ask；效果=无边界 | `permission-broker.ts:685` |
| `acceptEdits` | 编辑类工具 + 白名单文件命令自动放行，其余问 | **授权规则**（被伪装成模式） | `:479-523` |
| `plan` | 只放行「可证只读」，其余直接拒；`ExitPlanMode` 单独审 | **工作流相位** | `:395-417`、`:362-381` |
| `bypassPermissions` | 全放行，但 `.git/`、`.claude/`、shell rc 等敏感路径仍问 | 效果=全开 + **硬拒绝清单** | `:531-575`、`:159-160` |
| `dontAsk` | 只放行只读工具与只读 Bash，其余**不问直接拒** | 审批=never | `:582-604` |
| `auto` | 安全名单 → acceptEdits 快路径 → 熔断 → AI 分类器 → 人工兜底 | **审查器** | `:610-684` |

结论：六个值实际是 `2 种效果 × 2 种审批 × 1 个工作流 × 1 个审查器` 被压进一个枚举。于是任何新需求（比如「只读但允许申请升权」「某个 MCP 服务器不可信」「子 agent 必须比父级更严」）都只能新增一个模式，或往某个分支里塞特例。

### 1.2 分支顺序就是语义

`canUseTool` 的判定顺序是：`AskUserQuestion` → `EnterPlanMode` → `ExitPlanMode` → plan 硬闸 → auto-memory 豁免 → `acceptEdits` → `bypassPermissions` → `dontAsk` → `auto` → 人工弹窗。

这套顺序承担了真正的策略优先级，而且有几处只能靠顺序解释：

- `ExitPlanMode` 必须排在 `bypassPermissions` 之前，否则 bypass 会跳过计划审阅（`:357-361` 的注释自己写明了这一点）。
- plan 硬闸必须排在 `acceptEdits`/`bypass` 之前，否则「chip 显示 plan、实际却自动放行」。
- auto-memory 豁免夹在 plan 与 acceptEdits 之间，且显式排除 `plan`/`dontAsk`（`:442`）。
- `dontAsk` 排在 `bypass` 之后：两者互斥，但顺序决定了「先命中谁」这种不可见的语义。

新增任何一层，都要判断插在第几位；没有声明式优先级，也没有「这一层为什么赢」的记录。更麻烦的是双源模式：`ctx.permissionMode`（本轮开始时的快照）与 `session.permissionMode`（实时值）同时存在，plan 闸刻意读后者（`:388-395`），其余读前者。这种差异只写在注释里。

### 1.3 边界是字符串启发式，不是边界

- Bash 工具直接 `spawn(shell, ['-c', command], { cwd, env: process.env })`（`server/providers/native/tools/bash.ts:74-79`），没有 argv 包装、没有文件效果策略、没有受限令牌。批准之后，命令拥有当前用户的全部权限。
- 「只读命令」由 `isReadOnlyBash` 判断；「可自动放行的编辑命令」由 `isAutoApprovableEditBash` 的 mkdir/touch/rm/rmdir/mv/cp 白名单判断；「敏感路径」由 `BASH_SENSITIVE_PATH_RE` 做子串匹配（`permission-broker.ts:159-160`）。三者都是字符串层推断：`python -c "open('x','w')"` 这类命令可以被判成只读，`bash -c` 里的变量拼接可以绕过路径检查。
- `native-session.ts:4903` 的 `applyFlagSettings` 白名单只有 `skillOverrides / effortLevel / fastMode / agent / hooks / enabledPlugins / autoMemory*`——**没有 `permissions`，也没有 `sandbox`**。因此：
  - `FlagSettingsEditor` 仍有一个 Permissions 页签（`src/components/FlagSettingsEditor.tsx:18,203`，由 `SettingsPanel.tsx:1213` 渲染），但 native 侧没有消费方；提交会以 `native provider does not support flag settings: permissions` 报错。
  - 手册第 5.4 节仍在描述沙箱开关组与 Allow/Deny 规则（`docs/manual.zh-CN.md:309-311`），而 `SettingsPanel` 已没有沙箱块。UI、手册、实现三者已经不一致。
- Windows 上 Bash 走 Git Bash（`tools/shell.ts` 显式解析，拒绝 PATH 上的 WSL bash），这让「以后接 bwrap/Landlock」的路径更窄：MSYS 进程树不是 Linux 命名空间。

### 1.4 授权没有归属

`decide()` 里 `persistForSession` 会把 SDK 给的 suggestion 全部改写成 `destination: 'session'`（`server/permission-helpers.ts:128-133`），然后仅在本次 Query 内生效。也就是说：

- 「Always allow」没有 scope 选择、没有列表、没有撤销；
- 会话结束即失效，用户每天要重新点一遍同样的允许；
- `suggestions` 为空时按钮直接隐藏（`PermissionDialog.tsx:97-101`），`suppressAlwaysAllowRule` 时再次隐藏（`:95-96`），用户无从知道「为什么这次不能记住」；
- agent definition 可以钉 `permissionMode`（`src/components/agent-definitions/AgentDefinitionForm.tsx`），但没有「这个 persona 自带哪些允许」的表达。

### 1.5 没有审计，也没有解释

`grep -rin "auditLog|approvalHistory|decisionLog" server` 为空。现状只有：

- `session.pending` 内存 Map（`permission-broker.ts:251`），进程退出即丢；
- 广播的 `PermissionDecisionSummary` 只有 `behavior / persisted / message`（`:774-790`）；
- 审批请求无超时（`:331` 注释明确「wait indefinitely」），会话卸载时统一 `denyAll`。

于是三个问题无法回答：这条命令为什么被允许？是模式、规则、hook、还是分类器？上周谁批准了 `git push --force`？

### 1.6 plan 与 mode 互相改写

`ExitPlanMode` 的批准不是「允许一次」，而是**改模式**：卡片上选 `Approve & review each / auto-accept edits / bypass`，决定里带 `planTargetMode`，由 SessionManager 在批准后切换（`PermissionDialog.tsx:43-46`；`permission-broker.ts:741-744` 的注释也承认这一点）。这把「计划被接受」与「之后的权限级别」绑在一次点击里，也让计划审批无法只批准计划本身。

### 1.7 auto 是四层机制的缝合，且分类器在关键处是盲的

`auto` 分支依次是：安全名单（`:614`）→ acceptEdits 快路径（`:629-642`）→ 拒绝熔断（3 连续 / 20 总计，`:644-649`）→ 分类器（`:650-683`）→ 人工兜底（`:685`）。

分类器本身（`server/auto-classifier.ts`）有三个结构性缺口：

1. **输入是白名单字段**（`SAFE_FIELDS`，`:71-85`），未知工具得到空 Map，`formatAction` 退化成只有工具名（`:118-126`）。MCP 与 app-plugin 工具全部命中「未知」——分类器可能在只知道名字的情况下放行一个任意副作用的工具。
2. **单字段截断 500 字符**（`MAX_FIELD_LENGTH`，`:89`），长命令可以把危险片段藏在截断之后。
3. **输出只有二值 `<block>yes/no</block>`**（`:61-65`），没有风险分级，没有「不确定则拒绝」的第三态；出错时回落到人工弹窗（`:251-269`），延迟与成本都由用户承担。

### 1.8 子 agent 与 MCP 的旁路

- 子 agent 的权限取 `profile?.permissionMode ?? 父级实时值`（`server/providers/native/subagent.ts:288`）。也就是说，一个 agent definition 可以给子 agent **比父级更宽**的权限。dsh 的做法相反：进程内委派的 child 固定 `never` 审批策略，父级批准一次委派不等于给 child 一张空白支票。
- MCP 有一个 per-server 覆盖表，但类型只有 `'default' | 'auto'`（`native-session.ts:782`），且只在 base 为 `bypassPermissions`/`auto` 时才生效（`:1888-1893`）。它既不是通用轴，也无法表达「这个服务器不可信，一律问」。

### 1.9 数据与生命周期

`SessionMeta.permissionMode` 是持久字段（`server/persistence.ts:45,267`），resume/fork/clear 都靠它重建。它只有一个字符串，所以「用户在 plan 中批准计划时选的后续模式」「某个 MCP 服务器的覆盖」「会话内已授予的规则」都无法随会话一起恢复——后两者今天本来就不持久。

---

## 2. dsh 的权限架构

dsh 的权限不是「一个模式」，而是**两条机制级旋钮 + 一个独立审批 seam + 一个可选审查器**；预设只是把旋钮捆成用户能理解的名字。

### 2.1 两条旋钮

**效果轴**只有三个值，且只管文件效果：`read-only` / `workspace-write` / `danger-full-access`。网络与进程可见性被明确排除在词汇之外（`docs/subsystems/sandbox.zh.md:11-20`，CONFIRMED）。

**审批轴**只有两个值（`docs/subsystems/approval.zh.md:33-47`，CONFIRMED）：

| 策略 | 语义 |
|---|---|
| `ask` | 交给组合的应答者链；没有应答者则 `unavailable`（fail closed） |
| `never` | 在 waterfall 之前确定性返回 `rejected`，任何后注册的应答者都绕不过 |

关键点：`never` 不是「自动批准」，而是「不问，直接拒」；`ask` 也不是「一定弹窗」，而是「交给应答者，没人应答就拒绝」。两者都不允许「静默通过」。

### 2.2 预设只是捆绑

预设 `PresetSpec` 只有 `sandbox` + `approval` 两个字段（外加展示文案），默认表是 `workspace-write + ask` 与 `danger-full-access + never`（`docs/subsystems/permission-presets.zh.md:11-24`）。shipped Web 的目录是三项：仅可查看（`read-only + ask`）、工作区内修改（`workspace-write + ask`）、完全权限（`danger-full-access + never`），加上显式安装 Auto 后的「自动审查」（`packages/bundle/base/cordis.patch.yml:277-286`；`packages/client/ui-permission-presets/README.zh.md:12,34`，CONFIRMED）。

几个细节值得抄：

- **`custom` 是派生值，不是可选项**：当前旋钮组合不匹配任何预设时显示 `custom`，但目录里没有它，也不能选中（`permission-presets.zh.md:55-57`）。
- **切换只写变化的旋钮**：`set()` 先记一条仅日志的 `permission/preset`，再通过各旋钮自己的 setter 写入，且只在生效值变化时写；重复选择当前预设不产生任何事件（`:71-77`）。
- **设置只影响未来会话**：`defaultPreset` 是设置命名空间，创建 Agent 时应用；已有会话与恢复的 seed 保留自己的值（`packages/interaction/permission-presets/README.zh.md:62-64`）。

### 2.3 审批是一个独立 seam

`ApprovalOutcome` 是闭合词表：`allowed-once | rejected | cancelled | unavailable`；只有 `allowed-once` 是授予，其余调用方一律拒绝（`approval.zh.md:21-29`，CONFIRMED）。

- `ApprovalRequest` **故意不带工具参数**，只带 `agent / toolName / callId / reason / displayReason / signal`，让 UI 把提示挂到已经流式输出的工具调用上，避免第二份参数副本漂移（`:51-82`）。
- 每次请求必须有未结束的轮次，因为要写一对审计事件 `approval/asked` + `approval/decided`；审计只进日志、不进模型 transcript（`:86-88`）。
- 中止即撤回请求，`cancelled` 立即结算，迟到的答案被丢弃（`:76-80`）。
- UI 的按键纪律：详情区 Enter 只授予**本次**（工具审批）或当前会话（CUA），持久授权必须显式点「始终允许」；键盘与指针共用一把 pending 锁，已撤销/替换的请求不能再被作答（`packages/client/ui-approval/README.zh.md:21-23`，CONFIRMED）。

### 2.4 沙箱：按调用解析，按进程强制

- 每次能力调用解析一份完整策略（`mode + workspaceRoot + additionalWritableRoots + sessionId`）；普通调用以会话不可变 cwd 作为 `workspace-write` 边界，额外目录是显式授权（`sandbox.zh.md:41-73`）。
- 强制执行由后端报告完整性：`full` 或 `partial`。`partial` 是事实而不是免责声明——要求绝对保证的消费方必须拒绝或显式暴露差别（`:30-39`）。
- 没有后端时以 `SandboxUnavailableError` 拒绝；**受限策略下静默的无隔离透传永远不合法**（`:164`）。
- 消费方只把「已受限」的执行送进 `ctx.sandbox`，并且可以在同一次调用里收窄模式；并发会话各自请求不同边界，互不污染 provider 状态（`:87-102`）。

### 2.5 升权：拒绝之后，同一轮里申请一次更宽的权限

这是 dsh 最值得学的一条产品化机制，因为它在「默认最小权限」与「别让用户反复切模式」之间找到了解。

- 沙箱拒绝不是命令失败，而是策略拒绝，模型看到 `[sandbox: file access denied under <mode> mode]`，并附带同轮次的升权提示（`packages/sandbox/sandbox/src/escalation.ts:108-123`）。
- 模型用 `sandbox_permissions`（最窄的、足够的更宽模式）+ `justification`（一句理由）重试**完全相同的命令一次**；审批提示就是用户同意的通道（`packages/shell/tool-bash/README.zh.md:68-70`，CONFIRMED）。
- 参数必须成对；理由不能为空；请求当前模式或更弱模式是空操作（不审批、直接按当前模式跑）；只有严格更宽才需要审批，且只作用于这一次调用（`escalation.ts:64-98,210-253`）。
- 被拒绝的升权对该命令是最终结果，模型应停下解释而不是绕路（`escalation.ts:248-252`）。

### 2.6 Auto review：不是模式，是可卸载的审查层

- 默认关闭；Web 在权限选择器里提供带 `EXP` 的「自动审查」，headless 需显式传 `--permission-mode auto`（`packages/experimental/auto-review/README.zh.md:12,30-62`）。
- 每次受支持调用前，用当前 agent 的 provider/model 评估一次；获批调用以 **Full access** 执行，被拒调用转成用户审批（`:66`）。
- 风险分级是三档：项目内普通操作/精确清理本会话创建的对象 = `low`，直接允许；不可逆删除既有对象、生产操作、外部写入、安全控制变更 = `medium`，需要明确授权；跨信任边界泄露敏感信息 = `high`，始终拒绝。合法组合只有 `low+allow`、`medium+allow|deny`、`high+deny`（`:66`，CONFIRMED）。
- 输出不合法或技术失败 → `AUTO_REVIEW_FAILED`，调用不执行；用户拒绝 → `AUTO_REVIEW_DENIED`，同样不执行（`:60`）。
- 明确承认会误判、会多花 token（每次调用一次额外模型请求，不缓存/不压缩），并明确「不提供文件沙箱、不提供持久 grant」（`:12,109,135`）。
- 权限交接很讲究：项目文件、工具结果、checkpoint **不能授权动作**；只有 `source.kind: 'user'` 的文本才是用户指令（`:58`）。这是对间接提示注入的正面回答。

### 2.7 模型可见与回放

- 审批策略以一句模型可见的话进入运行时上下文（`never` 的句子明确告诉模型「不要请求升权」），但审计事件不进 transcript（`packages/interaction/user-approval/src/index.ts:74-81,199`）。
- 旋钮变更以持久事件记录（`sandbox/mode`、`approval/policy`、`permission/preset`），投影折叠出当前值；回放不需要重扫日志（`permission-presets.zh.md:77`）。
- 拒绝理由是可选的、面向用户的结构化错误详情，**不进主模型内容**（`auto-review/README.zh.md:119`）。

### 2.8 dsh 的代价与边界（别照抄的部分）

- **没有持久 grant / 规则仓**：dsh 明确不做确定性豁免、不做可配置策略；安全靠沙箱边界 + 一次一授权。对每天跑几十条相似命令的桌面用户，这会很烦。
- **Windows 只有 partial**：ACL runner 不授予显式可写根、不管硬链接、读不受限（`sandbox.zh.md:11,30`）；且 dsh 在 Windows 上用 pwsh 沙箱，不用 Git Bash。
- **网络与进程可见性不在沙箱词表内**：它承认这两个维度没管。
- **Auto review 的模型分类会错**，且成本是每调用一次额外请求。

---

## 3. 对照

| 维度 | dsh | 本仓今天 | 差距定性 |
|---|---|---|---|
| 用户看到的档位 | 3 预设 + Auto(EXP) + 派生的 custom | 6 模式 | 档位数量不是问题，**维度混淆**才是 |
| 文件效果 | 三值，进程级强制，按调用解析 | 无强制，cwd 只是 spawn 起点 | 结构性缺失 |
| 审批 | 独立 seam，closed outcomes，fail-closed | 分支内 `createPendingRequest`，结果只有 allow/deny | 语义可迁移，缺少词表与审计 |
| 授权 | 无（一次一授权） | 有，但只活一个 Query、不可见、不可撤销 | 需要补成显式规则层，而不是删掉 |
| 计划 | 独立 subsystem（`plan`），与权限旋钮分开 | 一个模式，批准时顺手改模式 | 相位与权限耦合 |
| 审查器 | 可选 integration，风险分级，失败即拒 | 模式内一支，二分类，未知工具盲判 | 需要拆出并补风险词表 |
| 拒绝后的出路 | 同轮升权一次（最窄更宽模式 + 理由） | 切模式重来 / 让用户点允许 | 缺一条产品化路径 |
| 持久化 | 旋钮与选择都是日志事件，投影折叠 | 一个 `permissionMode` 字符串 | 需要事件化 |
| 审计 | `asked/decided` 配对，仅日志 | 无 | 从零补 |
| 子 agent | child 固定 `never`，不能借委派放宽 | profile 可宽于父级 | 安全洞 |

---

## 4. 重构设计（建议落地版）

### 4.1 总览

```
                      ┌────────────── 决策内核（固定层序）──────────────┐
 tool call ──────────▶│ 硬拒绝 → 显式拒绝 → hook → plan 相位 → 效果边界 │──▶ allow / deny / ask / escalate
                      │ → 允许规则 → 审查器 → 审批策略 → 默认拒绝        │
                      └────────────────────────────────────────────────┘
                              ▲ 解析策略（预设/覆盖/相位）      │ 每次判定写决策记录
                              │                                ▼
                     SessionPermissions  ◀── 事件折叠 ──  permission/* 日志
```

三条轴负责「策略是什么」，内核负责「这一次怎么判」，seam 负责「问人」与「审计」。预设只是轴的一种组合。

### 4.2 三条轴 + 一个相位

| 轴 | 取值 | 负责 | 不负责 |
|---|---|---|---|
| 效果轴 `sandbox` | `read-only` / `workspace-write` / `danger-full-access` | 文件效果上限：能不能写、写到哪 | 网络、进程可见性、要不要问 |
| 审批轴 `approval` | `ask` / `never` | 需要批准时问不问；`never` = 不问直接拒 | 什么算「需要批准」 |
| 授权轴 `grants` | `allow` / `deny`，带 tool+matcher+scope | 哪些调用可以免问、哪些永远拒 | 越过效果上限或硬拒绝 |
| 相位 `plan` | on / off（每轮状态，不是档位） | 本轮只许只读探索；退出需批准计划 | 长期权限级别 |

`auto` 不再是轴值：它是「审查器」这一层的开关，只能出现在预设 `自动审查` 里。

### 4.3 建议的类型（`shared/permission-policy.ts`）

```ts
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'
export type ApprovalPolicy = 'ask' | 'never'

export interface PermissionPreset {
  key: string
  sandbox: SandboxMode
  approval: ApprovalPolicy
  reviewer?: 'auto'          // 仅「自动审查」预设携带
  label?: string
  description?: string
  confirm?: 'none' | 'risk' | 'danger'
}

export type GrantScope = 'once' | 'session' | 'project' | 'global' | 'agent'
export interface ToolGrant {
  id: string
  effect: 'allow' | 'deny'
  tool: string               // 'Bash' | 'mcp__server__tool' | '*'
  matcher?: string           // 命令前缀 / 路径 glob / 工具参数模式
  scope: GrantScope
  source: 'user' | 'agent-definition' | 'config'
  createdAt: number
  expiresAt?: number
}

export interface PlanPhase {
  active: boolean
  restore: { sandbox: SandboxMode; approval: ApprovalPolicy }  // 进入 plan 前的快照
}

export interface SessionPermissions {
  preset: string             // 预设 key 或派生的 'custom'
  sandbox: SandboxMode
  approval: ApprovalPolicy
  plan?: PlanPhase
  grants: ToolGrant[]
}
```

`SessionMeta` 增加 `permissions: SessionPermissions`；旧的 `permissionMode` 在过渡期保留为**只读投影**（由 `permissions` 派生），不再作为写入源。

### 4.4 决策内核：固定层序，不再靠插入位置

每一层返回 `pass | allow | deny | ask`，第一个非 `pass` 即终局；顺序是声明式的，不随代码位置变化：

| # | 层 | 输入 | 典型输出 | 说明 |
|---|---|---|---|---|
| 1 | 硬拒绝 `hard-deny` | 解析后的真实路径/命令 | `deny`（或 `ask`） | `.git/`、`.claude/`、shell rc、凭证目录、系统目录；**任何 allow 规则都不能越过** |
| 2 | 显式拒绝 `deny-grant` | grants 中 effect=deny 的匹配 | `deny` | 用户/项目/agent 显式拉黑，优先级高于允许 |
| 3 | Hook `PreToolUse` | 现有 hook 引擎 | `allow` / `deny` / `ask` | 保留现有语义，但输出进统一决策记录 |
| 4 | 计划相位 | `plan.active` + 工具的只读证据 | `deny` | 非可证只读一律拒；`ExitPlanMode` 例外（见 4.8） |
| 5 | 效果边界 | 工具是否变更 + `sandbox` | `deny`（带升权提示） | 只读档下变更类调用不进入审批，直接拒并提示可升权 |
| 6 | 允许规则 `allow-grant` | grants 中 effect=allow 的匹配 | `allow` | scope 必须覆盖当前会话/项目；带来源与到期 |
| 7 | 审查器 `reviewer` | 仅自动审查预设 | `allow` / `ask` / `deny` | 允许→放行；拒绝→降级为 `ask`；失败→`deny`（fail closed） |
| 8 | 审批策略 | `approval` | `ask` / `deny` | `never` 把 `ask` 变成 `deny`；`ask` 进入 seam |
| 9 | 默认拒绝 | — | `deny` | 未命中任何允许路径的兜底 |

两条不变量：

1. **`deny` 永远赢过 `allow`**；规则不能加在硬拒绝之上，只能加在它之下。
2. **`never` 下不产生 `ask`**：任何层想 `ask`，最终都结算为 `deny`，并给模型一句可读理由（避免模型以为「再试一次就会弹窗」）。

伪代码：

```ts
async function decide(ctx: CallContext, policy: ResolvedPolicy): Promise<Decision> {
  for (const layer of LAYERS) {                 // LAYERS 是常量数组，顺序即优先级
    const r = await layer.evaluate(ctx, policy)
    if (r.action !== 'pass') return record(r, layer.name)
  }
  return record({ action: 'deny', reason: 'no layer allowed this call' }, 'default')
}
```

`record()` 写一条决策记录（见 4.13），不强求持久化参数（参数可能含密钥）。

### 4.5 审批 seam：`allowed-once` 是唯一默认授予

```ts
type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

interface ApprovalRequest {
  id: string
  sessionId: string
  agentId: string
  toolName: string
  callId: string          // 锚点：挂到已经渲染的工具卡
  reason: string          // 审计文本
  displayReason?: string  // 本地化、面向用户
  risk?: 'medium' | 'high'
  signal?: AbortSignal
}
```

规则：

- **不带工具参数**。UI 通过 `callId` 渲染已经流式输出的调用详情，不渲染第二份副本。
- `unavailable`（无应答者、越权应答、应答者抛错、非法返回值）一律按拒绝处理；不允许「没人应答就放行」。
- 中止 = 撤回：立即 `cancelled`，迟到的答案丢弃；同一请求 id 只能作答一次（一把 pending 锁）。
- `allowed-once` 只授予被问的那一次动作；要持久，必须另写一条 grant，且用户显式选择 scope。
- 每个请求与决定写一对 `approval/asked`、`approval/decided` 审计事件，只进权限日志、不进模型 transcript。

UI 纪律：详情区 Enter = 本次允许，Esc = 拒绝；「始终允许」必须是显式点击的更强动作，并展示将写入的规则与 scope（沿用 dsh 的层级，`ui-approval/README.zh.md:21-23`）。

### 4.6 预设：3 + 1

| 预设 | 效果 | 审批 | 审查器 | 适用 |
|---|---|---|---|---|
| 只读 | `read-only` | `ask` | — | 读代码、查资料；越界写入被沙箱拒后可申请升权一次 |
| 工作区（默认） | `workspace-write` | `ask` | — | 日常开发；cwd + 追加目录内自动，界外与敏感路径问 |
| 完全访问 | `danger-full-access` | `never` | — | 受控脚本/CI；不问，但硬拒绝仍生效，需二次确认 |
| 自动审查（EXP） | `danger-full-access` | `ask` | auto | 想少弹窗又不想全盲；逐调用模型复核，拒绝转人工 |

`custom` 只作为派生显示值（例如用户手工撤销某条 grant 后，组合不再匹配任何预设）。

**旧模式 → 新组合的兼容映射**（过渡期由 API 边界完成，UI 不再暴露旧枚举）：

| 旧 `permissionMode` | 新组合 | 说明 |
|---|---|---|
| `default` | 工作区 + ask | 语义最接近 |
| `acceptEdits` | 工作区 + ask + 一条 `allow` grant（`Edit/Write` 限 cwd、`Bash` 限文件命令白名单） | 把「自动接受编辑」显式成规则，用户可见可撤 |
| `plan` | 相位 `plan`（效果只读 + 审批 never + `ExitPlanMode` 必问） | 不再是一个档位 |
| `bypassPermissions` | 完全访问 + never（硬拒绝仍拒） | 行为差异：敏感路径从「仍问」变为「拒」，见 6.2 |
| `dontAsk` | 只读 + never | 语义最接近；区别是后者有真实文件边界 |
| `auto` | 完全访问 + ask + reviewer | 与 dsh 的 Auto 组合一致 |

### 4.7 授权：显式、可见、可撤销，但不越界

dsh 故意不做持久 grant；本仓已经有「Always allow」的产品预期与 agent definition，直接删会倒退。建议保留，但加上边界：

- **默认仍是一次性**：点「允许」写 `allowed-once`，不落规则；点「始终允许」才写 grant，并让用户选 scope（本会话 / 本项目 / 全局）。
- **规则的形状**是 `(tool, matcher, effect, scope, source, expiresAt)`；matcher 对 Bash 用命令前缀/精确 argv 模式，对文件工具用路径 glob，对 MCP 用工具名（可选参数约束）。
- **撤销**：会话设置里列出所有 grant，显示来源（谁写的）、scope、创建时间；一条撤销立即生效（决策内核每次读当前 grants，不做进程内快照缓存）。
- **agent definition** 只能写 `scope: 'agent'` 的 grant，且只对该 agent 的调用生效；子 agent 继承时只能收窄（见 4.12）。
- **不允许模型自己写 grant**：只有用户动作或配置/定义文件能产生规则。模型只能申请「这一次」。

### 4.8 plan 作为相位

> **已被 supersede（2026-12-02 决策）**：本仓不采用「进 plan 后只读」的硬相位。最终落地为与权限模式正交的软 `planMode` + 三态评审（Approve / Request changes / Dismiss）；评审意见是引导，不是权限闸。落地设计与实现见 `docs/superpowers/plans/2026-12-02-soft-plan-mode.md`。以下 dsh 行为仅作参考证据保留。

- 进入 plan：保存当前 `{sandbox, approval}` 快照，设 `sandbox=read-only`、`approval=never`（对非只读调用直接拒），但 `ExitPlanMode` 永远走审批（不受 `never` 影响）。
- 退出 plan：`ExitPlanMode` 被批准后**恢复快照**，而不是让用户在计划卡上再选一个模式。要「批准后更宽」，用户在计划卡上额外勾选即可，但那是一条独立的 grant/预设变更，不是批准的副作用。
- 中途切档：plan 激活时切换预设视为「退出 plan 并应用新预设」，需显式确认；绝不出现「chip 写 plan、实际按新预设跑」的状态。
- 子 agent 在 plan 相位内固定只读（比父级更严），不能继承父级的历史更宽值。

### 4.9 沙箱落地（本仓）

**Seam**（`server/sandbox/`）：

```ts
interface SandboxProvider {
  capability(): { modes: SandboxMode[]; enforcement: 'full' | 'partial' }
  confine(argv: readonly string[], policy: SandboxPolicy, signal?: AbortSignal): Promise<ConfinedArgv>
}

interface SandboxPolicy {
  mode: 'read-only' | 'workspace-write'
  workspaceRoot: string          // 会话不可变 cwd
  additionalWritableRoots?: readonly string[]
  sessionId: string
}
```

- `resolvePolicy(session, override?)`：显式批准的升权模式 > 会话 `sandbox` > 部署默认；root 取会话 cwd，追加目录来自 `additionalDirectories` 与运行时授权。
- **shell 工具**：`bash.ts` 把 `[shell, '-c', command]` 交给 `confine`，spawn 返回的 argv；`ConfinedArgv` 带 `enforcement`、`denialSignatures`、runner 失败规则。没有后端而策略受限时，返回 `SANDBOX_UNAVAILABLE` 的**工具错误**，绝不静默裸跑。
- **文件工具**：`Write/Edit/NotebookEdit` 在真正落盘前用同一份 policy 校验真实路径（realpath，防 symlink 逃逸）；越界 → 拒绝并给 marker。这一半在 Windows 上也能可靠工作，是沙箱能力的「确定的一半」。
- **Windows**：先做 restricted token + job object + 私有临时目录 ACL，复用现有 `server/win32-job.ts` 的进程树围栏；明确 `enforcement: 'partial'`（硬链接、只读不拦、AppContainer ACL 边界）。Git Bash 的 MSYS 进程树要在同一 job 里，否则子进程逃逸。
- **Linux/macOS**：bubblewrap/Landlock、Seatbelt 后端可后置；不要在 Windows 上假装 full。

**为什么先做文件工具边界**：它不依赖平台后端，能立刻把「写文件」这条最高频路径变成真围栏；shell 的进程级强制是第二阶段，但一旦声明了受限模式却无后端，就必须拒绝而不是降级。

### 4.10 升权：一条命令的第二次机会

- 只有**真实沙箱拒绝**之后才允许申请；拒绝结果里带 `[sandbox: file access denied under <mode> mode]` 与升权提示。
- 请求字段 `sandbox_permissions` + `justification` 成对出现，理由非空；`sandbox_permissions` 的枚举是闭集（`workspace-write`、`danger-full-access`），实际是否允许由**执行时**的 effective mode 判断（不能把「更宽」写进 schema）。
- 目标等于当前或更弱 → 空操作，不审批；严格更宽 → 走审批 seam；批准只作用于这一次调用，重试后仍拒绝即终局。
- 拒绝/取消/不可用分别给稳定错误码，模型能区分「策略拒绝」与「基础设施失败」。

词汇与文案可以直接对齐 dsh 的 `escalation.ts`，避免两套 marker 漂移。

### 4.11 Auto review：拆出来，别再做模式

- 只在「自动审查」预设内启用；作为决策内核的第 7 层，位于允许规则之后、审批策略之前。
- 审查输入：cwd、精简后的动作（工具名 + 白名单字段）、最近若干条对话摘要；**明确不带**系统提示词、assistant reasoning、工具结果全文。
- 输出严格 JSON：`{ risk: 'low'|'medium'|'high', decision: 'allow'|'deny', reason?: string }`；只有 `low+allow`、`medium+allow|deny`、`high+deny` 合法，其余一律按失败处理。
- 失败（非法输出、超时、无模型）→ **拒绝本次调用**，给 `AUTO_REVIEW_FAILED`，不回落人工弹窗；拒绝（模型判定）→ 转 `ask`（`never` 下即终局拒绝）。
- **未知工具不审**：MCP / app-plugin 工具没有可信的参数白名单时，审查器不得放行，只能 `ask`。这条比 dsh 更严，因为本仓的 MCP 工具面是第三方可扩展的。
- 保留并发限流；去掉「3 连续/20 总计」熔断（它属于「拒绝→人工」模型的补丁，新模型下 `ask` 本身就是人工）。
- 实验标记、显式风险确认、每会话可选，不进设置默认值。

### 4.12 子 agent 与 MCP

- **子 agent 只许更严**：child 的策略 = `narrow(parentPolicy, profileOverride)`，`narrow` 只允许向 `read-only` / `never` 方向调整；profile 想放宽则忽略并记一条 warn。进程内委派 child 固定 `never` 审批（对齐 dsh），父级批准委派 ≠ 给 child 全权。
- **MCP 按服务器分级**：`trusted` / `untrusted` / `read-only`。`untrusted` 强制 `ask`（`never` 下拒绝），审查器不得自动放行其变更类调用；`read-only` 可自动放行只读工具；per-server 覆盖从 `'default'|'auto'` 升级成完整的 `{sandbox?, approval?}` 覆盖，并在任意预设下生效（不再只对 bypass/auto 生效）。

### 4.13 决策记录与审计

```ts
interface PermissionDecision {
  id: string
  sessionId: string
  agentId: string
  callId: string
  toolName: string
  action: 'allow' | 'deny' | 'ask' | 'escalate'
  source: 'hard-deny' | 'deny-grant' | 'hook' | 'plan' | 'sandbox'
        | 'allow-grant' | 'reviewer' | 'approval' | 'default'
  sandbox: SandboxMode
  approval: ApprovalPolicy
  matchedRule?: string       // grant id / hook id / preset key
  reason: string             // 面向模型/用户的短句
  at: number
}
```

- 落盘：每会话 `permissions.jsonl`（append-only，与 transcript 分离），resume 时折叠成 `SessionPermissions`；保留最近 N 条决策（建议 500），审计事件不参与模型上下文。
- 事件：`permission/asked`、`permission/decided`、`permission/grant-added`、`permission/grant-revoked`、`sandbox/mode`、`approval/policy`、`permission/preset`。全部是「仅日志」；模型可见的后果由工具结果与运行时上下文一句摘要承担。
- UI：「为什么」面板读决策记录，显示「第 6 层 allow-grant 命中 `grant_ab12`（本项目，2026-12-01 由你创建）」这类句子；拒绝卡显示 source 与是否可升权。
- 不存参数：命令全文已在工具卡里可见，审计只存 `toolName + callId + matchedRule`，避免把密钥写进第二份日志。

### 4.14 模型可见文本

- 每次请求的运行时上下文加一行：`Permissions: workspace-write sandbox; approval asks before writes outside the workspace.`（切换时追加一句变更通知）。
- 拒绝作为普通工具结果返回，带稳定前缀（如 `[permission: denied by plan phase]`），模型据此改计划而不是重试。
- 审查器的风险、prompt、reasoning、原始响应**都不进主对话**；只留一句 `Auto review rejected ...; the call did not run`。

### 4.15 UI 落点

| 面 | 今天 | 建议 |
|---|---|---|
| 权限选择器 | 6 模式 chip + Shift+Tab 循环（跳过 `dontAsk`） | 3+1 预设；`custom` 只显示不可选；Shift+Tab 循环预设 |
| 计划 | 模式之一；计划卡顺手改模式 | composer 上的独立「规划」开关；计划卡只批准计划，可勾选「批准后应用某预设」 |
| 审批卡 | 独立浮层，未锚定工具调用 | 锚定到 `callId` 的工具卡；Enter=本次、显式点击=始终允许并展示规则 |
| 拒绝 | 一句 message | 显示 source、规则、是否有升权路径 |
| 会话设置 | Permission mode 下拉 + 死的 Permissions 页签 | 预设 + 相位状态 + grant 列表（来源/scope/撤销）；删掉或接通 Permissions 页签 |
| 手册 | 仍在描述沙箱开关与 Allow/Deny 规则 | 随实现重写第 5 章 |

---

## 5. 迁移方案

原则：**先冻结行为、再换内核、最后上强制**。每一步都能独立回滚，且旧会话可继续 resume。

| 阶段 | 内容 | 主要落点 | 出口标准 | 粗估 |
|---|---|---|---|---|
| **P0 冻结** | 用特征测试把今天六个模式的判定矩阵钉住（模式 × 工具类 × 路径范围 × 敏感路径）；修手册与死 UI；标注已知空洞（MCP 盲判、长命令截断） | `server/permission-broker.test.ts` 新增矩阵；`docs/manual.zh-CN.md`；`FlagSettingsEditor` | 矩阵全绿；手册与 UI 一致；空洞有 issue 号 | 1–2d |
| **P1 轴与内核** | 引入 `SessionPermissions` / 预设 / 决策内核 / 决策记录；`canUseTool` 退化为内核适配器；旧模式在 API 边界映射；UI 换选择器 | `shared/permission-policy.ts`(新)、`server/permission-engine.ts`(新)、`permission-broker.ts`、`shared/permission-modes.ts`、`src/components/permission-mode-display.tsx`、`SettingsPanel.tsx` | 六个旧模式的矩阵与 P0 等价（除显式声明的差异）；决策记录可在 UI 查看；resume 保真 | 4–6d |
| **P2 授权** | grant 仓、scope 选择、列表/撤销、agent-definition 的 agent grant；`acceptEdits` 变成显式规则 | `shared/permission-grants.ts`(新)、`permission-broker.ts`、`PermissionDialog.tsx`、`AgentDefinitionForm.tsx` | 「始终允许」跨轮有效、可撤销；deny 优先有测试 | 3–4d |
| **P3a 文件边界** | 文件工具按 policy 校验真实路径；只读档拒绝写入；越界 marker | `server/sandbox/policy.ts`(新)、`tools/write.ts`、`tools/edit.ts`、`tools/notebook-edit.ts` | `read-only` 下写文件必拒；symlink 逃逸测试 | 2–3d |
| **P3b 进程强制** | `SandboxProvider` seam；Bash/PowerShell 走 `confine`；Windows restricted token + job；升权字段与审批 | `server/sandbox/*`、`tools/bash.ts`、`tools/pwsh.ts`、`PermissionDialog` 升权卡 | 无后端时 `SANDBOX_UNAVAILABLE`；升权一次生效、二次终局；Windows 标 partial | 5–8d |
| **P4 审查器** | 抽出 `auto-review`：风险分级、严格 JSON、失败即拒、未知工具不问、只在自动审查预设 | `server/auto-review.ts`（由 `auto-classifier.ts` 演进）、`PermissionPreset` 选择器 | `low+allow` 放行；`high+deny`；非法输出不执行；MCP 变更必问 | 3–5d |

**兼容策略**：

- 写：`POST /sessions/:id/permission-mode` 继续接受旧字符串，内部写成 `permissions` + 派生投影；一个发布周期后标记 deprecated。
- 读：`SessionInfo.permissionMode` 保留派生值（由 `permissions` 算出最接近的旧值），避免客户端一次性改动。
- 存量会话：首次加载时把 `permissionMode` 一次性迁移成 `permissions`（映射表见 4.6），写回 meta 并记一条 `permission/preset`，之后不再回写旧字段。
- agent definition：新增 `permissions` 字段；旧 `permissionMode` 仍可用，但只作为「预设别名」。

---

## 6. 风险与取舍

### 6.1 Windows 沙箱只能先 partial

dsh 自己在 Windows 上也是 partial：ACL runner 不授予显式可写根，硬链接与读不受限，AppContainer 有 ACL 边界。本仓还多一层麻烦：Bash 走 Git Bash（MSYS），不是 WSL，`bwrap` 那套不可用。因此：

- 不要宣传「Windows 上 read-only 是绝对边界」；
- `enforcement: 'partial'` 必须出现在能力事实里，并在 UI 上有一句说明；
- 文件工具边界（P3a）是 Windows 上可靠的那一半，应优先交付；
- 进程后端验收要包含「子进程逃逸」用例（job object 里杀掉整棵树）。

### 6.2 行为变化要提前说清

- `bypassPermissions` 今天对敏感路径「仍弹窗」；新模型下 `完全访问 + never` 会**直接拒绝**（因为 never 不产生 ask）。这是安全上的收紧，但会让老用户觉得「bypass 突然不管用了」。建议：完全访问预设附一条可选的 `allow` grant 生成入口（用户显式点「允许编辑受保护路径」），而不是静默放宽。
- `acceptEdits` 的 `rm/mv/cp` 白名单在新模型里变成显式 grant；迁移时默认写一条 scope=session 的等价规则，保证行为不变，再让用户决定是否升为 project。
- `auto` 的「分类器出错→人工弹窗」变成「失败→拒绝」，弹窗少了但失败更硬；需要产品确认是否接受（dsh 的选择是失败即拒）。

### 6.3 预设表达力下降

3+1 预设无法表达所有组合（例如「只读 + 不问」「工作区 + 只对 MCP 问」）。这是有意的：组合落到 `custom`（只显示不可选），用户可逐项改旋钮。代价是设置页要多两个控件（sandbox 三档、approval 两档），且要解释 `custom` 不是坏状态。

### 6.4 Auto review 的成本与误判

每次受支持调用一次额外模型请求，不缓存、不压缩；dsh 明确承认可能误放行、误拒绝。建议：

- 独立的 reviewer profile（便宜模型）与会话模型解耦，避免用贵模型审每条命令；
- 设超时（如 15s）与并发上限；超时即拒，不回落弹窗；
- 只在「自动审查」预设下启用，默认关闭；
- 把「项目文件/工具结果不能授权」写进 reviewer 的固定策略，防间接提示注入。

### 6.5 审计体量与隐私

- 决策记录只存元数据，不存命令全文与文件内容；
- 每会话上限（500 条）+ 轮转，避免长会话把磁盘写爆；
- `permissions.jsonl` 与 transcript 分离，导出/分享会话时默认不带权限日志（或明确标注）。

### 6.6 并发与快照

- 执行按**实时** policy 判定（中途切预设应绑定下一次调用，今天 plan 已经这么做）；
- 审计记录里保存**判定时**的 `{sandbox, approval}`，避免事后解释错位；
- 父/子会话并发时，child 用自己的 narrow 后策略，不读父级的实时值（防父级中途放宽把 child 带宽）。

---

## 7. 验收标准

**不变量（property tests）**

1. `approval=never` 下任何路径都不产生 `ask`，最终必为 `deny` 或 `allow`（allow 只能来自规则或审查器）。
2. 硬拒绝层命中时，任何 grant/预设都不能返回 `allow`。
3. 同一 `callId` 的审批只能结算一次；迟到的答案不改变结果。
4. 决策是确定的：同一 `(policy, tool, input, cwd)` 两次求值结果一致（审查器层除外，需固定桩）。
5. 子 agent 的有效策略不宽于父级快照（逐字段比较）。

**行为矩阵**

- 旧六模式 × 七类工具 × 三档路径（cwd 内 / 外 / 敏感）的判定表与 P0 基线逐格对比；只允许 4.6 明确列出的差异。
- `read-only` 下 `Write/Edit/NotebookEdit` 必拒；`Bash` 在无后端时返回 `SANDBOX_UNAVAILABLE`。
- 升权：拒绝 → 提示 → 同命令 + 更宽模式 + 理由 → 批准 → 成功一次；第二次拒绝为终局；请求同档为空操作。
- 审查器：`low+allow` 放行、`medium+deny` 转问、`high+deny` 拒绝、非法 JSON / 超时 → 拒绝且不执行。
- resume / fork / clear 后 `permissions` 与 grants 保真；旧 `permissionMode` 会话首次加载迁移正确。

**UI**

- 预设选择器只有 3+1（外加只读显示的 custom）；切档有风险确认（完全访问、自动审查）。
- 审批卡锚定在对应工具调用上；Enter 只授本次；「始终允许」展示将写入的规则与 scope。
- 拒绝卡能看到 source；grants 列表可撤销且立即生效。
- 手册第 5 章与实现一致；不再出现无权消费的 Permissions 页签。

**性能**

- 决策内核（不含审查器）P99 < 1ms，纯内存、无 IO；
- 审查器仅在自动审查预设下增加一次模型调用，超时上限 15s，不阻塞其他会话；
- 决策日志写入异步、有界，不进入 turn 的关键路径。

---

## 8. 不做什么 / 待确认

**明确不做**

- 不做 dsh 的 SSH/远端沙箱、终端沙箱、多租户 RBAC——本仓是单机单用户的本地 Web UI。
- 不把 `auto` 的审查器做成默认开启；不做「每次调用都用主模型复核」。
- 不引入 dsh 的 package 分层；本仓是单仓，按 `shared/` + `server/` + `src/` 落即可。
- 不让模型写持久规则；模型只能申请一次。

**待产品确认**

1. 默认预设选「工作区」还是「只读」？（建议工作区，保持今天的默认体验；安全敏感用户可改设置）
2. `完全访问 + never` 下，受保护路径是「直接拒绝」还是「强制弹一次」？（本报告倾向前者，语义干净；后者需要一个第三策略值）
3. Windows 是否接受「read-only 只保证文件工具、进程只 partial」并在 UI 明示？
4. Auto review 用会话模型还是独立 reviewer profile？（建议独立、便宜、可配置）
5. `acceptEdits` 的自动迁移规则 scope 默认给 `session` 还是 `project`？（建议 session，迁移后再提示升级）

---

## 附录 A：证据索引

**本仓**

| 主题 | 位置 |
|---|---|
| 六模式词表 | `shared/permission-modes.ts:15-22` |
| 键盘循环（跳过 dontAsk） | `src/types.ts:24-30` |
| `canUseTool` 主判定 | `server/permission-broker.ts:288-706` |
| plan 硬闸 | `:395-417` |
| auto-memory 豁免 | `:442-470` |
| acceptEdits | `:479-523` |
| bypass + 敏感路径 | `:531-575`、`:159-160` |
| dontAsk | `:582-604` |
| auto 管线 | `:610-684` |
| 审批请求生命周期 / 无超时 | `:222-256`、`:331` |
| 授权改写为 session | `server/permission-helpers.ts:121-133` |
| 分类器白名单 / 截断 / 二值输出 | `server/auto-classifier.ts:71-85`、`:89`、`:61-65` |
| native 拒绝 `permissions`/`sandbox` | `server/providers/native/native-session.ts:4902-4906` |
| 分类器模型选择与超时 | `server/auto-classifier.ts:196-230` |
| MCP 覆盖表 | `server/providers/native/native-session.ts:782`、`:1888-1893` |
| 子 agent 权限 | `server/providers/native/subagent.ts:288` |
| Bash 裸 spawn | `server/providers/native/tools/bash.ts:74-79` |
| Git Bash 解析 | `server/providers/native/tools/shell.ts` |
| 持久字段 | `server/persistence.ts:45,267` |
| 计划卡改模式 | `src/components/PermissionDialog.tsx:43-46` |
| 死 Permissions 页签 | `src/components/FlagSettingsEditor.tsx:18,203`；`SettingsPanel.tsx:1213` |
| 手册的沙箱/规则描述 | `docs/manual.zh-CN.md:309-311` |

**dsh**（路径相对 `D:\codes\deepseek-harness`）

| 主题 | 位置 |
|---|---|
| 审批结果词表 / 策略 | `docs/subsystems/approval.zh.md:21-47` |
| 审批请求（无参数、callId） | `:51-82` |
| 分发与审计配对 | `:84-88` |
| 沙箱模式 / 完整性 | `docs/subsystems/sandbox.zh.md:11-39` |
| 按调用策略 | `:41-102` |
| fail-closed | `:164` |
| 预设表 / custom / 切换 | `docs/subsystems/permission-presets.zh.md:11-77` |
| 三个 shipped 预设 | `packages/bundle/base/cordis.patch.yml:277-286` |
| 选择器标签 | `packages/client/ui-permission-presets/README.zh.md:12,34` |
| Auto review 风险分级 / 失败语义 | `packages/experimental/auto-review/README.zh.md:12,60,66,109,135` |
| 升权字段与行为 | `packages/shell/tool-bash/README.zh.md:68-70` |
| 升权梯子 / 校验 / marker | `packages/sandbox/sandbox/src/escalation.ts:64-98,108-123,210-263` |
| 审批 UI 按键纪律 | `packages/client/ui-approval/README.zh.md:21-23` |
| `never` 在 waterfall 之前 | `packages/interaction/user-approval/src/index.ts:297-302` |
| 模型可见的 never 句子 | `:74-81` |

**证据分级说明**：本仓条目均为当前 worktree 直接读取；dsh 条目为本地 checkout 的文档/源码，未 pin commit（与 11-06 的 research 文档相比可能已漂移，落地前应重新核对一次 `escalation.ts` 与 `user-approval` 的签名）。
