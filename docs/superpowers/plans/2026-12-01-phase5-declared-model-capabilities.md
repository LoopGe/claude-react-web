# Phase 5 — 声明式模型能力（Declared Model Capabilities）

## Status

- Phase: 5 (declared capability model — replaces keyword classification)
- Date: 2026-12-01
- Revised: 2026-12-01 (评审后修订：修正判定点、补 seed 守卫、补落盘清单、改默认策略)
- Depends on: Phase 4 native-only teardown (`.agents/notes/implemented/architecture/2026-11-30-native-only-provider-removal.md`)
- Target: `shared/model-capability.ts`, `server/session-manager.ts`, `server/providers/native/{anthropic-stream,native-session,subagent-progress,structured-run}.ts`, `server/{profiles,config}.ts`, `server/routes/{config,reset}.ts`, `src/types/config.ts`

## Problem

三条纯函数从 model id 的**子串**推断能力，是"猜"而不是"声明"：

| 函数 | 规则 | 失败方式 |
|---|---|---|
| `effortLevelsForModel` | `opus` → 5 levels, `sonnet` → 4, 其他 → `[]` | 非 Claude 路由永远拿不到 effort |
| `supportsFastModeForModel` | id 含 `opus-4-8` 或 `opus-5` | 代理前缀（`ppio/pa/...`）必须靠子串碰巧命中 |
| `supportsThinkingForModel` | id 含 `opus` 或 `sonnet` | 真正会推理的非 Claude 路由被判为「不支持」 |

判定点在**四处**（评审修正：原计划只列了两处）：

1. `server/session-manager.ts:3811-3818`（spawn 时写 `effortLevels/thinkingSupported/fastModeSupported`）
2. `server/session-manager.ts` 的 `applyModelDerivedState`（`6349-6353`，切模型时重算）
3. `server/providers/native/native-session.ts` 的 `supportedModels()`（模型选择器的 ModelInfo）
4. `server/providers/native/anthropic-stream.ts:93/181/189`（请求侧 gate）

（原计划把第 3 点写成「UI chips 读 `native-session.ts:4552,4556`」是错的：`ChatPanel` 的 chip 读的是 `SessionInfo` 字段，写入点是 1、2；4552/4556 是模型列表。只改 3、4 会留下「wire 已声明、chip 仍旧关键词」的漂移。）

缺陷形态（`docs/superpowers/specs/2026-11-09-...`）：

- **不可达**：非 Claude 推理路由被 `session.thinkingSupported = false` 隐藏 chip，`req.thinking` 永远发不出去 → 用户看不到开关。
- **伪一致**：两处（实际四处）能对上，只因为调用同一个关键词函数；判定一旦分叉就两边都错，且没有测试能同时钉住。

## 决策（评审后修订）

### 1. 解析三档：override → shipped catalog → 路由默认

```
profile.modelCapabilities[<精确 id>]   ← 声明，逐字段优先
SHIPPED_MODEL_CAPABILITIES[<精确 id>]  ← 本 App 出厂/文档化的 Claude 路由（精确 id）
route default                          ← thinking:false / effort:[] / fastMode:false
```

- **逐字段合并**（DSH「absent = inherit catalog」）：只能 `{thinking:true}` 改一个 fact，其余继承 catalog。
- **默认 thinking = OFF**（原计划的「默认 ON」作废）。理由：默认 ON 会把「静默误判」换成「整条 turn 400」——本 App 的用户几乎全在网关/代理后面，未声明路由收到 `thinking` 字段的失败率远高于忽略率；而 chip 隐藏只需一行配置就能修好。
- **catalog 必须存在**（原「不要 catalog」作废）：`DEFAULTS.modelList` 出厂就是三条 Claude id，两级解析会让默认安装的 Sonnet 丢掉 4 级 effort、Opus 丢掉 5 级 effort、Haiku 反而开始发 thinking（必现 400）。catalog 是**精确 id** 的静态表，不是关键词：它声明的是「本 App 测试/文档覆盖过的路由」，与「从 id 猜」是两件事。
   - catalog 覆盖 19 个精确 id（opus/sonnet/haiku 三族 + `anthropic/` 前缀变体），`config.test.ts` 钉住 catalog ⊇ `DEFAULTS.modelList`。
   - 网关前缀 id（`ppio/pa/claude-opus-4-8`）**不在** catalog，属于另一条路由：只有运维知道那个端点实际提供什么，必须由 profile 声明。CONFIG.md 与 release note 明确此行为变化。
- 解析是**同步**的：声明是静态事实，无发现、无 TTL、无 cache。
- `ModelCapabilities` 永远完整（不是三态）；三态只留在 `SessionInfo`（未选模型时 undefined）。

### 2. config-file only（不在本期做 Settings UI）

- 更正：`modelContextWindows` **没有**编辑器（`src` 里只有 `src/types/config.ts:166` 的类型），不存在「沿用先例」。
- 本期只做：类型（host + client）、`/config` GET 投影、load coercion、reset 删除、CONFIG.md 文档。`/profiles` 的 GET/POST/PUT 不动（PUT 是 read-modify-write，未知字段会保留，声明不会因保存设置页而丢）。
- 若将来上 UI：需要同时扩 `/profiles` 投影与 editor 字段白名单，另开一期。
- **web-import 不搬运能力声明**（明确排除，不是遗漏）：声明描述的是「某条路由的 wire 行为」，跨机器导入一个 profile 时，目标端点未必是同一套事实。context windows 可以搬（窗口是模型事实），能力不搬。此决定写进 CONFIG.md。

### 3. wire-format 兼容事实推迟

`forceAdaptiveThinking` / `acceptsThinkingDisabled` 一类「适配模式」不在本期。已知限制保留并显式记录：always-on-thinking 路由收到 `thinking:{type:'disabled'}` 会 400，由 fork 的 silent-failure 契约吸收。

### 4. 校验策略：加载期 warn+drop，写入期可严

- 与 `coerceModelContextWindows` 的既有纪律一致：**配置加载永不阻断**。
- 每条声明独立判定：非对象 / 未知字段（`thinkingg` 这类拼错）/ 类型错误 / 非法 level → 丢这一条并 warn，其余保留。
- 「未知字段」= 声明对象内的多余键；**不是** `modelList` 之外的 model id（后者合法：允许先声明后加模型）。
- 严格报错只在 PUT / import 这类写入入口做（本期无写入入口，故不做）。

## 落盘清单（评审修正：7 处，不是 4 处）

| 位置 | 作用 |
|---|---|
| `shared/profile.ts` | `modelCapabilities?: Readonly<Record<string, ModelCapabilityDeclaration>>` |
| `server/profiles.ts` `coerceModelCapabilities` + profile 构造 | 加载 coercion / 冻结（**原计划漏了这里，等于没有校验**） |
| `server/routes/config-routes.ts` GET 投影 | 客户端可见 |
| `server/routes/reset.ts` | profile reset 时删除声明 |
| `src/types/config.ts` | 客户端类型（否则保存设置页时 TS 不认，声明在编辑器里不可见） |
| `CONFIG.md` | 语义、优先级、catalog 边界、web-import 排除 |
| `server/config.ts` | 仅注释/迁移说明；新字段无 legacy 对应，`LEGACY_PROFILE_KEYS` 不动 |

## 阶段

### 5a — 声明类型、catalog、resolver、落盘（行为零变化）

- `shared/model-capability.ts`：`ModelCapabilityDeclaration` / `ModelCapabilities` / `SHIPPED_MODEL_CAPABILITIES` / `EFFORT_LEVEL_VALUES` / `resolveModelCapabilities(source, model, catalog?)` / `DEFAULT_MODEL_CAPABILITIES`。
- `shared/profile.ts` 加字段（`import type`，保持 host-free）。
- `server/profiles.ts`：`coerceModelCapabilities`（warn+drop、冻结、未知字段拒绝、level 校验、去重），接入 profile 构造。
- `server/routes/config-routes.ts` GET 投影；`server/routes/reset.ts` 删除。
- `src/types/config.ts` 客户端类型。
- 验收：`shared/model-capability.test.ts`（catalog/default/override/逐字段/每 profile 隔离/精确 id/数组不可污染）；`server/profiles.test.ts` 声明 coercion 用例；`server/config.test.ts` 钉 catalog ⊇ `DEFAULTS.modelList`。此时 wire/session 仍走关键词，行为零变化。

### 5b — wire 侧读声明（一次解析，一处聚合）

- `StreamRequest` 新增**必填** `capabilities: ModelCapabilities`（可选字段会静默回落到 id 猜测，正是要消灭的漂移）。
- 解析点在 `native-session.streamFor`（**所有**原生请求的唯一漏斗：主轮、subagent、fork、hook 都经过它），`defaultStream` 只转交。
  - `runSuggestionFork` 与 `structured-run` 的直连 `streamAnthropicMessages` 各自带上解析结果（前者用会话 route，后者用 fail-soft 集合）。
- `buildRequestBody` 三处 gate 改读 `req.capabilities`；`fastModeEnabled` 同步。
- fork 生产者不再分支：`thinking:{type:'disabled'}` 无条件声明，由 wire gate 在未声明 thinking 的路由上丢弃（与旧行为等价，且少一个判定点）。涉及 `native-session.ts:2299`、`subagent-progress.ts`、`hooks/{prompt,agent}-executor.ts`。
- 验收：`anthropic-stream.test.ts` 的 effort/thinking/fastMode 用例显式传 capabilities（不再用 model 推断）；新增「声明为 thinking 的非 Claude id 能发出 thinking」。

### 5c — 会话与模型报告读同一声明

- `session-manager.ts`：`applyCapabilityProjection`（唯一写入者，spawn 与 `applyModelDerivedState` 共用），route = `effectiveProfileFor(s.profileId)` + `s.model`。
- `native-session.supportedModels()` 用同一个 `capabilitiesFor(model)`。
- 验收：`session-manager.test.ts` 改按声明断言（catalog 三条 + 未声明 → `[]` + 声明路由可达 + 前缀 id 是另一条路由 + 切模型重投影）；`native-session.test.ts` 的 effort/fast 用例继续用 catalog id，无需改断言。

### 5d — 文档与决策记录

- `CONFIG.md`：`modelCapabilities` 形状、三档优先级、逐字段合并、catalog 边界、web-import 排除、fail-soft 默认。
- `CLAUDE.md:94` 与 `session-types.ts` 注释去掉「keyword-classified」。
- `.agents/notes/implemented/feature/2026-12-01-declared-model-capabilities.md`：决策与被否掉的替代方案（默认 ON、无 catalog、id 猜测）。
- 行为变化 release note：网关前缀的 Claude id 需自行声明。

### 5e — 删除关键词分类

- 删除 `server/effort-capability.ts` + `server/effort-capability.test.ts`。
- 删除 `shared/model-capability.ts` 里的三个关键词函数（本期一开始就不保留它们，5e 只剩文件删除与残留引用清理）。
- 清理 `host-free.test.ts` 的 forbidden 列表项、`docs/.../2026-11-19-native-host-service-ports.md` 的历史引用保持在「已实现」记录里不动。
- 验收：`npm run typecheck` + `npx vitest run` 全绿；`grep -r "effortLevelsForModel\|supportsThinkingForModel\|supportsFastModeForModel" server shared src` 零命中（docs 历史记录除外）。

## 风险

1. **共享树 + MIXED 文件**：`native-session.ts` 已混入未提交改动时，提交前 `git diff -- <file>` 分批检查，避免把无关改动打包。
2. **中间态**：5b 与 5c 拆开时，「wire 能发、chip 还藏着」不可见。两阶段同 PR 落地；若必须拆，5b 的 verify 必须写下这一中间态。
3. **catalog 的边界**：catalog 只承认精确 id。前缀 id 的行为变化必须写进 release note，否则用户会觉得「升级后 effort 没了」。
4. **always-on 路由的 400**：声明 `thinking:true` 后 fork 的 `disabled` 仍可能 400；本期不修，靠 silent-failure 契约，决策记录里写明是已知限制。
5. **声明漂移**：删/改 modelList 会留下孤立键。与 `modelContextWindows` 同现状；不强校验（否则无法「先声明后加模型」），文档提示。
