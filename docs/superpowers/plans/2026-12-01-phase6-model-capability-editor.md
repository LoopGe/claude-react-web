# Phase 6 — 模型能力声明的完整编辑器（Model Capability Editor）

## Status

- Phase: 6 (declaration surface — makes `modelCapabilities` a first-class, editable profile fact)
- Date: 2026-12-01
- Status: implemented (`d631c504`) — decision record: `.agents/notes/implemented/feature/2026-12-01-model-capability-editor.md`
- Revised: 2026-12-01（DSH 对照后：写入期拒绝而非静默丢弃、继承值显式化、删 `Copy catalog values`；并按 Phase 5 刚加固的 spawn-snapshot 不变式撤销「活会话自动重投影」）
- Revised again: 2026-12-01（review 后的修复期 6f–6i：把「保存成功」与「已经生效」拆成两个事实，见文末「修订：保存 ≠ 生效」）
- Depends on: Phase 5 声明式模型能力（`.agents/notes/implemented/feature/2026-12-01-declared-model-capabilities.md`）
- Target: `server/routes/profiles.ts`, `server/profiles.ts`, `server/session-manager.ts`, `src/hooks/useProfiles.ts`, `src/components/ProfilesSettingsTab.tsx`, `src/components/ModelCapabilitiesSection.tsx`(新), `src/styles/utilities.css`, `CONFIG.md`
- 形态：**完整编辑器**，不是「一行一个开关」的最小可用形态。目标是让用户在 App 内完成 Phase 5 里只能手改 `config.json` 的全部操作，并且看到自己改的东西在会话里长什么样。

## Problem

Phase 5 把「按 id 子串猜能力」换成了「按精确路由声明能力」，但声明只有写入端、没有操作端。落实为四个已核实的缺口：

1. **读不到**。`GET /profiles` 的 `toWire()`（`server/routes/profiles.ts:25-42`）只投影 `id/name/authTokenMasked/baseUrl/modelList/recapModel/commitMessageModel/isActive`，而 `ProfilesSettingsTab` 走的是 `useProfiles` → `GET /profiles`（`src/hooks/useProfiles.ts:42`）。`GET /config/full` 虽然已经投影了 `modelCapabilities`（`server/routes/config-routes.ts:257-268`），但那个面在设置页里没人读——「声明在 wire 上有、在列表上无」。
2. **存不进去**。`PUT /profiles/:id` 的字段白名单是 7 个（`server/routes/profiles.ts:126-164`），声明被 `{...prev}` 原样保留但永远改不了；`POST /profiles` 从模板复制时只拷了 7 个字段（`82-99`），**「从当前 profile 复制」会静默丢掉全部声明**，落成 fail-soft。这条即使不做 UI 也是 bug。
3. **看不到自己改了什么**。改完 `config.json` 后，唯一反馈是会话里 chip 消失或出现；用户无法判断「这条路由到底被判成什么、为什么」。而 `coerceModelCapabilities` 是静默丢弃（`server/profiles.ts:58-112`，只写日志），用户打错的字被删掉且没有回执。
4. **改完对已开的会话不生效，而且这是对的**。Phase 5 的 `applyCapabilityProjection` 解析的是 `s.spawnProfile`（spawn 时的 profile 对象快照），不是实时 config：provider 手里握着同一个对象，wire gate 也从它解析，所以 chip 与请求不可能分叉（`server/session-manager.ts:6340-6355`）。**任何「保存声明后立刻重投影活会话」的做法都会制造 chip 说支持、wire 却不发的假象**。正确做法是把「尚未生效」显式告诉用户，并提供一次显式重启。

## 决策

### 1. 编辑器放在 Profiles tab 的每个 profile 卡片里

`ProfilesSettingsTab` 的 `ProfileCard`（`src/components/ProfilesSettingsTab.tsx:268`）在 `Models` 与 `Recap Model` 之间新增一节 `Model capabilities`。不新开 settings tab：声明是 profile 作用域的事实，必须和 `modelList` 对照着看（声明键只能是列表里的精确 id）。

### 2. 客户端直接复用 `shared/model-capability`，不新增端点

`src` 已经从 `shared/` 里运行时 import 过多个模块（`src/App.tsx:67-144` 等），而 `shared/model-capability.ts` 是 host-free 的。所以表里的「生效值 / 来源」由客户端调用同一份 `resolveModelCapabilities`、`SHIPPED_MODEL_CAPABILITIES`、`EFFORT_LEVEL_VALUES` 算出。

被否掉的方案：新增 `GET /model-catalog` 把 catalog 传到 wire。理由——那是同一份事实的第二份拷贝，Phase 5 刚为「两份判定漂移」付过代价；客户端算展示值、服务端仍是唯一权威，这个分界足够清楚。

### 3. 每字段可「继承」，且继承值必须显示出来

`profile.modelCapabilities[<id>]` 里的每个字段都可能是「未写」——未写即继承 catalog，catalog 未命中即 fail-soft。UI 必须能表达这个三态，否则用户一旦碰了 `thinking` 就会把 `effort` 一起固化成一个可能过时的值。

（DSH 的做法值得抄：它的模型行每个字段留空即继承，placeholder 里填的就是继承值——*"Each empty field shows and keeps the inherited value"*，`ui-settings-models/README.md`。我们照做。）

- `thinking` / `fastMode`：`Inherit (on)` / `Inherit (off)` / `On` / `Off` —— Inherit 档直接显示继承到的是什么
- `effort`：`Inherit (5 levels)` / `Inherit (none)` / `None` / 具体子集（可多选、可不连续）；`None` 与 `Inherit (none)` 是两件事——前者显式 `[]`，后者依赖 catalog
- 一个字段都没写 → 删掉该 id 的键（整条声明消失）

### 4. 写协议：整图替换，**写入期拒绝**而不是静默丢弃

`PUT /profiles/:id` 接受 `modelCapabilities`：

```
{ "modelCapabilities": { "<exact id>": { "thinking": true, "effort": ["low","high"] } } }
```

- 对象 = **整图替换**（与 `modelList` 同构）；`{}` / `null` = 清空全部声明；其它类型 → 400。
- 语义错误（未知字段、类型错、非法 level、空 id）在**写入期整单拒绝**：`HttpError(400, …, { error, issues: [{ model, field?, reason, detail? }] })`（`HttpError` 支持结构化 body，`server/errors.ts:6-15`）。UI 把 issue 落到对应行/字段标红。
- 成功响应 `{ ok: true, profile: <toWire>, liveSessions: string[] }`。
- **加载期策略不变**：`coerceModelCapabilities` 仍是 warn+drop、永不阻断启动（手写 `config.json` 必须能 boot）。

实现：把校验拆成 `describeModelCapabilities(raw) → { value, issues }`，`coerceModelCapabilities` 变成「describe + 逐条 log.warn + 返回 value」的薄壳（读路径行为不变），路由用 describe 做 400 与 issues。**不在客户端复制校验逻辑**——DSH 的做法是「同一份 schema、UI 做镜像校验」，我们没有 schema 层，只能靠服务端 authoritative + 结构化 issue 落到行。

被否掉的方案：

- **per-key PATCH**：`PUT` 已经是 read-modify-write、写队列串行，逐键语义需要额外的「删除 vs 未写」区分，收益只是省几百字节。
- **服务端 coerce 后回 warnings、照样保存**（本文上一版的方案）：用户打错的条目被删掉、只剩一条警告——和现在「只有日志知道」是同一类问题。DSH 的教训是**语义错误要留在用户眼前**（它把 schema-valid 但 resolver-invalid 的 `duplicate catalog model` 存下来，Provider 行一直显示诊断直到修好，`llm-deepseek/tests/dynamic-config.spec.ts:281-293`）。

### 5. 不自动清理「未挂靠」声明，但 UI 必须显形

`modelList` 之外的键（手改 JSON、或删模型后残留）不会生效。服务端读路径保留（用户的原始数据不该被读操作删掉），客户端在表格下方单列一节 `Declarations for models not in this list`，可逐条删除，也可「Add to model list」（把它加进 `modelList` 并置为末位）。

### 6. 复制语义：模板复制时按新 modelList 过滤

`POST /profiles` 复制 `templateSource?.modelCapabilities`，只保留同时存在于新建 `modelList` 的键。理由：跨 profile 复制不该带入不可达声明。`blank` 模板（`DEFAULT_PROFILE`）没有声明，行为不变。

### 7. 与 `modelList` 编辑联动

- **删除模型**（`removeModel`，`404-414`）：若该 id 有声明，删除按钮的二次确认里点明「同时移除该模型的 N 条声明」；删除后声明一起删（不弹二次窗口）。
- **重命名模型**（`commitModelEdit`，`419-433`）：声明跟着 id 迁移。若新 id 已存在声明，保留新 id 的、丢弃旧的，并在卡片顶部提示「`old` 的声明未迁移（`new` 已有声明）」。
- 这两条和现有的 `recapModel` / `commitMessageModel` 跟随规则保持同一套语义。

### 8. 「尚未生效」显式化 + 一次可选的显式重启（不自动重投影）

按 spawn-snapshot 不变式，已开着的会话在下次 respawn 之前一直用旧声明。方案：

- `PUT /profiles/:id` 成功后额外返回 `liveSessions: string[]`（服务端遍历 live session，匹配 `effectiveProfileFor(s.spawnProfileId ?? s.profileId)?.id === profileId`；纯计数，不动状态、不广播）。
- 非空时卡片显示：「3 running sessions still use the previous declaration」+ `Restart them` 按钮。
- 按钮打 `POST /profiles/:id/restart-sessions`：逐个 `sm.restart(id)`，busy/dead 的跳过并回报——完全复用 `PUT /profiles/activate` 里 `restartSessions` 的既有写法（`server/routes/profiles.ts:196-229`）。
- 不重启、不切模型的会话下一次 respawn 自然拿到新声明。`PUT /profiles/activate` 语义不变。

被否掉的方案：保存后自动 `applyCapabilityProjection` 全部会话。它会让 chip 与 wire gate 分叉（gate 解析的是 spawn 快照），与 Phase 5 的核心不变式直接冲突。DSH 能靠 `llm/models-updated` 事件让所有消费者重读，是因为它的能力是**每请求现算**的；我们的 wire gate 绑在会话快照上，事件驱动重读在这里只会制造假一致。

### 9. 保留「编辑原始 JSON」

每个卡片底部一个 `Edit JSON` 链接，打开对话框：单 profile 的声明全图 textarea + 客户端形状自检（只提示，最终由服务端 400 + issues 裁决）+ 保存走同一条 `PUT`。理由：声明是开放形状（服务端只认三个字段但允许 `{}`、允许空键值对顺序），批量粘贴和「一次给十条路由」的场景不该被迫回到终端；Phase 5 之前这条路本来就是用户手改文件的唯一路径，不能堵掉。

### 10. 行内预览与 advisory

每行右侧显示「会话里会看到」的 chip 预览（Thinking / Effort / Fast 三枚，用 `ChatPanel` 同款配色与文案，`src/components/ChatPanel.tsx:717/728-730/759`），让用户改之前就知道结果。以下情况给黄色 advisory（**不阻断保存**）：

- `fastMode: true` 而该 id 不在 opus 4.8 / opus 5 系（wire 上是 Anthropic 专属，别的端点多半 400）
- 声明值与 catalog 值完全相同（提示「继承即可，无需声明」，给一键删除）
- `thinking: true` 而 `effort` 为空：不告警（组合合法，只是不发 effort）

工具条里**没有** `Copy catalog values`。把继承值固化成显式声明只会制造「catalog 升级后声明过时」的新漂移；要「恢复出厂的判断」的正确操作是删声明，见 `Restore defaults`。

## DSH 对照（决策依据）

对照对象是 `D:\codes\deepseek-harness` 的 `packages/llm/{llm,llm-deepseek,llm-pi-ai}` 与 `packages/client/ui-settings-models`。骨架同构（精确路由解析 `resolveModelInfo(provider, model)`、catalog 明确是 advisory：*"catalog membership is advisory, not request validation"*，`llm/src/types.ts:368`），层次不同。

| 维度 | DSH | Phase 6 |
|---|---|---|
| 能力事实来源 | 适配器插件代码 + provider settings schema | profile 声明 + 仓库内 catalog |
| 粒度 | DeepSeek：thinking/默认 effort 是 route 级；effort 列表 per-model（pi-ai 的 `reasoningEfforts`） | thinking/effort/fastMode 全部 per exact route |
| 解析时机 | 每请求 `resolveModelInfo` 现算（走适配器） | 每请求 `streamFor` 解析 + **会话 spawn 快照投影** |
| 请求侧违例 | effort 不在列表 → 抛 `UNSUPPORTED_REASONING_EFFORT`，*"no clamping or aliasing"*（`llm/src/index.ts:906-941`） | 不在列表 → build 时省略 |
| 默认值 | `defaultEffort` materialize 进请求 | 不 materialize，靠会话 `effortLevel` |
| 校验策略 | 写：schema 拒绝；语义错误存下但 resolve 时报、Provider 行显示诊断 | 写：400 + 结构化 issues；加载：warn+drop |
| 编辑器位置 | Settings → Models 页，一行一个 provider 卡 | Settings → Profiles 卡内新节 |
| per-model 可编辑字段 | id / name / contextWindow / maxTokens / 输入类型 /（pi-ai）reasoning levels | 仅三枚能力字段 |
| 继承表达 | 字段留空 = 继承，placeholder 显示继承值；`Customized / Restore defaults` | 三态档位，档位文案带继承值；`Restore defaults` |
| 保存后刷新 | `llm/models-updated` / `llm/adapters-updated` 事件，消费者重读 | 显式提示 + `Restart them`（见决策 8） |
| 发现 | `discoverModels` 只给 id/name/contextWindow/maxTokens/modalities，**不含能力**（`types.ts:341`） | 无发现 |

**抄了的三点**：继承值显示（决策 3）；失败落到行/字段（决策 4 的 `field` 维度，对应 DSH `ModelRow` 的 `failures: Map<ModelField, Key>`，`ModelRow.tsx:44,78-84`）；`Restore defaults` 而不是「固化出厂值」（决策 10）。

**没抄的三点**：provider 级 effort 开关——DSH 自己写明 *"effort is a per-model capability, so a provider-scoped control could only be set to a value some models reject"*，我们一个 profile 里挂着 sonnet/opus/haiku 三条，route 级默认必错；事件驱动重读——理由见决策 8 末尾；fail-loud 拒绝整份配置加载——手写 `config.json` 必须能 boot，加载期仍 warn+drop。

## UI 规格

### 结构

```
[Profile card]
  Models
    ... row / row / row ...
    Recap Model                              ← 仍在 Models 节内
    Commit message model
  Model capabilities                         ← 新节，紧随整个 Models 节之后
    <计数行> 3 models · 1 declared · 2 from catalog
    [Restore defaults]  [Edit JSON]                     ← 工具条（按需显示）
    <未生效提示> 3 running sessions still use the previous declaration  [Restart them]
    ┌───────────────────────────────────────────────────────────────┐
    │ Model                    Thinking   Effort    Fast    Source  │
    │ claude-opus-4-8          on        5 levels  on      declared│
    │ anthropic/claude-sonnet… on        4 levels  off     catalog │
    │ ppio/pa/custom-model     off        none     off     default │
    └───────────────────────────────────────────────────────────────┘
    Declarations for models not in this list      ← 仅当有孤儿键
```

位置说明：Recap/Commit 两个下拉在实现里是 Models 节**内部**的行（`ProfilesSettingsTab.tsx` 的 `<section>` 在模型行之后还渲染这两个 select），所以能力编辑器排在**整个 Models 节闭合之后**，而不是「模型列表与 Recap Model 之间」。

点一行展开（复用 `AnimatedCollapse`，卡片里已经在用）：三个控件 + 「会话里会看到」的 chip 预览 + 「Remove declaration」+ advisory 文案。桌面是四列网格，移动端降为卡片堆叠（`useIsMobile` 已在文件里）。

### 控件

| 字段 | 控件 | 值域 |
|---|---|---|
| Thinking | 三段 segmented（自带 `.settings-cap-seg`，见下方说明） | `Inherit (on|off)` / `On` / `Off` |
| Effort | chips 多选 + `Inherit (… levels)` / `None` | `undefined / [] / EFFORT_LEVEL_VALUES` 子集 |
| Fast mode | 三段 segmented | `Inherit (on|off)` / `On` / `Off` |
| 样式来源 | `.settings-cap-seg`（`src/styles/utilities.css`） | 仓库里的 `.segmented` / `.segmented-btn` 只存在于 `src/styles/messages.css` 且没有任何 TSX 在用，属于遗留样式，不要复用 |
| Source | 只读 badge | `declared / catalog / default` |

### 状态与交互

- **dirty**：任何声明改动置脏，走现有的卡片统一 Save（`dirtySavesRef` / `saveAllRef`，`326-332`），不引入即时保存——配置文件写入要过 `queueConfigWrite`，一次保存一次写。
- **保存失败**：400 的 `issues` 落到行/字段（标红 + 就地文案），卡片保持 dirty，不回滚用户输入。
- **保存成功**：用回执 `profile` 同步本地 state（服务端才是权威）；`liveSessions` 非空 → 显示「尚未生效」条。
- **Restore defaults**：二次确认，删掉本 profile 全部声明（等价 `null`）。
- **空态**：`modelList` 为空时整节隐藏（卡片本来也存不了）。全部未声明时表格照常显示（每行 `default` 或 `catalog`），因为「我的路由被判成什么」本身就是有用的信息。
- **a11y**：segmented 用 `role="radiogroup"` + `aria-pressed`（沿用 `AccentPicker.tsx:94` 的写法）；effort chips 用 `role="group"` + 每枚 `aria-pressed`；行展开按钮 `aria-expanded`。

### 客户端状态形状

```ts
// ProfileCard 内新增；只保存「显式声明」，继承不落地
const [declarations, setDeclarations] = useState<Record<string, ModelCapabilityDeclaration>>(
  () => profile.modelCapabilities ?? {},
)
// 展示值永远现算，不缓存——catalog 是编译期常量，profile 是本次编辑的草稿
const effective = (id: string) => resolveModelCapabilities({ modelCapabilities: declarations }, id)
```

保存体在现有 `updates` 上加一个键：`modelCapabilities: Object.keys(declarations).length ? declarations : null`。

## 代码改动清单

### 服务端

1. `server/profiles.ts`
   - 新增 `describeModelCapabilities(raw) → { value, issues }`；`issues` 元素 `{ model, field?, reason, detail? }`，`reason` 取 `empty-model-id | not-an-object | unknown-field | thinking-not-boolean | fastMode-not-boolean | effort-not-array | invalid-effort`。
   - `coerceModelCapabilities` 改为调用 describe 并逐条 `log.warn`（读路径行为与文案不变）。
   - 新增 `declarationsForModelList(capabilities, modelList)`（模板复制过滤）。
2. `server/routes/profiles.ts`
   - `toWire()` 加 `modelCapabilities`（有则浅拷贝）。
   - `POST` 的 `created` 加 `modelCapabilities = declarationsForModelList(templateSource?.modelCapabilities, modelList)`。
   - `PUT` 白名单加分支：`null` → `delete`；对象 → `describe`，`issues.length > 0` → 400（`{error, issues}`），否则赋值；成功响应 `{ok:true, profile, liveSessions}`。
   - 新增 `POST /profiles/:id/restart-sessions`：body `{ sessionIds: string[] }`，逐个 `sm.restart` 并回报 `{restarted, skipped}`（同 `activate` 的写法）。
3. `server/session-manager.ts`
   - 新增只读 `liveSessionIdsOnProfile(profileId: string): string[]`：遍历 `sessions`，匹配 `effectiveProfileFor(s.spawnProfileId ?? s.profileId)?.id`。不改状态、不广播、不加锁。
   - `applyCapabilityProjection` 保持现状（解析 `s.spawnProfile`）。

### 客户端

4. `src/hooks/useProfiles.ts`：`update` 返回 `{ profile?, liveSessions? }`（失败时错误由 `api.put` 抛出，body 里带 `issues`）。
5. `src/components/ModelCapabilitiesSection.tsx`（新，约 340 行）：表格、行展开、三档控件、孤儿区、`Restore defaults`、`Edit JSON`、`Restart them`、issue 落地。
6. `src/components/ProfilesSettingsTab.tsx`：`ProfileCard` 加 `declarations` state、dirty 联动、保存体、issue/未生效提示、`removeModel` / `commitModelEdit` 联动、渲染新节。
7. `src/styles/utilities.css`：表格网格、三段控件复用、chip 预览、advisory 与 issue 颜色（settings 样式都在这个文件）。

### 文档

8. `CONFIG.md` 的 `modelCapabilities` 节扩写：GET 投影、PUT 整图替换 / `null` 清空 / 400 issues、模板复制过滤、`liveSessions` 与重启语义、孤儿键保留策略、加载期 warn+drop 不变。
9. `.agents/notes/implemented/feature/2026-12-01-model-capability-editor.md`：新建决策记录（含被否方案：catalog 走 wire、per-key PATCH、warnings 回执、自动重投影、`Copy catalog values`）。

## 阶段

### 6a — 服务端契约
`describeModelCapabilities` + `issues`；`toWire` 投影；`POST` 模板复制过滤；`PUT` 校验/替换/清空 + `liveSessions`；`POST /profiles/:id/restart-sessions`。此时 `GET /profiles` 已能读回声明，手改 JSON 的用户第一次能在设置页看到自己写的东西。

### 6b — 只读表格
`ModelCapabilitiesSection` 先只渲染：每行 id、三个生效值（继承值带来源）、source badge、chip 预览。不加编辑。目的：先把「判成什么」钉死。

### 6c — 编辑与保存
行展开 + 三档控件 + dirty + 保存体 + 400 issues 落到行 + `Restore defaults`。

### 6d — 联动、JSON 与生效提示
`modelList` 删除/重命名的声明联动；孤儿区；`Edit JSON`；`liveSessions` 提示与 `Restart them`。

### 6e — 文档、测试收口
`CONFIG.md`、决策记录；补齐下方测试清单；`npm run typecheck` / `npm run lint`。

## 测试

服务端（`server/profiles.test.ts`、`server/routes/profiles.test.ts`）：

- `describeModelCapabilities`：未知字段、错类型、非法 level、空 model id → 各自的 `reason` / `field` / `detail` 且 `value` 不含该条；空对象 `{}` 合法；level 去重；非对象 → 整份拒绝。
- `coerceModelCapabilities`：与 describe 同值、仍 warn（读路径回归：坏条目消失但启动不失败）。
- `GET /profiles`：有声明 → 出现在 wire；无 → 键缺席（不是 `{}`）。
- `PUT`：整图替换落盘；`null` 清空；非法条目 → 400 + `issues`，且**磁盘未变**（关键：拒绝是原子的，`queueConfigWrite` 里 throw 不能留下半份写入）；`liveSessions` 列出匹配会话、不含其它 profile 与 dormant。
- `POST` 模板复制：从有声明的 profile 复制 → 只带走 `modelList` 内的键；`blank` → 无声明。
- `POST /profiles/:id/restart-sessions`：idle 会话被重启、busy 会话进 `skipped`、未知 id 报错或跳过（明确一种并测）。

客户端（`ProfilesSettingsTab.test.tsx` 为主）：

- 表格渲染：catalog / declared / default 三种 source；继承档显示继承值；chip 预览与 source 对应。
- 编辑 thinking → Save 体带 `modelCapabilities` 且只含显式字段（`effort` 不被顺带写死）。
- `Inherit` 与显式 `false` 在保存体里可区分（前者删键/删字段，后者保留）。
- 400 `issues` → 对应行/字段标红，卡片保持 dirty；成功回执 → state 同步。
- 删除/重命名模型 → 声明联动（含「新 id 已有声明」的冲突提示）。
- 孤儿声明区：删除、`Add to model list`。
- `Edit JSON` 往返；非法 JSON 客户端拦截，形状错误由服务端 issues 裁决。
- `Restore defaults` 二次确认；`liveSessions` 提示与 `Restart them` 的调用参数。

## 风险

- **整图替换 vs 外部并发编辑**：设置页开着时手改 `config.json`，保存会覆盖该 profile 的整张声明图（其它字段不受影响）。接受并写进文档；成功回执带回 `profile`，客户端以服务端为准。
- **客户端展示值依赖同一份 shared 源码**：`src` 与 `server` 都 import `shared/model-capability.ts`（已有多处先例）。将来若 catalog 依赖 node-only 数据，必须改为 wire 下发。
- **`liveSessions` 只是计数提示**：真正的生效点仍是 respawn；用户可能忽略提示。所以提示必须带「下一次重启后生效」的原话，而不是只说「有 3 个会话」。
- **UI 让人误以为「声明 = 一定可用」**：声明是「告诉 App 怎么发请求」，不是「保证端点接受」。文档与 advisory 都写清楚。
- **`Restart them` 会打断空闲会话的进程**（transcript 保留、`resume` 续上）。文案要说明它会重启，不能默认全选。

## Out of scope

- thinking 的 wire 兼容模式（`forceAdaptiveThinking` / `acceptsThinkingDisabled`）——独立一期。
- web-import 搬运声明（Phase 5 已决定不搬，本期不翻案）。
- `modelContextWindows` 的编辑器：同构、同样只有类型没有 UI；等本期表格形状定型后照抄，不塞进同一期。

## 修订：保存 ≠ 生效（6f–6i）

Phase 6 落地后 review 出 8 个问题，全部归因于 3 个架构缺陷，而不是 8 个孤立 bug：

| 缺陷 | 表现 |
| ---- | ---- |
| A. 回执混用「普查」与「增量」 | 只改名字也弹「N sessions still use the previous declaration」，因为 `liveSessions` 是「这个 profile 上有几个会话」，客户端每次保存都发整张图 |
| B. 应用状态只有两级，忙闲判定藏在 `SessionManager` 里、成功推断写在路由里 | 忙会话被算进 `restarted`，文案谎称「这轮结束后生效」（`restart()` 忙时直接 `return info(s)`，没有排队）；重启后无条件清空 stale 条，skipped 的会话失去重试入口 |
| C. 校验只发生在一次服务端往返里 | 400 的 issues 被客户端重新解析成行标记，标记活到下一次保存才消失；规则本身写了两份 |

对应 5 条不变量：保存与生效分开回答 / pending 必须比较「解析后能力」而不是会话计数 / 忙会话只能进 `busy` 并留在 pending / 客户端能算的校验必须客户端算且共用 reason 词表 / 结构上不得存在「声明存在但 UI 无入口」。

四步落地（每步单独 commit）：

- **6f（服务端契约）** `62d924a7`：`PUT` 回执改 `apply:{changed,pending}`；`changed` 由 `sameDeclarationMaps` 逐字段比较得出；`pending` 由 `SessionManager.pendingSessionsOnProfile(profileId, next)` 逐会话比较 `resolveModelCapabilities(spawnProfile, model)` 与解析后的新 profile，未用到该路由的会话、声明了 catalog 原值的会话都不算「落后」。`liveSessions` 删除。`restartSessions(ids)` 返回 `{restarted,busy,skipped}`，忙判定（`pendingTurns>0 || queueDepth>0 || clearing`）关在 `SessionManager` 里，忙会话不再被冒充为已重启。
- **6g（草稿校验）** `b0e4d124`：校验规则搬进 `shared/model-capability.ts` 的 `declarationIssues`（一条声明最多报一个问题，按阅读顺序），`server/profiles.ts` 只保留策略；`src/components/model-capabilities-validation.ts` 把同一函数包成 `declarationFailures(declarations)`；卡片改为收 `attempts` 计数并在每次渲染时从草稿重算标记 —— 标记随修正消失，不需要第二次往返。首个出错行自动展开（`expanded===undefined` 表示用户尚未表达选择），effect 只负责滚动与聚焦。
- **6h（应用状态机 + UI 边界）** `e51bccf4`：`model-capabilities-apply.ts` 的显式状态机 `clean → dirty → saved{changed,pending}`（`refused` 回 dirty，`restarted` 只收窄 pending），状态行一句话说清是哪一种；忙会话重启后仍在 pending，按钮可重试。同时修 4 个 UI 边界：空模型列表不再整节 `return null`（表格消失、工具条/JSON/孤儿区保留）、孤儿行独立网格 `settings-cap-row--orphan` + 行下打印拒绝原因 + 空 id 显示 `(empty id)`、effort 继承态下第一点击直接建显式列表、文案单复数。
- **6i（文档）**：`CONFIG.md` 的 `liveSessions` 表述改为 `apply:{changed,pending}`，补 `busy`/`pending` 与「管理保存不等于已经生效」；新增决策记录 `.agents/notes/implemented/feature/2026-12-01-capability-save-vs-apply.md`。

契约（最终）：

```
PUT /profiles/:id
  → 200 {ok, profile?, apply: {changed: boolean, pending: string[]}}
  → 400 {error: 'modelCapabilities were rejected', issues: [{model, field?, reason, detail?}]}

POST /profiles/:id/restart-sessions  {sessionIds: string[]}
  → 200 {ok, restarted: string[], busy: string[], skipped: string[], pending: string[]}
  → 404 未知 profile
```

已知未做（记为 follow-up，不在本期）：`activate` 路由仍把忙会话计入 `restarted`，与 `restartSessions` 的语义不一致；`src/transport/types.ts` 的 `ApiError.body` 在客户端已无消费者，是否回收待定。
