# Team 逐成员派生组合（`team_spawn` composition）Implementation Plan

**Goal:** 让 lead 在 `team_spawn` 时可以为每个队友指定独立的运行配置（模型、推理档位、个人智能体预设、权限模式），未指定项继续继承 lead；服务端严格校验并给出可读错误，在 `team_list_agents` 与 Team 页展示成员实际配置。

**Architecture:** `team_spawn` 的可选组合字段经 `TeamMemberComposition` → `TeamHost.createMember` → `SessionManager.spawnTeamMemberSession` 透传。纯函数解析器 `server/team-member-config.ts` 在 provision worktree / 创建 session 之前完成全部校验并解析有效 base 配置；`SessionManager` 只做接线。个人 agent preset 继续承载 prompt / tools / skills / MCP / hooks / maxTurns / model / effort / permissionMode。`team_list_agents` 与 Team 页读取成员当前生效配置，不新增服务端路由或 WS 帧。

## Scope decisions

1. 新增 4 个可选字段（其余继承 lead）：
   ```ts
   team_spawn({
     name: string,
     prompt?: string,
     isolation?: 'shared' | 'worktree',
     model?: string,
     effort?: string | null,
     agent?: string | null,
     permissionMode?: 'default' | 'auto' | 'bypassPermissions',
   })
   ```
2. 优先级：预设 pin > 显式组合 > lead 继承。显式覆盖与所选预设 pin 同字段 → 报错，不静默部分覆盖（copy, don't inherit）。
3. 换模型（显式或预设）自动丢弃 lead 继承的显式 effort；`effort: null` 总是清除；未换模型且未传 effort 则继承。
4. 校验失败统一 `TEAM_MEMBER_CONFIG_INVALID`（400；工具返回 `{ error: { code, message } }` + `isError`）：
   - `model` 必须在 profile `modelList` 内（空列表跳过）；预设自带 model 不校验；
   - `effort` 合法且被**生效模型**提供；
   - `agent` 通过 `agentUnusableReason`；
   - `permissionMode` 仅三个 canonical preset；
   - `permissionMode` 不得比 lead 当前生效模式更宽（ask < auto < bypass）；预设自带 bypass 豁免（`team_spawn` 自动放行，防止模型未经确认创建 bypass 成员）。
5. `team_spawn` 返回形状不变（`{ sessionId, name }`）；`team_list_agents` 增加 `model` / `effort` / `permissionMode` / `agent`。
6. Team 页成员行只显示与 lead 不同的配置字段（`.team-member-config`）。

## Validation matrix

| 输入 | 合法值 | 失败错误（`TEAM_MEMBER_CONFIG_INVALID`） |
| --- | --- | --- |
| `model` | profile `modelList` 中的 id（空列表跳过） | `model override "x" is not one of this session's available models (…). Omit model to inherit the lead's model.` |
| `effort` | 合法 id 且被生效模型提供 | `effort must be a valid reasoning level id` / `model m does not offer reasoning level x` |
| `agent` | enabled 的个人 agent preset 名或 `null` | `agentUnusableReason` 文案 |
| `permissionMode` | `default` / `auto` / `bypassPermissions`，且不宽于 lead | `permissionMode must be one of default, auto, bypassPermissions` / `teammate permission mode cannot be broader than the lead's (ask < auto < bypass)` |
| 显式覆盖 vs 预设 pin | 不同时出现 | `agent "reviewer" pins model "m"; omit model or use an agent preset without a model pin`（effort / permissionMode 同构） |

## Files (as implemented)

- `shared/team.ts` — `TeamMemberComposition`、`TeamMemberPermissionMode` / `TEAM_MEMBER_PERMISSION_MODES`、扩展 `TeamMemberSpawnInput`、`TeamAgent` 配置字段、`TEAM_MEMBER_CONFIG_INVALID`。
- `server/team-member-config.ts` + `.test.ts` — 纯解析器与 16 个单测。
- `server/team-service.ts` — `TeamHost.createMember` 透传组合、`TeamHostSessionState` 配置字段、`memberAgent` 投影。
- `server/session-manager.ts` — `spawnTeamMemberSession` resolve-before-provision、`teamSessionState` 配置字段。
- `server/providers/native/tools/team.ts` — `team_spawn` schema/描述/guidance、`team_list_agents` 描述、lead policy。
- `src/side-panel/TeamPage.tsx`、`src/styles/side-panel.css` — 成员差异配置读数。
- Tests：`server/team-service.test.ts`、`server/session-manager-team.test.ts`、`server/providers/native/tools/team.test.ts`、`src/side-panel/TeamPage.test.tsx`。
- Docs：`.agents/notes/implemented/feature/2026-12-17-native-agent-team.md`（Phase B-1）、`.agents/docs/server.md`、`.agents/docs/ws-rest-protocol.md`。

## Non-goals（后续阶段）

- fork 上下文派生（复制/摘要 lead 历史）；
- raw tools / skills / MCP / budget 覆盖（由个人 agent preset 承载）；
- Team 页新建成员表单 / lead 在 spawn 后修改成员配置；
- default teammate model 设置、嵌套团队、跨 host 控制。

## Review Focus

1. 校验必须在创建 worktree/session 之前，失败零副作用。
2. 预设 pin 与显式覆盖冲突必须报错；effort 校验使用生效模型。
3. 换模型自动清继承 effort 与 `effort: null` 语义。
4. 权限不升级规则（ask < auto < bypass）与预设豁免。
5. 不传新参数时 `team_spawn` 行为与既有测试完全一致。
