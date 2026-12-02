# Three-mode Permission UI Implementation Plan（Ask / Auto / Bypass）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把会话级权限选择器从 5 个 SDK 模式收敛为 3 个用户可见档位：**Ask**（每次询问）、**Auto**（按需确认）、**Bypass**（完全允许），并把 **Auto 设为新会话默认**。所有选择器统一为「图标 + 标题 + 灰色说明 + 右侧选中勾」的富菜单样式。

**Architecture:** 不改写 SDK `PermissionMode` 词表，也不引入 DSH 的 `sandbox + approval` 双轴与 `SessionPermissions`。新增一层 **Preset 投影**：用户只选 3 个 preset，每个 preset 映射到一个 canonical SDK mode（`default` / `auto` / `bypassPermissions`）；`acceptEdits`、`dontAsk` 继续作为存量兼容值被服务端接受，但不再出现在任何选择器里，显示时投影到最接近的 preset。服务端只在 `create()` 路径把缺省 mode 物化为 `auto`，不改存量会话的缺省回退。

**Tech Stack:** TypeScript、Hono、React、vitest、Testing Library、Playwright（按需）、CSS variables。

## Global Constraints

- **用户面只有 3 档**：Ask / Auto / Bypass。`acceptEdits` / `dontAsk` 不得出现在 ChatPanel、New Session、Settings、Agent Definition 等用户选择器中。
- **wire 兼容不破坏**：`POST /sessions`、resume、agent-definition 仍接受旧 5 值；读旧会话不得 400、不得丢 meta。
- **Auto 只做“新会话默认”**：`SessionManager.create()` 在调用方省略 `permissionMode` 时显式写入 `auto`；已有会话缺省 `permissionMode` 仍按现状回退 `default`，避免 resume 时静默放宽。
- **Ask / Auto / Bypass 的行为就是现有 broker 的三条分支**：Ask=`default`、Auto=`auto`（安全快路径 + classifier + 拒绝/失败回落人工）、Bypass=`bypassPermissions`。不新增权限内核。
- **Bypass 必须是“完全允许”**：broker 的 bypass 分支不再因 `.git` / `.claude` / shell rc 等敏感路径回落到人工确认；只保留 `ExitPlanMode` 评审和 `AskUserQuestion` 交互，它们不是权限，不能被 bypass 吞掉。
- **菜单样式统一**：图标 18px、标题 13px/600、说明 11px muted、行高不低于 44px、右侧 `IconCheck`；图标与文案必须从单一映射表读取，禁止各 picker 手写。
- **不迁移持久化文件**：旧值按 preset 投影显示；用户下一次主动切换时写入 canonical mode。唯一的一次性迁移仍是既有的 `plan → planMode`。

---

## DSH 对照与本方案的取舍

参考：`docs/research/2026-12-02-permission-model-refactor-dsh.md` §2、§3、§4.6、§6。

| 维度 | DSH | 本方案 | 判断 |
|---|---|---|---|
| 用户档位 | 3 个 shipped preset（read-only+ask / workspace-write+ask / full-access+never）+ Auto(EXP) + 派生 custom | 3 个 preset（Ask / Auto / Bypass） | 档位数量接近，**语义不同** |
| 底层模型 | `sandbox`（read-only/workspace/full）× `approval`（ask/never）双轴 | 单个 SDK `permissionMode` | 不引入双轴；本仓 sandbox vertical 已删除 |
| 默认档 | workspace-write + ask | Auto（按需确认） | 采用“中间档默认”，但默认更宽松 |
| Auto | 可卸载 reviewer；allow / deny→ask / 失败→deny | broker 内建 classifier；deny/错误→人工确认 | 本仓是“按需确认”，不是 fail-closed reviewer |
| Ask | workspace-write + ask；越界写入由 sandbox 拒绝 | `default`：逐次权限确认；cwd 内只读仍可能由 SDK 快路径放行 | 只有审批语义，没有只读边界 |
| Bypass | full-access + never；敏感路径硬拒绝，不询问 | `bypassPermissions`：全部 allow（本计划去掉敏感路径回落） | 选择“完全允许”，与 DSH 的 never 不同 |
| 授权 | 无持久 grant；一次一授权 + 同轮升权一次 | 现有 session allow 规则，不可见、不可撤销 | 本计划不补 grant |
| 计划 | 独立相位 | 已是独立软 `planMode`（`a49135bb`） | 已对齐方向 |
| 审计 | `approval/asked|decided` 事件对 | 无 | 不在本计划范围 |

**结论：** 抄 DSH 的 **产品面**——少档位、默认中间档、每档写清后果、图标+说明+勾；**不抄**它的沙箱强制、`never` 语义、reviewer fail-closed、grant/审计内核。本方案是“SDK 模式的三档 UX 投影”，不是 DSH preset 引擎的等价实现。

---

## 3 档定义

| Preset | Canonical mode | 标题 | 说明 | 默认 |
|---|---|---|---|---|
| Ask | `default` | Always ask | Confirm each tool call that needs permission before it runs. | 否 |
| Auto | `auto` | Ask when needed | Only risky actions ask for confirmation. Safe edits and reads run automatically. | **是（新会话）** |
| Bypass | `bypassPermissions` | Allow everything | Unrestricted internet access and edits to any file on this computer. | 否 |

显示顺序固定为 **Ask → Auto → Bypass**（风险从低到高）；`Shift+Tab` 循环同序。Auto 行在新建会话时默认带勾，不额外加 “Recommended” 文案。

存量投影：

| 旧 mode | 显示 preset | 运行行为 |
|---|---|---|
| `default` | Ask | 不变 |
| `acceptEdits` | Auto | 首次读取即投影显示为 Auto；不重写磁盘，用户下次切换时落 canonical |
| `dontAsk` | Ask | 首次读取即投影显示为 Ask；不重写磁盘 |
| `auto` | Auto | 不变 |
| `bypassPermissions` | Bypass | 不变 |
| `plan` | — | 已由 `normalizePlanModeMeta` 转为 `planMode + default`，不经过本层 |

`acceptEdits` / `dontAsk` 的投影是“最接近的用户档位”，不承诺逐字节等价：`acceptEdits` 仍比 Auto 少一层 classifier 放行，`dontAsk` 仍会自动拒绝而不是弹窗。选择器不再提供这两个精确语义；需要它们的 agent-definition 仍可在 wire 层使用旧值。

---

## UI 规范

目标视觉对照用户截图：

```
[hand]   Always ask                                      (check)
         Confirm each tool call that needs permission...
[check]  Ask when needed                                ✓
         Only risky actions ask for confirmation.
[oct]    Allow everything
         Unrestricted internet access and edits...
```

- 容器：沿用 `ContextMenu` 的 portal / 定位 / Escape 语义；权限菜单宽 288–320px。
- 行：`display:grid`，左图标列 22px，中文案列 1fr，右勾列 16px；`padding: 9px 10px`；行间 2px。
- 标题：`font-size:13px; font-weight:600; line-height:1.35`。
- 说明：`font-size:11px; color:var(--text-muted); line-height:1.35; margin-top:1px; white-space:normal`。
- 选中：仅右侧 `IconCheck`，不改变整行背景；hover/active 用现有 `ctx-menu-item:hover` 色。
- 可访问性：选中项 `role="menuitemradio"` + `aria-checked="true"`；说明通过 `aria-describedby` 关联；标题 + 说明都进入读屏名称。
- 图标：
  - Ask：`Hand`（新增 `IconHand`）
  - Auto：`CircleCheck`（新增 `IconCheckCircle`）
  - Bypass：`OctagonAlert`（新增 `IconOctagonAlert`）
  - 旧 mode 投影后使用同一套图标；未知 mode 仍回落 `IconShield`。

---

### Task 1: Preset 词表、默认值与兼容投影

**Files:**
- Modify: `shared/permission-modes.ts`
- Modify: `src/types.ts`
- Modify: `server/permission-modes.ts`
- Test: `shared/permission-modes.test.ts`（新建）、`src/types.test.ts`

**Interfaces:**
- `export type PermissionPresetId = 'ask' | 'auto' | 'bypass'`
- `export interface PermissionPreset { id: PermissionPresetId; mode: PermissionMode; label: string; description: string }`
- `export const PERMISSION_PRESETS: readonly PermissionPreset[]`（顺序 Ask/Auto/Bypass）
- `export const DEFAULT_NEW_SESSION_PERMISSION_MODE = 'auto' as const`
- `export function presetForMode(mode: PermissionMode): PermissionPresetId`
- `export function canonicalModeForPreset(id: PermissionPresetId): PermissionMode`
- `export function isAcceptedPermissionMode(value: unknown): value is PermissionMode`：仍接受 5 个 SDK 值，供旧客户端/存量 meta/agent-definition 使用。
- `export function isPresetPermissionMode(value: unknown): value is PermissionMode`：只接受 3 个 canonical 值，仅供 UI 提交校验/测试。

- [ ] 保留 `PermissionMode` 为 SDK 的 5 值 union，不删 `acceptEdits` / `dontAsk`。
- [ ] 把 `USER_SELECTABLE_PERMISSION_MODES` 改名为 `ACCEPTED_PERMISSION_MODES`（5 值）；所有 server 导入点跟随改名，避免“可选”与“可接受”混淆。
- [ ] `PERMISSION_PRESETS` 的 `mode` 固定为 `default` / `auto` / `bypassPermissions`。
- [ ] `presetForMode` 用穷尽 switch：`default→ask`、`acceptEdits→auto`、`auto→auto`、`dontAsk→ask`、`bypassPermissions→bypass`。
- [ ] `src/types.ts` 的 `PERMISSION_MODES` 改为 `PERMISSION_PRESETS.map(p => p.mode)`；`PERMISSION_MODE_CYCLE` 改为 `default → auto → bypassPermissions`。
- [ ] 测试钉住 5→3 投影表、preset 顺序、默认常量，以及 `plan` 不在任何列表。

**Exit criteria:** 类型检查通过；旧 5 值仍能通过 `isAcceptedPermissionMode`；UI 侧只暴露 3 值。

---

### Task 2: 共享展示层与图标

**Files:**
- Modify: `src/components/permission-mode-display.tsx`
- Modify: `src/components/icons/ToolIcons.tsx`
- Test: `src/components/permission-mode-display.test.tsx`

- [ ] `PERMISSION_MODE_LABELS` / `PERMISSION_MODE_SHORT_LABELS` 改为按 preset 生成：
  - 长标签：`Always ask` / `Ask when needed` / `Allow everything`
  - 短标签：`ask` / `auto` / `bypass`
- [ ] 新增 `permissionPresetDescription(mode)`，直接读 `PERMISSION_PRESETS` 的 `description`；不在组件里复制文案。
- [ ] 新增 `permissionPresetFor(mode)`，所有 legacy mode 先投影再取 label/icon/description。
- [ ] `PermissionModeIcon` 按 preset 渲染 `IconHand` / `IconCheckCircle` / `IconOctagonAlert`；`acceptEdits` 显示 Auto 图标，`dontAsk` 显示 Ask 图标，未知值显示 `IconShield`。
- [ ] `ToolIcons.tsx` 只新增 `Hand`、`CircleCheck`、`OctagonAlert` 三个 lucide-backed export；不手绘 path。
- [ ] 更新测试：不再断言 `dontAsk` 的 lock 图标；改为断言三个 preset 图标互异、legacy 投影正确、未知值回落 shield。

**Exit criteria:** 所有 label/icon/description 只有一个来源；旧 mode 不再渲染旧文案。

---

### Task 3: `ContextMenu` 支持富行（图标 + 标题 + 说明 + 勾）

**Files:**
- Modify: `src/components/ContextMenu.tsx`
- Modify: `src/styles/*`（ctx-menu 样式，按现有文件落点）
- Test: `src/components/ContextMenu.test.tsx`

**Interfaces:**
- `ContextMenuItem` 新增：
  - `description?: string`
  - `checked?: boolean`
  - `checked` 存在时该行使用 `role="menuitemradio"` 与 `aria-checked`；普通行仍 `menuitem`。
- 渲染结构：
  ```tsx
  <span className="ctx-menu-icon">{icon}</span>
  <span className="ctx-menu-copy">
    <span className="ctx-menu-label">{label}</span>
    {description && <span className="ctx-menu-description" id={descId}>{description}</span>}
  </span>
  {checked && <IconCheck className="ctx-menu-check" />}
  ```
- 分隔符、子菜单、键盘导航（Arrow/Home/End/Tab）保持现状；富行仍可聚焦。

- [ ] 抽出 `ContextMenuRow` 供顶级菜单和子菜单共用，避免两套渲染漂移。
- [ ] `aria-describedby` 只在有 description 时设置；`aria-label` 不再覆盖标题。
- [ ] CSS 新增 `.ctx-menu-item-rich` / `.ctx-menu-copy` / `.ctx-menu-description` / `.ctx-menu-check`，保留旧 `.ctx-menu-item` 的普通单行布局。
- [ ] 测试：description 渲染、check 渲染、`menuitemradio` + `aria-checked`、键盘导航仍只聚焦可用行、普通菜单回归不变。

**Exit criteria:** 其他 ContextMenu 调用零视觉变化；权限菜单具备截图式三段布局。

---

### Task 4: 三个用户选择器接入 preset

**Files:**
- Modify: `src/components/ChatPanel.tsx`
- Modify: `src/components/session-list/NewSessionDialog.tsx`
- Modify: `src/components/SettingsPanel.tsx`
- Modify: `src/components/agent-definitions/AgentDefinitionForm.tsx`
- Modify: `src/components/session-list/SessionCard.tsx`
- Modify: `src/components/session-list/SessionHoverContent.tsx`
- Test: `ChatPanel.*.test.tsx`、`NewSessionDialog.test.tsx`、`SettingsPanel.*.test.tsx`、`AgentDefinitionForm.test.tsx`、`SessionCard.test.tsx`

- [ ] `ChatPanel` 权限菜单改为 `PERMISSION_PRESETS.map(...)`，每行传 `label/description/checked`；删除“用 `IconCheck` 当 icon、空格当占位”的旧写法。
- [ ] `commitPermissionMode` 接受 preset id，写入 `canonicalModeForPreset(id)`；若当前值未变（按投影比较）则不请求。
- [ ] `NewSessionDialog` 初始 state 改为 `DEFAULT_NEW_SESSION_PERMISSION_MODE`；`permissionOptions` 用 `sub` 放说明、`icon` 放 preset 图标、默认 Auto 带 `selected`。
- [ ] `SettingsPanel` 的 `<select>` 选项改为 3 个 preset；`value` 先投影，`onChange` 写 canonical；存量 legacy 不会出现空选项。
- [ ] `AgentDefinitionForm` 的 `permissionMode` 选项改为 3 个 preset；已有 legacy 值显示为投影 preset，保存时写 canonical。
- [ ] `SessionCard` / `SessionHoverContent` 的 badge 与 tooltip 使用投影后的 label；legacy 会话显示 Auto/Ask，不显示 `accept edits` / `lockdown`。
- [ ] 测试覆盖：菜单只有 3 行、顺序 Ask/Auto/Bypass、说明文本、Auto 默认勾选、legacy 会话投影、切换写入 canonical。

**Exit criteria:** 所有主用户面只有 3 档；旧会话打开不空白、不报错。

---

### Task 5: 新会话默认 Auto

**Files:**
- Modify: `server/session-manager.ts`（`create()` 的 `withDefault`）
- Modify: `src/App.tsx`（默认快速创建 body）
- Test: `server/session-manager.test.ts`、`src/App.default-session.test.tsx`、`NewSessionDialog.test.tsx`

- [ ] `SessionManager.create()` 在 `opts.permissionMode` 为 `undefined` 时写入 `DEFAULT_NEW_SESSION_PERMISSION_MODE`，并在 `snapshotMeta` / `Session.permissionMode` / 日志中看到 `auto`。
- [ ] 不改变 `resume` / `fork` / `clear` 对 persisted meta 的继承；缺省 meta 的旧会话仍回退 `default`。
- [ ] `App.tsx` 的 quick-create 默认 body 从 `default` 改为 `auto`。
- [ ] 测试：新建无 mode → `auto`；显式 `default` → 保持 `default`；resume 缺 mode → 仍 `default`；New Session 对话框初始 Auto。
- [ ] 在 `DEFAULT_NEW_SESSION_PERMISSION_MODE` 旁写注释：只影响新建，不影响存量恢复；避免以后有人把 broker 的 fallback 一并改掉。

**Exit criteria:** 新会话 UI 与后端都显示/运行 Auto；旧会话不被静默放宽。

---

### Task 6: Bypass 行为对齐“完全允许”

**Files:**
- Modify: `server/permission-broker.ts`
- Test: `server/permission-broker.test.ts`、`server/accept-edits-bash.test.ts`（仅更新受影响的 bypass 断言）

- [ ] 删除 bypass 分支里的 `serverConfig.allowSensitivePathEdits` 特判与 `isSensitiveAutoEditPath` / `BASH_SENSITIVE_PATH_RE` 回落；`mode === 'bypassPermissions'` 在 `ExitPlanMode` / `AskUserQuestion` 之后直接 allow 所有工具。
- [ ] 保留 `ExitPlanMode` 评审、`AskUserQuestion`、plan 入口等前置交互；它们不是权限，bypass 不得吞。
- [ ] 明确 `allowSensitivePathEdits` 仍服务 `acceptEdits` / `auto`，不从配置层删除。
- [ ] 测试矩阵：
  - Ask：`Edit` 在 cwd 内仍询问（或按当前 SDK 快路径断言实际行为），Bash 询问；
  - Auto：安全编辑 allow、危险命令走 classifier/人工；
  - Bypass：`.git/config`、`.claude/settings.json`、`rm` 均 allow，不再产生 pending；`ExitPlanMode` 仍产生 plan-review。
- [ ] 更新代码注释：bypass 是显式危险档，用户文案承诺“any file”，host 不再二次拦截。

**Exit criteria:** Bypass 行为与 UI 文案一致；Ask/Auto 行为零变化。

---

### Task 7: 文档、回归与清理

**Files:**
- Modify: `docs/manual.zh-CN.md` / `docs/manual.en.md` 第 5 章
- Modify: `docs/superpowers/specs/2026-12-02-permission-model-refactor-dsh.md`（仅在需要标注“本仓选择 3 档 UX，不采用 DSH 双轴”时加一段）
- Test: 全套相关 vitest + `npm run typecheck` + `npm run lint`

- [ ] 手册改为 3 档表格 + 新菜单截图位置；删除 `acceptEdits` / `dontAsk` 的用户可见说明，保留“存量会话兼容”脚注。
- [ ] 说明 Auto 为新会话默认；说明 Bypass 不再对敏感路径二次确认。
- [ ] 删除代码中“6 modes / 5 modes 可选”的过时注释；保留 `acceptEdits`/`dontAsk` 的 broker 语义注释。
- [ ] 全量 grep：`accept edits`、`lockdown`、`Autonomous`、`PERMISSION_MODE_SHORT_LABELS`、`PERMISSION_MODES`，确认用户面不再泄漏旧档位。
- [ ] 验证命令：
  - `node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit`
  - `node node_modules/typescript/bin/tsc -p tsconfig.node.json --noEmit`
  - `node node_modules/vitest/vitest.mjs run src/components/permission-mode-display.test.tsx src/components/ContextMenu.test.tsx src/components/ChatPanel.side-chat.test.tsx src/components/session-list/NewSessionDialog.test.tsx src/components/SettingsPanel.commit-drafts.test.tsx src/components/agent-definitions/AgentDefinitionForm.test.tsx server/permission-broker.test.ts server/session-manager.test.ts`
  - `npx eslint <changed files>`

**Exit criteria:** 手册、代码、UI 三处一致；无旧档位残留在用户面。

---

## Test Matrix（必须有一条断言钉住）

| 场景 | 期望 |
|---|---|
| 新会话无 `permissionMode` | `auto`，UI 勾 Auto |
| 旧会话 `acceptEdits` | UI 显示 Auto；不写盘；不 400 |
| 旧会话 `dontAsk` | UI 显示 Ask；不写盘；不 400 |
| 旧会话 `permissionMode` 缺失 | 仍按 `default` 运行，UI 显示 Ask |
| ChatPanel 菜单 | 3 行、顺序 Ask/Auto/Bypass、每行有 description、选中勾唯一 |
| New Session | 初始 Auto；提交 body `permissionMode:'auto'` |
| Settings `<select>` | legacy 值投影后仍能正确显示，不出现空白 option |
| Bypass + `.git/config` | allow，无 pending |
| Bypass + `ExitPlanMode` | 仍产生 plan-review |
| Auto + 危险命令 | classifier 拒绝/失败后进入人工 pending，不静默执行 |
| Ask + 普通写 | 进入人工 pending |
| `plan` 旧 meta | 仍迁为 `planMode + default`，不经过 preset 投影 |

---

## Out of Scope / 后续

- **不引入 DSH 的 sandbox/approval 双轴、`SessionPermissions`、grant 仓、审批审计**。这些是独立的内核工程；本计划只改用户面 3 档投影。
- **不恢复 read-only preset**。本仓已删除 sandbox vertical（`2f69ed56`），做一个没有真实边界的“只读”档是错误承诺。
- **不改变 Auto 的 classifier 算法/成本**。Auto 成为默认后 classifier 调用量会上升，沿用现有 limiter 与“拒绝/失败回落人工”，不做 fail-closed。
- **raw `FlagSettingsEditor` / `StructuredPanel` 暂不纳入**：前者编辑 SDK `permissions.defaultMode` 原始配置，后者是 debug 面板；如果后续要求“全站只能看到 3 档”，另开清理任务，避免本计划把高级配置能力误删。
- 文档截图需在实现后重新截取；本计划不生成 mockup 资产。

## Acceptance

1. 任何用户选择器都不再出现 `accept edits` / `lockdown` / `Autonomous`。
2. 新会话默认 Auto，且 ChatPanel、New Session、Settings 三处一致。
3. Ask / Auto / Bypass 的说明文案与实际 broker 行为一致；Bypass 不再对敏感路径二次询问。
4. 旧会话可正常打开、resume、切换；`acceptEdits` / `dontAsk` 不因 UI 收窄而 400。
5. DSH 对照结论落到文档：借产品面，不借内核；不把 3 档说成 DSH 3+1 的等价实现。
