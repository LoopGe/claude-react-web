# Native `/compact` 生命周期三处遗留缺陷调研（只读，未改任何生产代码）

> 2026-11-30。背景：`native` provider 的 `/compact` 是**控制动作**（control action），不是模型回合。
> [slash-surface 决策记录](../../.agents/notes/implemented/feature/2026-11-26-native-slash-surface.md) 的
> "Deferred" 段留下三项缺陷，本文逐项追代码路径、定根因、列修复选项与权衡，并对照 Claude CLI 的真实行为。
> 末尾给出跨项依赖分析（项 2/3 共享同一机制）与推荐排序。
>
> **版本记录**（只读调查）：
> - SDK pin **0.3.311**，内嵌 CLI **2.1.311**（`node_modules/@anthropic-ai/claude-agent-sdk/manifest.json` `"version":"2.1.311"`）。
> - **CLI 二进制**：`C:\Users\Ge Zelin\AppData\Roaming\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe`
>   （Bun 编译原生二进制，内嵌 minified JS，`rg -a` 直接搜；minified 函数名跨 chunk 撞名，引用以函数体为准，下文给复现 grep）。
> - **CLI 一手 transcript**：`C:\Users\Ge Zelin\.claude\projects\C--Users-Ge-Zelin-AppData-Local-Temp-echo-probe-work\e50d93f2-3ee7-4a98-80d2-3b688a63b4c4.jsonl`
>   （含一次真实 manual `/compact`，行 29/30/32/33，下文 §2.4 引用）。
> - 行号均指本仓当前工作树（`main`，HEAD `2d6b9895`）。
>
> **验证级别标记**（每条结论都带）：
> - `[code-verified]`：在本仓源码读到（file:line）。
> - `[source-verified]`：在 CLI 二进制/transcript 一手材料读到（给复现命令/行号）。
> - `[test-pinned]`：本仓既有测试钉住（file:line）。
> - `[analysis]`：本文推断/设计对照，非既成事实。
> - `[hypothesis]`：未完全定论，说明需要什么实测。

---

## 0. 一句话结论（TL;DR）

**三项缺陷共享同一个结构性根源：native 的控制回合用「非空文本 result」来强制回合结算，而中立 result 帧词汇表缺少
CLI 早已有的 `local_command` 标记——pump/客户端对 `local_command` 的处理机制其实已经存在（为 claude provider 的
`/compact` 而建），native 没接上。**

1. **项 1（一次性请求静默丢弃）**：post-settle 触发器在 `runManualCompact` 的 idle 门禁**之前**就消费+清空请求
   （`session-manager.ts:12452-12454`）；控制回合背后有排队输入时 `moreQueued` 桥保持 `pendingTurns=1`
   （`session-pump.ts:1972-1981`）→ `phaseOf` 读 `working` → idle 门禁跳过（`session-manager.ts:6362`）→ 请求已清空，
   永不重试。控制回合却已发出 `'Compaction requested.'`（过度承诺）。`[code-verified]` + `[test-pinned]`
2. **项 2（live≠replay 模型历史分叉）**：控制分支成功路径**从不**把 `/compact` 推进内存模型历史
   （`native-session.ts:3113-3140` 无 `history.push`；只有 `runTurn` 拥有 `initialMessages`），但 durable
   `user/message` 事件在 resume 时被 `historyFromEvents` 无条件重放为模型 prompt（`replay.ts:142-153`）。
   跳过/失败时 resume  reintroduce 一条 live 模型从未见过的悬空 `/compact` 回合。**更深一层**：live 的压缩输入
   `getCompactionHistory()` 也读 log（`native-session.ts:3582-3584`），所以连摘要器看到的都和真实模型历史不一致。`[code-verified]`
3. **项 3（`ok · 0 turns` footer）**：中立 result 帧（`live-frame.ts:121-139`）与适配器投影
   （`native-host-frame-adapter.ts:373-386`）都**没有** `local_command` 字段，控制分支无法发标记，只能靠非空文本
   强制结算 → 客户端渲染 footer + TurnChangesCard。但 pump 的 `settlesTurn` 表达式**早已**对
   `empty + local_command` 放行结算（`session-pump.ts:1961`，2026-11-19 `5351653b` 引入，早于 slash surface），
   客户端 `toTranscriptItem` 也早已抑制空 result footer（`normalize.ts:124`）。**修复主要是「让 native 发出既有标记」，
   pump/客户端无需改。** `[code-verified]` + `[source-verified]`

**推荐排序**：先做项 3 的「中立 `local_command` result 标记」（词汇表 + 适配器 + 控制分支 stamp，最小且解锁项 1 的
清晰跳过信号），再做项 1 的「延迟消费/重试」，最后做项 2 的「中立重放排除标记」（独立机制，但需先裁决 CLI parity 方向，见 §2.4）。

---

## 1. 项 1 — idle 门禁跳过时一次性 manual 请求被静默丢弃

### 1.1 完整链路 `[code-verified]`

控制动作的请求-消费链（与 established context 一致，行号已复核）：

1. **核心拦截**：`compactControlInvocation`（`native-session.ts:362-369`）捕获命令名 + 尾部 focus instructions
   （trimmed，whitespace-only = none）。控制分支（`native-session.ts:3113-3140`）：
   - 先 `await this.opts.requestCompact?.(compactInstructions)`（`:3122`）——在 terminal result **之前**记录请求；
   - abort 检查（`:3126`）：Stop 落在回调期间则 throw 进共享 catch，作为被中断回合结算；
   - push 零回合 result：`result: 'Compaction requested.'`（`:3132`）、`numTurns: turnStats.rounds`（`:3134`，控制回合无模型轮 → 0）、
     零 usage（`:3133`）、`isError: false`（`:3136`）、`reason: 'completed'`（`:3137`）。
   - **文本是 load-bearing**：注释（`:3119-3121`）明言非空文本让 pump 判定真实回合结算，空 bookend 会跳过排队输入物化、
     搁浅排在 `/compact` 后的 prompt。**但此说对「带 `local_command` 的空 result」不成立——见 §3.2。**
2. **manager 绑定**：两处 spawn 绑定都记录 `s.manualCompactRequest = { instructions }`
   （spawn funnel `session-manager.ts:4035-4038`；`respawnInPlace` `:13080-13083`）。字段定义
   `session-types.ts:390-397`：runtime-only，从不持久化，respawn 从 undefined 重新开始。
3. **post-settle 触发器**：`buildPumpDeps.onTurnSettling` 的 `setImmediate`（`session-manager.ts:12451-12463`）：
   ```ts
   const request = s.manualCompactRequest
   if (request) {
     s.manualCompactRequest = undefined        // :12454 —— 先清空
     void this.runManualCompact(s, request.instructions).catch(...)  // :12455 —— 后跑门禁
     return
   }
   void this.maybeAutoCompact(s).catch(...)
   ```
   manual 优先于 auto；**消费+清空发生在 `runManualCompact` 的门禁之前**。
4. **`runManualCompact` 门禁**（`session-manager.ts:6357-6373`）：identity（`:6358`）、degraded seq 围栏（`:6359`）、
   `compactInPlace` capability（`:6360-6361`）、`phaseOf(s) !== 'idle'`（`:6362`）、`s.autoCompacting`（`:6363`）。
   与 `maybeAutoCompact`（`:6279-6296`） identical，minus 压力门禁与 `nativeAutoCompact` 开关。
5. **共享尾**：`runInPlaceCompact`（`:6380-6433`）：PreCompact hook（`:6396`）→ 摘要（`:6406`）→
   post-await identity/phase 复检（`:6412`）→ `compactInPlace`（`:6420`）→ 清缓存 usage（`:6427`）→ `pushCompactFrames`（`:6428`）。

### 1.2 根因：哪些门禁会跳过、何时跳过 `[code-verified]`

请求被清空后，任一门禁早退即静默丢失。逐门禁分析：

| 门禁 | file:line | 触发场景 | 频率 |
|---|---|---|---|
| `phaseOf !== 'idle'` | `:6362` | **控制回合背后有排队输入**（主因，见下）；pending permission；后台 subagent；运行中 terminal；`clearing`/`handoffAbort` | 高（主因） |
| `s.autoCompacting` | `:6363` | 前一个 auto/manual compact 仍在飞（两个 result 背靠背结算；或 auto 与 manual 竞态） | 中 |
| identity `sessions.get !== s` | `:6358` | 会话在 setImmediate 前被替换/删除 | 低 |
| degraded seq 围栏 | `:6359` | transcript store 降级 | 低 |
| `compactInPlace` 缺失 | `:6360` | native 恒有该 capability（适配器提供），实际不触发 | 极低 |

**主因机制（排队输入背后）** `[code-verified]` + `[test-pinned]`：
`phaseOf`（`session-manager.ts:12317-12334`）把 `pendingTurns > 0`（`:12326`）与 `handle.queueDepth > 0`（`:12327`）
都映射为 `working`。pump 在 result 处的 `moreQueued` 桥（`session-pump.ts:1962`）：
`queueDepth > 0 || materialized > 0` 时保持 `pendingTurns = 1`（`:1980`）以避免回合间 idle 闪烁。
触发器的 `setImmediate` 在 pump 同步清状态之后跑，但 `moreQueued` 已把 `pendingTurns` 重新置 1 →
`phaseOf` 读 `working` → `runManualCompact:6362` 跳过。此时请求已在 `:12454` 清空；排队 prompt 随后作为普通回合跑，
其结算再次触发 `onTurnSettling`，但 `manualCompactRequest` 已 undefined → 走 `maybeAutoCompact`（压力门禁，通常也跳过）。
**manual 请求永久丢失，无任何用户可见信号。**

钉住此跳过的 e2e：`e2e-slash.test.ts:876-901`（"input queued BEHIND /compact keeps the session working: compaction skips"）：
`hello`（in flight）+ `/compact`（queued）+ `next`（queued behind）→ release 后 3 个 result，
`summarizeForCompact` **未被调用**（`:896`），无 `compact_boundary`（`:897`），`next` 回合对未压缩历史跑（`:899` 含 'first reply'）。
测试把此跳过钉为**预期行为**（"exactly the auto-compact behavior"）。

**对照：请求能存活一次结算的场景** `[test-pinned]`：`/compact` 排在 live 回合背后且**其后无输入**
（`e2e-slash.test.ts:816-839`）会压缩。原因：`/compact` 尚被排队时 `compactControlInvocation` 还没跑，
`manualCompactRequest` 还没设；live 回合结算时触发器读 undefined → auto；pump 随后把 `/compact` 作为下一回合派发，
控制回合**自己**设请求、发 result，在**自己的**结算点消费请求 → 此时 idle（无排队）→ 压缩。
**丢弃只发生在「控制回合背后还有输入」时**——请求在控制回合自己的结算点被消费，而该点 idle 门禁失败。

### 1.3 过度承诺 `[code-verified]`

控制分支无条件发 `result: 'Compaction requested.'`（`native-session.ts:3132`），客户端渲染为 `ok` footer
（`MessageView.tsx:735-796`，见 §3）。即使随后门禁跳过、压缩从未发生，用户已看到 "Compaction requested."。
focus instructions 落地后（commit `95518939`，[focus-instructions 记录](../../.agents/notes/implemented/feature/2026-11-30-native-compact-focus-instructions.md)），
丢弃的不再是裸 flag 而是用户键入的焦点文本，代价更高（该记录 "Deferred" 段亦点名此项）。

### 1.4 CLI 对照 `[source-verified]` + `[hypothesis]`

CLI 的 `/compact` 是 local command，由立即执行器同步处理，`shouldQuery:false`（二进制：
`rg -a -o -U '(?s).{40}local-command-stdout.{120}' claude.exe` 命中
`...C=De({content:f,uuid:a,origin:t});return C.queueSkipSlashCommands=!0,{messages:[C,R_('<local-command-stdout>...')],shouldQuery:!1,resultText:g}`）。
manual compact 处理器同步跑摘要（`rg -a -o -U '(?s).{80}trigger:"manual".{120}' claude.exe` 命中
`...status:"compacting"});let st=await Tze(r.session,{trigger:"manual",customInstructions:null},r,r.abortController.signal)`），
发 `compact_progress`/`sdk_status:"compacting"` 事件，**无 native 式的「post-settle idle 门禁可静默跳过」架构**。
CLI REPL 在等待用户输入（自然 idle）时处理 local command；模型回合期间输入被排队，在下一回合边界处理。
`[hypothesis]`：CLI 在「`/compact` 背后还有排队输入」时的确切行为（是否同样跳过、是否重试）未完全 trace；
但架构上 CLI 没有「请求记录器 + 一次性消费 + idle 门禁」这三件套，故没有 native 这个特定的静默丢弃窗口。
**native 的跳过窗口是其请求-记录架构引入的，不是 CLI 行为的镜像。** `[analysis]`

### 1.5 修复选项与权衡 `[analysis]`

**选项 A — 延迟消费到门禁通过（下次结算重试）。**
触发器不先清空，而是把请求保留到 `runManualCompact` 真正进入压缩（`autoCompacting = true`，`:6364`）才清；
门禁跳过则保留请求，下次 `onTurnSettling` 重试。
- 优点：用户意图最终兑现；与「`/compact` 排在 live 回合背后会压缩」的既有语义一致。
- 代价/风险：请求跨多次结算存活，需明确生命周期——
  - **interrupt**：当前 `interrupt()` 不清 `manualCompactRequest`（全仓仅 6 处引用：2 set / 1 type / 触发器读+清 / 1 注释，
    无 interrupt 清除点 `[code-verified]`）。控制回合在回调后被 abort（`native-session.ts:3126`）会发 error result，
    其结算仍触发触发器 → 即便用户中断也可能跑压缩。延迟消费会放大此窗口，需裁决「中断是否取消 pending 请求」。
  - **respawn/delete**：请求是 Session 字段，respawn 新建 Session 即丢（`session-types.ts:396`），identity 门禁（`:6358`）
    兜底陈旧 Session；延迟消费不改变这点，但需确认 sleep/unload 不残留。
  - **无限重试**：若会话长期 working（持续排队/后台任务），请求可能长期挂起；需上限或「下次 idle 必兑现」语义。
  - **与 auto 的优先级**：保留请求期间每次结算都 manual-wins，可能饿死 auto 压力门禁（通常无害，manual 本就该优先）。

**选项 B — 清晰的跳过信号（不重试）。**
保持一次性消费，但门禁跳过时向用户发可见通知（如 `system/informational` banner 或一个带
`local_command` 的 skipped result），并把控制回合的 `'Compaction requested.'` 改为不承诺成功的措辞。
- 优点：实现小，无跨结算生命周期；诚实。
- 代价：用户意图未兑现，需手动重发；focus instructions 仍丢（需用户重键入）。
- 与项 3 协同：跳过信号可复用 `local_command` result 标记（§3），footer 抑制 + 结算保留。

**选项 C — A+B 混合。**
延迟消费重试（A），并在最终放弃（上限/中断/删除）时发清晰信号（B）。最完整但最复杂。

**推荐**：A 为主（兑现意图），叠加 B 的「中断/放弃时清晰信号」。先决条件是裁决中断语义（§1.5.A）。
若产品裁决「跳过即放弃」，则 B 是最小诚实修复。`[analysis]`

---

## 2. 项 2 — 跳过/失败 compact 的 live≠replay 模型历史分叉

### 2.1 live 控制分支从不推模型历史 `[code-verified]`

控制分支成功路径（`native-session.ts:3113-3140`）只 `requestCompact` + push result，**无任何 `this.history.push`**。
`initialMessages`（含 raw `/compact` user message，`:3037`）只在两处进历史：
- `runTurn` 通过 `onInitialMessagesOwned`（`:3234`）取得所有权后推进历史（模型回合路径，控制分支不走）；
- **catch 路径**的失败恢复 `if (!initialMessagesOwned) this.history.push(...appendedInitialMessages)`（`:3267`）。

控制分支成功时既不跑 `runTurn` 也不进 catch → `/compact` **从不进 live 内存模型历史** `this.history`。

### 2.2 durable 事件无条件重放为模型 prompt `[code-verified]`

raw `/compact` 文本作为 `user/message` 事件持久化（`native-session.ts:3038-3048`，`persisted.content` 即键入原文）。
`historyFromEvents`（`replay.ts:103-171`）对主线程 `user/message` 事件**无条件** push 为 user 消息（`:142-153`）：
唯一排除是 sidechain（`isSidechainEvent`，`:143`）与 compact floor（`:106-113`）。
注释（`:144-146`）明言 `isCompactSummary` 是 durable 元数据、不进模型消息字段，但**重放并不跳过它**——
compact summary 的重放走 `session/compact` floor（`:108-113`），不是靠 `user/message` 排除。
**中立词汇表当前没有任何「local_command 重放排除」标记。** `[code-verified]`（`session-event.ts:70-145` 全表无此标记）

### 2.3 分叉后果（含更深一层） `[code-verified]`

- **成功 compact**：`compactInPlace`（`native-session.ts:3623-3653`）append `session/compact` 并 splice 历史为
  `[context, summary]`（`:3648-3653`）；floor 越过 `/compact`，benign。
- **跳过/失败**：无 `session/compact`，`/compact` 事件留在 log；live `this.history` 从未含它；
  resume 时 `historyFromEvents` 重放它 → 悬空 `/compact` 回合，live 模型从未见过。
- **更深一层（本文新发现）**：live 的压缩输入 `getCompactionHistory()`（`native-session.ts:3582-3584`）
  = `historyFromEvents(neutralEventsOf(this.log))`，**也含 `/compact` 事件**；host 适配器
  `projectCompactionInput`（`native-host-frame-adapter.ts:588-604`）投影它喂摘要器
  （`runInPlaceCompact` 经 `getCompactionInput`，`session-manager.ts:6405`）。
  所以**即便在 live 会话内**，摘要器看到的（log 重放，含 `/compact`）与真实模型历史（`this.history`，不含）也不一致。
  成功 manual compact 把 `/compact` 文本摘要进 summary 再 floor 掉；跳过/失败则把分叉留到 resume。

### 2.4 CLI 对照：parity 方向需裁决 `[source-verified]` + `[analysis]`

**关键一手证据**：真实 CLI manual `/compact` 的 transcript 行（上述 echo-probe-work JSONL）：
- 行 32：`{"type":"user","message":{"role":"user","content":"<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>"},"isMeta":null,...}`
- 行 33：`{"type":"user","message":{"role":"user","content":"<local-command-stdout>Compacted </local-command-stdout>"},"isMeta":null,...}`
- 行 29：`compact_boundary`（`compactMetadata.trigger:"manual"`）；行 30：summary。

复现：`sed -n '32p;33p' <jsonl>` 后读 `isMeta`/`isCompactSummary`/`isSynthetic` —— **三者皆 null**。
即 CLI 的 local-command transcript 行**不带 isMeta**，是普通 user 行。这与本仓
`user-frames.ts:423-425` 注释一致："The CLI marks command-name/stdout non-isMeta (the model may reference them),
so they survive disk replay"。`isLocalCommandLogUserMessage`（`user-frames.ts:445-451`）靠
`<command-name>`/`<local-command-stdout>`/`<local-command-caveat>` 前缀正则（`:426`）识别它们，
`isHumanUserMessage`（`:484-495`）把它们排除出「人类输入」渲染，但**不**排除出模型历史。

**因此 CLI 的 parity 不是「把 local command 排除出模型历史」**：CLI 写的是
`<command-name>/compact</command-name>` **标记化日志条目**（非字面 `/compact` prompt），non-isMeta，
重放后模型可见（模型知道发生过 compact），`shouldQuery:false`（命令本身不触发模型回合）。
而 native 写的是**字面 `/compact [instructions]` 文本**，重放后模型看到的是「用户发了一个要求压缩的 prompt」。
`[analysis]`：deferred 记录提议的「中立重放排除标记（local_command 等价）」方向**与 CLI 实际行为不完全一致**——
CLI 不排除，而是标记化 + 模型可见。修复前需裁决 parity 方向：

- **方向 (a) 重放排除**（deferred 记录提议）：让 `/compact` 事件不进模型历史 → live=replay（都排除）。
  偏离 CLI（CLI 保留 command-name 可见），但更干净——模型无需看到悬空控制调用。
- **方向 (b) CLI parity 标记化**：持久化 `<command-name>` 式日志条目（替代或伴随字面文本），
  **并**把它推进 live 模型历史 → live=replay 且匹配 CLI。工作量更大（需 live 也 push）。
- **方向 (c) live 也 push 字面文本**：让 live 匹配 replay（都含字面 `/compact`）。最简 parity，
  但模型看到字面 "/compact" prompt，语义怪。

### 2.5 中立标记会触及什么 `[code-verified]` + `[analysis]`

若走方向 (a)（重放排除标记），需触及：
- **词汇表**：`SessionEventMap` 的 `user/message`（`session-event.ts:77`）加一个排除标记
  （类比既有 `isCompactSummary?: true`，`:77`），或新增事件级字段。
- **writer**：控制分支持久化时 stamp 标记（`native-session.ts:3038-3048`）。
- **replay**：`historyFromEvents` 的 `user/message` 分支（`replay.ts:142-153`）跳过带标记事件；
  连带 `getCompactionHistory`（`native-session.ts:3582`）自动一致（同读 `historyFromEvents`）。
- **host 适配器投影**：`projectNativeEventToSdkLine`（`native-host-frame-adapter.ts:466`，`user/message` 分支 `:468`）需决定
  标记行是否仍渲染为 transcript UI（CLI 的 command-name 行是可见日志）；若保留 UI 可见但模型排除，
  需区分「渲染面」与「模型面」——native reader 当前单投影（retain-history spec §背景），这是结构性约束。
- **fork/compaction 配对**：`getSkillCompactionEntries`（`native-session.ts:3565-3576`）与 fork cut 按
  raw-user↔instruction 邻接配对；`/compact` 无 instruction 事件，排除标记不影响配对，但需测试钉住。
- **中立性 pin**：`neutrality.test.ts`/`host-free.test.ts` 须保持绿（标记是中立词汇，不引 SDK）。

**注意**：方向 (a) 解决「悬空 `/compact` 重放」，但**不**自动解决 §2.3 的「live 压缩输入 vs 真实模型历史」分叉——
若 live `this.history` 仍不含 `/compact` 而 `getCompactionHistory` 排除它，则两者一致（都排除），分叉消除。
所以方向 (a) 同时修复两层分叉。`[analysis]`

---

## 3. 项 3 — 控制 result 的 `ok · 0 turns` footer / TurnChangesCard 重显

### 3.1 当前渲染链路 `[code-verified]`

控制 result（非空文本 `'Compaction requested.'`、num_turns 0、零 usage、success/completed）：
- pump `isEmptyResultFrame`（`shared/results.ts:27-56`）：非空文本 → `text.length > 0` 命中（`:54`）→ **非空**（保留）。
- pump 因此 `recordResultFrame`（`session-pump.ts:1889-1893`，写 result-frame sidecar，配对上一回合 assistant uuid）
  与 `recordTurnSnapshot`（`:1948-1950`）**都跑** → sidecar 有条目。
- 客户端 `toTranscriptItem`（`normalize.ts:124`）：`isEmptyResultFrame` false → 不抑制 → 成为 transcript row。
- `MessageView` result 分支（`MessageView.tsx:735-796`）：渲染 `ok` mark（`:784`）+ meta
  （`:770-777`，含 `turns`=`0 turns`，`:741-742`）+ `<TurnChangesCard resultUuid=...>`（`:794`）。
- TurnChangesCard 读 result-frame/snapshot sidecar，重显上一回合的 changes（空 patch——控制回合不改文件）。
  即 slash-surface 记录 "Consequences" 段描述的 cosmetic nuance。

### 3.2 根因：中立词汇缺 `local_command`，而 pump 机制早已存在 `[code-verified]` + `[source-verified]`

**中立 result 帧无 `local_command` 字段**：`live-frame.ts:121-139`（字段仅 result/usage/numTurns/durationMs/
isError/reason/abortPhase/fastMode）；适配器投影 `native-host-frame-adapter.ts:373-386` 也不发 `local_command`。
所以控制分支**无法**发标记，只能靠非空文本强制结算（`native-session.ts:3119-3121` 注释）。

**但 pump/客户端的 `local_command` 处理机制早已存在**（为 claude provider 的 `/compact` 而建）：
- `localCommandOf`（`shared/results.ts:65-69`）读 result 帧的 `local_command` 字符串字段。
- **结算放行**：`session-pump.ts:1961`
  `settlesTurn = !(emptyResult && localCommandOf(msg) === null)` ——
  **空 result 但带 `local_command` → `settlesTurn = true`** → 排队输入物化照跑。
  此机制 2026-11-19 `5351653b` 引入（`git log -S 'localCommandOf(msg) === null'`），**早于** slash surface
  `91acf85c`（2026-11-26）；`git show 91acf85c:server/session-pump.ts` 行 1934 已含该表达式。`[code-verified]`
  **故 slash-surface 记录「空 bookend 会搁浅排队 prompt」之说对「带 local_command 的空 result」不成立**——
  控制分支本可用标记而非非空文本，只是中立词汇缺字段。
- **空 result 抑制 footer**：客户端 `toTranscriptItem`（`normalize.ts:124`）对 `isEmptyResultFrame` 返回 null；
  注释（`:118-123`）明言 reducer 的 turn-end sweep 独立运行（`applyMessage` result 分支不受影响），结算不丢。
- **空 result 不写 sidecar**：pump `recordResultFrame`（`:1889`）/`recordTurnSnapshot`（`:1948`）都在 `!emptyResult` 门内 →
  空 result 无 sidecar 条目 → 无 TurnChangesCard 重显（live 与 disk replay 一致）。
- **local_command 空 result 触发 context 校正**：pump `:1920-1939`（`else if (localCommandOf(msg) !== null)` →
  `reconcileContextUsage`），注释（`:1921-1938`）描述 CLI 2.1.278 的 manual `/compact` result
  正是 num_turns 0 + 空文本 + 全零 usage + `local_command:'compact'`（live-reproduced 2026-10-19）。

**CLI 一手对照** `[source-verified]`：CLI result 帧 stamp `local_command`
（`rg -a -o -U '(?s).{100}local_command:nra\(Ar\).{150}' claude.exe` 命中
`...{subtype:"success",result:xn??"",...Ar!==void 0&&{local_command:nra(Ar)}}`）；
CLI 回合结算分类把 local-command user 行判为 `local_command` 终态
（`rg -a -o -U '(?s).{80}local_command"\);let Ce="context_rows".{300}' claude.exe` 命中
`if(ve.type==="user"&&m1(e,ne))return JE(n,"local_command")`）。

### 3.3 修复选项与权衡 `[analysis]`

**选项 A（推荐）— 中立 result 帧加 `localCommand` 字段，控制分支发标记 + 空文本。**
- 词汇表：`live-frame.ts:121-139` result 帧加 `localCommand?: string`。
- 适配器：`native-host-frame-adapter.ts:373-386` 投影 `...(event.localCommand ? { local_command: event.localCommand } : {})`。
- 控制分支：`native-session.ts:3127-3139` 改 `result: ''` + `localCommand: 'compact'`（numTurns 已 0、reason completed、isError false）。
- **pump/客户端零改**：`isEmptyResultFrame` 判空（空文本+0 turns+success+completed）→ footer 抑制 + sidecar 跳过；
  `localCommandOf` 非空 → `settlesTurn=true`（`:1961`）→ 物化照跑；`reconcileContextUsage` 触发（`:1939`）。
- 验证：`isEmptyResultFrame` 各门禁（`shared/results.ts:44-55`）逐一通过——
  `is_error` false（`:45`）、subtype success（适配器 `:376`，`:46`）、num_turns 0（`:47`）、
  terminal_reason completed（适配器 `terminalReasonOf:290`，`:52`）、空文本（`:53-54`）。`[code-verified]`
- 优点：最小、复用既有机制、与 claude provider 行为一致；同时消除 footer 与 TurnChangesCard 重显。
- 代价：中立词汇 + 适配器 + 控制分支三处改（非记录所说的「vocabulary + adapter + pump」——pump 已就绪）；
  需测试钉住「空 local_command result 仍结算 + 物化排队输入」（可扩 `e2e-slash.test.ts`）。
- **与项 1 协同**：跳过信号（§1.5.B）可复用同一标记发一个 skipped local_command result。

**选项 B — 客户端特判控制 result 文本。**
客户端识别 `'Compaction requested.'` 文本抑制 footer。
- 缺点：按文本特判脆弱（i18n/措辞变更即坏），违背「标记驱动分类」既有架构；不解决 sidecar 重显。不推荐。

**选项 C — 保持非空文本但客户端按 num_turns 0 + 零 usage 抑制。**
- 缺点：误伤真实零回合成功回合（如中断前零回合，`shared/results.ts:48-52` 注释明确保留这类 footer）。不推荐。

**结算契约保持**：选项 A 下 `settlesTurn=true`（`:1961`）→ `onTurnSettling` 物化排队输入
（`session-manager.ts:12438-12443`）→ 不搁浅 `/compact` 后的 prompt。这正是非空文本原本要保的契约，
标记机制以更干净的方式保住它。`[code-verified]`

---

## 4. 跨项依赖与推荐排序

### 4.1 共享机制：中立 `local_command` 标记 `[analysis]`

项 2 与项 3 都指向「中立 local_command 等价标记」，但**作用面不同**：
- **项 3** 需要的是 **result 帧**上的 `local_command` 标记（live-only 操作帧，`live-frame.ts`），
  驱动 pump 结算分类 + 客户端 footer 抑制。**机制已存在于 pump/客户端**，只缺中立词汇字段 + 适配器投影 + 控制分支 stamp。
- **项 2** 需要的是 **durable `user/message` 事件**上的重放排除标记（`session-event.ts`），
  驱动 `historyFromEvents` 跳过。**机制不存在**，需新建，且 parity 方向待裁决（§2.4）。

二者**不是同一个字段**（一个在 live result 帧，一个在 durable user 事件），但共享「local_command 语义」这一概念，
且都服务于「让 native 控制回合被正确分类为本地命令而非模型回合」。项 3 的 result 标记是项 1 清晰跳过信号（§1.5.B）
与项 2 标记化方向（§2.4.b）的**前置基础设施**。`[analysis]`

项 1 与项 3 的依赖：项 1 若选「清晰跳过信号」（B），需要一个不渲染 footer 但仍结算的 result——正是项 3 的标记机制。
项 1 若选「延迟消费重试」（A），则与项 3 弱耦合（重试本身不依赖标记，但跳过/放弃信号依赖）。

### 4.2 推荐排序 `[analysis]`

1. **先做项 3 选项 A**（中立 result `localCommand` 标记 + 控制分支空文本）。
   最小、复用既有 pump/客户端机制、与 claude 一致；消除 footer/TurnChangesCard 重显；
   为项 1 的跳过信号铺底。风险低（结算契约由 `:1961` 既有表达式保住，需 e2e 钉住物化）。
2. **再做项 1**（延迟消费重试 A + 中断/放弃清晰信号 B）。
   依赖项 3 的标记发跳过信号；先决条件是裁决中断语义（§1.5.A：interrupt 是否取消 pending 请求）。
   兑现用户意图（含 focus instructions），消除过度承诺。
3. **最后做项 2**（中立 durable 重放排除标记，或 CLI parity 标记化）。
   独立机制，但需先裁决 parity 方向（§2.4：CLI 实际不排除而是标记化可见）。
   放最后因为它是「benign」分叉（下次成功 compact 即 floor 掉），且方向裁决需产品输入；
   项 3/1 落地后控制回合的分类已干净，项 2 的标记设计可复用其语义。

**排序依据**：项 3 是基础设施且最小 → 项 1 兑现意图（用户可见缺陷，focus instructions 加重）→
项 2 是 benign 一致性修复且需方向裁决。三者都保持中立性 pin（`neutrality.test.ts`/`host-free.test.ts`）绿。

---

## 5. 前提复核结论（ skeptical check）

- 项 1 前提**成立**：请求确在门禁前消费+清空（`:12454`），idle 门禁确会因排队输入跳过（`phaseOf:12326-12327` +
  `moreQueued:1980`），e2e 钉住（`e2e-slash.test.ts:876-901`）。过度承诺成立（`:3132` 无条件发）。
- 项 2 前提**成立且更深**：live 控制分支不推历史（`:3113-3140`），replay 无条件重放（`replay.ts:142-153`）；
  新发现 live 压缩输入（`getCompactionHistory:3582`）也含悬空 `/compact`，与真实模型历史分叉。
  **但 deferred 记录的「CLI parity = 重放排除」方向需修正**：CLI 实际标记化 + 模型可见（§2.4 一手 transcript）。
- 项 3 前提**成立但修复比记录所述更小**：记录说需「vocabulary + adapter + pump change」，
  实测 **pump 机制已就绪**（`:1961` 早于 slash surface），只需 vocabulary + adapter + 控制分支 stamp。
  「非空文本 load-bearing」之说对带标记的空 result 不成立（§3.2）。