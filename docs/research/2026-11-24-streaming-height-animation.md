# 流式输出高度突变的动画平滑：方案调研与推荐路线

> 2026-11-24。调研「流式输出时文本换行/新增行导致消息卡片高度突变，能否用动画平滑过渡」。
> 本仓库（CRW）事实固定到 `efbc3ecdf8a6e4a3f772c46a003d9e16d36b3110`（`main`，2026-11-24）；
> react-virtuoso 固定到本机安装的 **4.18.6**（`node_modules/react-virtuoso/dist/index.mjs`）。
>
> 外部 claim 只引用一手来源：CSS/WAAPI/ResizeObserver/View Transitions 规范原文、
> Chrome/WebKit/Mozilla 官方博客与 bug tracker、MDN browser-compat-data 原始 JSON、
> Motion/React 官方文档、Vercel AI SDK 与 llm-ui 的 GitHub 源码。不引用二手博客转述。
> 浏览器支持度以 BCD JSON + 各引擎 bug tracker 交叉核实；查不到一手来源的写「未验证」。
> 本次为纯调研：未改任何 `src/` 代码，未做运行时测量；所有性能判断是规范/源码层面的推理，
> 涉及观感的结论在 §9 明确标注为待实测。

---

## 0. 摘要

1. **纯 CSS 路线（`interpolate-size` / `calc-size()` / grid `0fr→1fr`）对「内容自然增长」根本不触发。**
   CSS transition 只在 *style change event 中 computed value 变化* 时启动
   （[css-transitions-1 §3](https://drafts.csswg.org/css-transitions-1/#starting)）。流式追加文本时
   `height` 的 computed value 始终是 `auto`，变的是 used value，连 style change event 都不构成——
   `interpolate-size: allow-keywords` 只是让 keyword↔length *可插值*，不会凭空创造 transition。
   这些工具只适合**显式状态切换**（折叠/展开、入场），不适合连续增长。（§2）
2. **支持度也不成立（截至 2026-11-24）**：Chrome/Edge 129+；Firefox 未实现
   （[bug 1945962](https://bugzilla.mozilla.org/show_bug.cgi?id=1945962) NEW，被 calc-size
   [bug 1896734](https://bugzilla.mozilla.org/show_bug.cgi?id=1896734) 阻塞）；Safari 只在
   Technology Preview 254（2026-10-08）落地，稳定版未发布（BCD `safari: "preview"`）。（§2.1）
3. **JS 测量 + WAAPI 高度 tween 机械上可行，但与本仓库的底部跟随体系正面冲突。**
   80ms flush 对 240ms 动画意味着永远在「追尾重定向」，显示高度持续落后目标高度约半个动画时长；
   而 Virtuoso 的 RO 测量、`useTranscriptScroll` 的 item-list backstop 每帧都会看到「正在动画中的高度」，
   scrollTop 要么跟着滞后高度走（文字被裁/抖动），要么跳到目标高度（卡片下方出现空洞）。
   这正是 CLAUDE.md 记载的 KaTeX 懒加载 re-pin ~15px 教训的同类问题。（§3、§5）
4. **Motion layout animation 与 View Transitions 都不适合连续流式增长。**
   Motion 用 `transform: scale()` 做布局动画（文字会被拉伸变形，且 transform 不触发 ResizeObserver，
   Virtuoso 立即测到终态高度而视觉还在缩放）；View Transitions 是「截图旧态→暂停渲染→回调→截新态」
   的离散状态机制，80ms 一次会不断 skip 上一个 transition、反复暂停渲染，React `<ViewTransition>`
   还要求更新必须走 Transition/Suspense 通道——与本仓库「flush 只重渲染叶子」的隔离设计互斥。（§3.4、§4）
5. **工业界实际做的是「文本级平滑」，不是「几何级平滑」。**
   AI SDK `smoothStream` 是纯文本节流（word/line/`Intl.Segmenter` 分块 + 默认 10ms 延迟，无任何 DOM/高度动画）；
   llm-ui 是 rAF 循环里按「每帧揭示 N 个字符」的节流函数。两者的高度都仍然是换行即瞬时增长。（§6）
6. **本仓库已经站在正确的路线上**：`useStreamingReveal` 用空间 mask 做尾行左→右揭示
   （纯 paint、零 layout、DOM 字节不变），高度瞬时增长 + 同帧 bottom-pin。
   **推荐：不做高度动画**；若换行台阶仍嫌突兀，在现有 mask 的垂直层上做软化/短 fade
   （per-line enter 的 paint 版），而不是动几何。（§6.3、§8）

---

## 1. 问题定义：本仓库的流式渲染 DOM 与数据流

### 1.1 数据流：80ms flush，只重渲染叶子

- `SessionStore` 以 **80ms** 节流派发 `LIVE_TURN_FLUSH`
  （`src/session-store/store.ts:14` `LIVE_TURN_FLUSH_MS = 80`，`:104-110` `scheduleFlush`）。
- `MessageList` 只订阅 draft 的**稳定字符串投影** `draftKey`/`frozenDrafts`/`draftRowKeys`
  （`src/components/MessageList.tsx:598-636`），flush 不改变这些投影 → 行层与列表层零重渲染。
- 流式文本的唯一订阅者是叶子组件 `DraftTextBody`
  （`src/components/message-list/draft-body.tsx:58-65`，`useOptionalSessionField(sessionId, 'draft')`），
  每次 flush 只重渲染它自己。
- **渲染隔离 pin**：`src/components/streaming-render-isolation.test.tsx:1-11,16-25` 用真实
  Chat + 真实 store/reducer + 真实 WS 同步路径挂载，断言 flush 窗口内 `Chat` / `MessageList` /
  `SessionMessageList` 渲染次数为 **0**，`DraftTextBody` 每 flush 一次。任何方案若把 flush 升级成
  父层重渲染（例如 Motion 的跨组件 layout 测量、React ViewTransition 的 Transition 通道）都违反此 pin。

### 1.2 DOM：流式文本渲染在哪

- 草稿卡 DOM：`.msg.assistant` > `.msg-body.assistant-body.draft-body` > `DraftTextBody`
  （`src/components/message-list/MessageView.tsx:659-675`）。
- `.msg` 是**有边框有内边距的卡片**：`border: 1px solid`、`padding: 10px 14px`、背景色
  （`src/styles/chat.css:1833-1843`）；assistant 卡 shrink-wrap（`width: auto`，`:2254-2260`）。
- 卡片内部是**完整 markdown 渲染**，不是纯文本：`DraftBlocks` 把流式文本按
  `splitStreamBlocks` 分块，每块走与定稿卡**同一条** `compileMarkdown` 管线（含 lowlight 高亮），
  冻结块命中 LRU、开放尾块 transient 编译（`draft-body.tsx:34-50`）。
- **像素级交接契约（pixel-parity）**：同源文本下草稿 DOM 与定稿 DOM 字节一致，定稿交接只换渲染器、
  不换像素（`draft-body.tsx:1-13`；设计文档
  `docs/superpowers/specs/2026-10-28-inplace-streaming-card-design.md`，其 §目标明确「定稿不跳」，
  行 23-29、135-136）。**这条契约禁止把增量文本包进额外的 span/wrapper**——任何 per-token
  DOM 包装方案都会破坏交接字节一致性。
- 打字光标是纯 CSS `::after`，不留 DOM 痕迹（`chat.css:2324-2340`）。
- `WorkingBubble` 不是流式文本容器：它是转录**下方**的 turn 级 chrome（计时器、subagent swarm pill），
  不参与虚拟化（`src/components/message-list/WorkingBubble.tsx:1-5`）。

### 1.3 已有的平滑与「突变」的确切位置

- **已有**：`useStreamingReveal`（`src/hooks/useStreamingReveal.ts`）对尾行做左→右空间 mask 揭示：
  测量最后一个字形的 Range rect，WAAPI 动画 `mask-size` 从上一 caret 扫到新 caret
  （`:294-309`），三层 mask（垂直层保住尾行以上全部可见、水平层扫尾行、caret 窄条让光标领先墨迹）
  定义在 `chat.css:2361-2398`。时长读主题 token `--motion-duration-moderate`（默认 240ms，
  `src/utils/reveal-duration.ts:4-8`）。**mask 是纯 paint，不改布局、不改 DOM。**
- **换行时的行为**：`computeStreamingReveal` 以「y 变化 < 半个行高」判定同行；一旦换行，
  `fromW = 0`，新行从行首重新扫（`useStreamingReveal.ts:79-85`）。
- **突变点**：换行/新块出现时，`.md` 根与 `.msg` 卡的**高度是瞬时台阶式增长**的——mask 只平滑
  水平方向的墨迹出现，不平滑垂直方向的几何。随后 Virtuoso 测到新行高、scroll-follow 同帧 pin 底。
  本调研的问题就是：这个垂直台阶要不要/能不能用动画抹平。
- 块级尾部（代码围栏、表格、图片、分隔线、display math）不参与揭示、整块出现
  （`isRevealableTail`，`useStreamingReveal.ts:124-133`）——它们的高度台阶比单行换行更大。

### 1.4 滚动跟随与虚拟化（硬约束）

- `MessageList` 用 **react-virtuoso 4.18.6**（`src/components/MessageList.tsx:11,1694-1740`）：
  `followOutput` 恒返回 `false`（自驱跟随，`:1352-1357` of `useTranscriptScroll.ts`）、
  `skipAnimationFrameInResizeObserver`（`:1716`，RO 回调内同步报尺寸）、
  `increaseViewportBy: {top:600, bottom:600}`（`:1738`）、`alignToBottom`、
  `heightEstimates` 来自行高缓存（`:1612-1619`）、Item 包装为 `MeasuredItem`（`:1626`）。
- `MeasuredItem` 用**模块级共享 ResizeObserver** 记录每行 `offsetHeight` 进行高缓存
  （`src/components/message-list/MeasuredItem.tsx:38-50`）。
- `useTranscriptScroll`（`src/components/message-list/useTranscriptScroll.ts`）：
  - append pin：`itemCount` 增长的 `useLayoutEffect` 里、**paint 前**同步 pin 底（`:553-559`）；
  - item-list RO backstop：内容高度变化 ≥1px 即 re-pin，≤3px 微抖走 250ms trailing pin
    （`:67,74,794-885`）；
  - rAF 跟随循环**每帧重读 `scrollHeight`** 再 ease（`:650-675`），明确拒绝 native smooth scroll
    的「一次性捕获目标」语义；
  - 折叠动画有专用 **fold owner**：`anyCollapseAnimatingInside` 命中时 scrollTop 与收缩内容
    **逐帧 lockstep**（`:476,830-861`）；
  - `clientHeight === 0`（keep-alive 隐藏面板）时所有几何判断 stand down（`:575,807`）。
- **KaTeX 教训**（CLAUDE.md「KaTeX」节）：懒加载 chunk 落地使行高变化后，transcript 被 re-pin
  ~15px——「高度变化分摊到多帧」与「底部跟随」互相打架的已证实案例。

---

## 2. 纯 CSS 方案

### 2.1 `interpolate-size` / `calc-size()`：语义与支持度

**语义**（[css-sizing-4 §7.3](https://drafts.csswg.org/css-sizing-4/#interpolate-size)，原文引用）：

- `interpolate-size` 初始值 `numeric-only`，**可继承**，建议 `:root { interpolate-size: allow-keywords; }`。
- `allow-keywords`：「Sizing values can also be combined if one of them is an `<size-keyword>` and
  the other is a `<length-percentage>`」，机制是「treating the `<size-keyword>` keyword as though
  it is `calc-size(keyword, size)`」。
- 关键限定：它只改变**插值规则**（keyword 与 length 之间能否平滑插值），不改变 transition 的
  **触发规则**；且「different keywords are still not interpolable with each other」。
- `calc-size()`（[§7.1-7.2](https://drafts.csswg.org/css-sizing-4/#calc-size)；
  [MDN calc-size](https://developer.mozilla.org/en-US/docs/Web/CSS/calc-size)）：对**一个**固有尺寸
  keyword 做数学运算，返回值仍是固有尺寸类型；「including `calc-size()` in a property value
  automatically applies `interpolate-size: allow-keywords` to the selection」。
  `height: calc-size(auto, size)` 的 computed value 是那个**表达式**——内容增长不会改变表达式本身。

**支持度**（[BCD 原始 JSON](https://raw.githubusercontent.com/mdn/browser-compat-data/main/css/properties/interpolate-size.json)，
MDN 兼容表的上游数据源；本次 MDN 页面本身网络不可达，见 §9）：

| 引擎 | 状态 | 一手证据 |
| --- | --- | --- |
| Chrome | **129** 起 | BCD `chrome: "129"`；[New in Chrome 129](https://developer.chrome.com/blog/new-in-chrome-129) 官方介绍两者 |
| Edge | 随 Chrome 129 | BCD `edge: "mirror"` |
| Firefox | **未实现** | BCD `firefox: false`；[bug 1945962](https://bugzilla.mozilla.org/show_bug.cgi?id=1945962) NEW/Unassigned，评论「We probably can start to work on this after supporting `calc-size()`」，依赖 bug 1896734（亦 NEW）；标准立场 positive（[standards-positions #1022](https://github.com/mozilla/standards-positions/issues/1022)，2025-01-29） |
| Safari | **仅 Technology Preview** | BCD `safari: "preview"`；[STP 254 release notes](https://webkit.org/blog/18420/release-notes-for-safari-technology-preview-254/)（2026-10-08）列入 `interpolate-size`（321370@main）与 `calc-size()`（322574@main）；标准立场 support（[WebKit standards-positions #348](https://github.com/WebKit/standards-positions/issues/348)）；[WebKit bug 295132](https://bugs.webkit.org/show_bug.cgi?id=295132) 仍 NEW（见 §9 的口径差异说明） |

桌面 host 是 Electron（Chromium），web host 需跨浏览器——即便语义成立，支持度也要求
`@supports` 渐进增强，而渐进增强的「降级态」恰好就是现在的瞬时增长。

### 2.2 关键限制：内容自然增长根本不触发 transition（spec 层面）

[css-transitions-1 §3「Starting of transitions」](https://drafts.csswg.org/css-transitions-1/#starting)
原文：

- 「implementations must start transitions based on the **computed values that changed** in that event」；
  「This processing of a set of simultaneous style changes is called a **style change event**.」
- 启动条件逐条要求：before-change style 与 after-change style 对该属性**不同**、值可插值、
  `transition-property` 命中、combined duration > 0s。

把这套规则套到流式场景：

1. 草稿卡 `height` 未显式设置，computed value 恒为 `auto`。
2. 追加文本是**内容变化**，不是样式变化——不产生 style change event；即使浏览器重算样式，
   `auto → auto` 的 before/after computed value 也相同。
3. 变的是 **used value**（布局结果）。规范通篇以 computed value 为触发判据，没有任何
   「used value 变化触发 transition」的规则。
4. 因此 `interpolate-size: allow-keywords; transition: height 240ms` 挂在草稿卡上，
   对换行增长**一次 transition 都不会启动**。`calc-size(auto, size)` 同理（§2.1）。

`interpolate-size` 真正生效的场景是**显式状态切换**：`height: 0 → auto`（class 切换）、
`@starting-style` 入场（见 §2.3）、`@keyframes` 显式两端。Chrome 129 官方博客的示例正是
`@starting-style { height: 0 }` + `height: auto` 的入场动画——不是内容增长动画。

**推论**：想让 CSS transition 参与流式高度，唯一办法是每 flush 用 JS 把测得的像素高度写成
显式 `height`（computed value 真的变了）——那就退化成 §3 的 JS 测量方案，只是把 tween 交给
CSS，滞后/冲突问题一个不少。

### 2.3 `transition-behavior: allow-discrete` 与 `@starting-style`

[css-transitions-2](https://drafts.csswg.org/css-transitions-2/) 原文：

- `allow-discrete`（§2.5）：让 **discrete 动画类型**的属性（`display`、`content-visibility` 等）
  也能启动 transition，「they flip at 50% progress」。它解决的是「离散属性能不能参与过渡」，
  与「连续内容增长」无关；`height` 本来就是连续可插值属性，不需要它。
- `@starting-style`（§3.3）：为**没有 before-change style 的元素**（新插入节点、`display:none→block`）
  提供过渡起点，「If an element does not have a before-change style for a given style change event,
  the starting style is used instead」。它是**入场**机制：可以平滑「新卡片出现」，
  不能平滑「已存在卡片的内容增长」。本仓库的新行入场已有 `msg-enter`
  （opacity + translateY，作用在 `.virtuoso-item-wrapper`，`chat.css:2267-2275`），
  且刻意不动高度。

两者对本问题的相关性：**仅适用于离散事件**（卡片入场、draft→settled 交接、折叠展开），
不适用于流式增长本身。

### 2.4 grid `grid-template-rows: 0fr → 1fr` 技巧

流行的 accordion 技巧：外层 `display:grid; grid-template-rows: 0fr`，内层 `min-height:0; overflow:hidden`，
展开时切到 `1fr` 并 transition `grid-template-rows`。

spec 层面它为什么**同样不适合内容增长**：

- [css-grid-1 §7.2](https://drafts.csswg.org/css-grid-1/#track-sizing) 属性表：
  `grid-template-rows` 的 computed value 是「the keyword none or a **computed track list**」；
  动画类型是「if the list lengths match, by computed value type per item … discrete otherwise」。
- `fr` 是 flex factor（§7.2.1），轨道的最终尺寸在**布局算法**里才展开
  （§11.7「Expand Flexible Tracks」/§11.7.1「Find the Size of an fr」）；§7.2.6 明确这两个属性是
  「resolved value special case properties」，resolved value 取 **used value**（像素化序列化）。
- 所以：内容在 `1fr` 轨道里长高时，computed track list 始终是 `1fr`，**没有 computed value 变化**，
  按 §2.2 的触发规则不产生 transition。技巧生效的 `0fr→1fr` 是一次**显式计算值切换**，
  与流式增长是两回事。

结论：grid 技巧与 `interpolate-size` 同属「离散状态切换」工具箱。本仓库的折叠/展开已经用
`AnimatedCollapse` + fold-lockstep 覆盖（§3.3），不需要也不应该把它们改造成 CSS 版。

---

## 3. JS 测量方案（ResizeObserver + WAAPI / FLIP）

### 3.1 机制与规范依据

设想：外层容器持有显式 `height`（旧值），内层内容自然布局；RO 监听内层高度，
每次增长用 `element.animate([{height: old}, {height: new}], …)` 把外层 tween 到新值。

- **ResizeObserver**（[resize-observer-1](https://drafts.csswg.org/resize-observer-1/)）：
  回调在 HTML「update the rendering」步骤内投递（layout 之后、paint 之前），按 DOM 深度分批；
  深度更浅的目标进入 skipped targets，未投递完会报
  「ResizeObserver loop completed with undelivered notifications」。**高度动画每帧改布局 →
  每帧触发 RO**；若回调里再写高度，存在 loop 风险（规范用深度递进 + 报错兜底）。
  另两条对本调研关键的事实：「Observations will not be triggered by CSS transforms」；
  观察的是 content-box/border-box 尺寸，与 transform 无关。
- **WAAPI**（[web-animations-1](https://drafts.csswg.org/web-animations-1/)）：
  - composite（§5.4.4）：`replace` =「the result … is simply the effect value」；
    `add`/`accumulate` 叠加在下层值上。effect 默认 composite 是 `replace`。
  - **自动替换只清理「已结束且 filling」的动画**（§5.5.2）：replaceable 条件包括
    「The animation's play state is **finished**」「associated effect is in effect」，
    且被更高 composite order 的同属性动画完全覆盖时才置 `removed`。
    **仍在运行中的旧动画不会被新动画自动取消**——后创建者凭 composite order 在 effect stack 里
    覆盖前者，但旧动画继续存在、继续消耗资源。确定性做法是显式 `cancel()` 旧的再开新的
    （本仓库 `useStreamingReveal.ts:297` 正是这么做的）。

### 3.2 80ms flush 节奏下的行为分析

设动画时长 D=240ms（主题 token），flush 间隔 F=80ms，D > F：

1. **永远在追尾**：每个 flush 到来时上一个 tween 只走了 1/3。要么 cancel 重开（从当前动画值
   redirect 到新目标），要么叠加。redirect 模式下每次重开都重置 easing 进度，显示高度是
   「不断被重启的 ease」，对持续增长输入表现为**低通滞后**——显示高度稳定落后目标约半个时长，
   流式期间永远追不上。
2. **收尾台阶**：流结束时目标高度停住，显示高度还差最后一段，需要一次收尾 tween 或硬跳——
   「突变」没有消除，只是从「每次换行」挪到「结束时刻」，外加全程的持续滞后。
3. **内容与容器脱节**：内层 markdown 按**目标高度**自然布局（文字已经换行排好），外层高度还在
   动画中。`.msg` 有 1px 边框 + 10px/14px 内边距（`chat.css:1833-1843`）：不加 `overflow:hidden`
   则文字画出卡片边框；加了则**新行被裁掉**，要等动画追上才可见——等于把文本可见性延迟了
   一个动画时长，比台阶更糟。
4. **每帧 layout 成本**：`height` 是布局属性。每帧 tween → 卡片重排 → Virtuoso item-list 重排
   → 三个 RO（§5.1）全部每帧投递 → size tree 更新 + scrollTop 修正写。
   对比现状：mask 揭示是纯 paint，`useStreamingReveal.ts:211-214` 注释明确其成本是
   「两次 rect 读 + 一次缓存样式读，共享浏览器本来就要做的那次 layout」。
   （具体每帧开销未实测，见 §9。）

### 3.3 本仓库已有先例：为什么 fold 的高度动画成立，流式的不成立

仓库**已经有**完整的 JS 高度动画 + 滚动补偿体系，但它是为**离散折叠**设计的：

- `AnimatedCollapse`（`src/components/AnimatedCollapse.tsx`）：240ms 高度 tween（`:18`），
  每次写高度都 snap 到设备像素网格（`:20-30`，避免 ≤0.5 设备像素的台阶 kick），
  80ms 内的连续 resize 观测视为一次连续布局运行逐帧跟随（`:39-45`）。
- `collapse-animation.ts`：可查询的「正在动画」注册表 + settle-tail latch，
  供滚动机器在不扫子树的前提下知道「这里有折叠在动画」。
- `useTranscriptScroll` 的 **fold owner**：折叠期间 scrollTop 与收缩的内容**逐帧 lockstep**
  （`:476,830-861`），`getDistanceFromTrueBottom` 的注释（`:118-124`）明确
  「animated group FOLD clamps scrollTop down in lockstep … not mistaken for a leave」。

fold 成立的三个前提，流式增长**一个都不满足**：

| fold（离散折叠） | 流式增长 |
| --- | --- |
| 一次性、有界（~240ms）、用户触发 | 持续整轮、12.5Hz、无界 |
| 高度**收缩**，内容同步被裁是预期语义 | 高度**增长**，裁掉新文本不可接受 |
| 专用 fold owner 短暂接管滚动，结束即释放 | 等于整个 turn 永久接管，常规 follow/backstop 全部停摆 |

把流式增长塞进 fold owner 不是复用，是把一个为离散事件设计的状态机改造成常驻模式——
违反仓库「优先架构修复而非累积条件分支」的约定（CLAUDE.md）。

### 3.4 Motion (framer-motion) layout animation

一手来源：[motion.dev/docs/react-layout-animations](https://motion.dev/docs/react-layout-animations)。

- 触发：「Layout animations are triggered when a component **re-renders** and its layout has changed」。
  放在 `DraftTextBody` 叶子内部的 `motion.div` 确实每 flush 重渲染，**表面上**不违反隔离 pin。
- 但机制是 transform：「Motion performs all layout animations using the CSS `transform` property」，
  FAQ 明确「measures the layout change, then animates using CSS transform」（translate + scale）。
  官方警告「Because `layout` animations use `transform: scale()`, they can sometimes visually
  distort children」——对文本卡片就是**文字被纵向拉伸/压扁**。官方给的解药
  `layout="position"`「only animate the position and let the size snap」——尺寸直接跳，
  恰好放弃了本调研想要的东西。
- 与 Virtuoso 的致命错位：transform **不改 `offsetHeight`、不触发 RO**（§3.1 规范原文）。
  Virtuoso/`MeasuredItem` 立即测到**终态高度**并 pin 底，而视觉卡片还在缩放动画中——
  「测量高度」与「视觉高度」全程不一致，卡片下方出现动画期空洞。
- 每次渲染的 projection 测量还会引入额外强制布局读，叠加在 flush 热路径上。
- 备注：`motion/react` 已是仓库依赖（`WorkingBubble.tsx:13` 用 `useIsPresent`），
  不存在包体增量问题；不推荐的原因是机制错位，不是成本。

---

## 4. View Transitions API

### 4.1 浏览器 API

一手来源：[css-view-transitions-1](https://drafts.csswg.org/css-view-transitions-1/)（§1.3 生命周期原文）：

1. 「Current state captured as the “old” state.」→「**Rendering paused.**」→ 调 `updateCallback`
   →「Current state captured as the “new” state.」→ 创建 pseudo-elements →「Rendering unpaused」
   → 动画 → 移除 pseudo-tree。旧态是**静态位图**，新态是 live capture。
2. **同时只能有一个**：`startViewTransition` 「canceling the document's existing active view
   transition, if any」，被取消者以 `AbortError` skip；规范警告这可能导致两个异步 update callback
   乱序并发。
3. 动画期间，被捕获元素「are not painted (as if they had `opacity: 0`) and do not respond to
   hit-testing (as if they had `pointer-events: none`)」，由 `::view-transition-*` 伪元素代画；
   捕获阶段还有 rendering suppression（命中测试全部打到 document 元素）。
4. `skipTransition()`：「Immediately finish the transition, or prevent it starting」，
   DOM 变更本身不受影响。

套到 80ms flush：每个 flush 包一次 `startViewTransition` ⇒ 上一个还没 animating 完就被 skip，
渲染被反复 pause/unpause，文本在快照与真身之间反复切换；动画期卡片不可交互；
根快照与滚动容器的交互（转录 scroller 不是 root scroller，需要 `view-transition-name` 逐行命名，
而 Virtuoso 会卸载/重挂行）没有稳定解。**这是为离散状态切换设计的机制，不是为连续增长设计的。**

### 4.2 React 19 `<ViewTransition>`

一手来源：[react.dev/reference/react/ViewTransition](https://react.dev/reference/react/ViewTransition)：

- 「only updates wrapped in a **Transition, `<Suspense>`, or `useDeferredValue`** activate
  ViewTransition」——普通 `setState`/store dispatch **不触发**。本仓库 flush 是 store 订阅驱动的
  同步叶子更新，要接入就得把整条 flush 通道改造成 `startTransition`，直接违反渲染隔离 pin
  的设计前提（flush 是低延迟同步通道，Transition 是可中断延迟通道）。
- 批处理语义：「if there are multiple updates happening while the first one is running, those will
  all be **batched into one** … A->B … C then D … the next one will animate from B->D」——
  流式增量会被合并、滞后，文本到达节奏被动画节奏绑架。
- 「If a `flushSync` happens to get in the middle of this sequence, then React will **skip** the
  Transition」；快照机制「creates an image that can be moved around, scaled and cross-faded」。
- 稳定性：文档示例全部 pin canary（`19.3.0-canary-…`），按实验性 API 对待（§9）。

结论：不适用。React 官方文档自己把它定位为组件树**状态切换**的动画，与 Motion 文档的对比栏
也写明 View Transitions 是截图式、不可中断（Motion 侧可中断）。

---

## 5. 与滚动跟随 / Virtuoso 的交互（本仓库特有，最重要）

### 5.1 Virtuoso 的测量机制（4.18.6 源码核实）

`node_modules/react-virtuoso/dist/index.mjs`：

- `:289-299`（`_e`）：列表级 ResizeObserver 观察 item-list；回调默认包一层 rAF，
  `skipAnimationFrameInResizeObserver` 为真时**同步执行**（`:294`，本仓库开启，
  `MessageList.tsx:1708-1716` 注释：同步报尺寸是为了消掉「行挂载先画旧估值、下一帧才修正」的可见bounce）。
- `:300-334`（`Fn`/`wo`）：回调遍历 item-list 的 `data-index` 子元素，读 `offsetHeight`，
  与 `data-known-size` 比较，**只报告变化的尺寸**（`:333-334`）。
- `:2038-2064`：尺寸变化进入 size tree 后，「Upward scrolling compensation」用
  `deviation`/`scrollBy` 补偿视口上方尺寸变化（`lastJumpDueToItemResize`）。
- 行高缓存侧：`MeasuredItem.tsx:42-48` 的共享 RO 每行记 `offsetHeight`。

**高度动画意味着什么**：动画的每一帧都改行高 ⇒ 列表级 RO、`MeasuredItem` RO、
`useTranscriptScroll` 的 item-list backstop（`useTranscriptScroll.ts:794-885`）**每帧全部触发**：
size tree 每帧更新、`data-known-size` 每帧重写、backstop 每帧算 contentDelta。
backstop 的 3px 微抖带（`:67`）会把动画帧归入「微抖」走 250ms trailing pin，
而 >3px 的帧直接 `pinToBottom`——动画期间滚动写变成每帧一次。
`itemSize`/`heightEstimates` 本身不会「抖动」（估值只在 size tree 为空时消费，
`MessageList.tsx:1605-1611`），但**测量值本身在持续变化**，这正是 backstop 注释里
「Virtuoso re-measures … expresses those corrections in ways no observer of ours can see」
（`:516-527`）要对付的那类移动的放大版。

### 5.2 两种失败模式：scrollTop 跟「动画中的高度」还是「目标高度」？

follow 的不变量是 `scrollTop` pin 到 `scrollHeight`（`useTranscriptScroll.ts:103-139`）。
卡片高度被动画分摊后，`scrollHeight` 本身变成动画值，于是只有两种选择，都坏：

- **A. 跟随动画中的高度**：视口跟着滞后高度走。内容已按目标高度排版（§3.2-3），
  要么溢出卡片、要么被 `overflow:hidden` 裁掉——用户看到的最新一行要么画在卡片外、
  要么暂时看不见；同时「80ms 一批出现的文字」对「连续 ease 的滚动」产生节奏错位，
  观感是持续的微小抖动/落后一行。
- **B. 跟随目标高度**（例如 pin 用内容高度而非边框盒高度）：视口立即跳到终态底部，
  而卡片视觉还在长高——卡片与视口底边之间出现一个动画期空洞，正是仓库反复修过的
  「新消息闪现在高一行的位置再 snap 下来」（`:536-552`）/「回复刚结束差几像素」（`:491-504`）
  那类缺陷的镜像版。

KaTeX 教训（CLAUDE.md）是同一矛盾的已证实样本：**任何把高度变化分摊到多帧的机制，
都会制造「布局已动、滚动未跟上」或「滚动已动、视觉未跟上」的窗口**，
而本仓库的 follow 体系恰恰是为了消灭这类窗口而存在的（append pin 在 paint 前、
rAF 每帧重读目标、settle verify）。

### 5.3 为什么「容器瞬时增长 + 增量 paint 动画」没有这个问题

mask/opacity 类动画**不改任何布局量**：行高在 flush 帧一次性到位，三个 RO 各触发一次，
append pin/backstop 在同帧把视口 pin 到真实底部——测量、滚动、几何三者同帧一致；
视觉平滑完全发生在 paint 层，滚动机器根本不知道有动画存在。
这就是 `useStreamingReveal` 选择空间 mask 的结构性原因（`useStreamingReveal.ts:1-17`
注释：「It must not touch the markdown DOM」），也是 §8 推荐路线的依据。

---

## 6. 文本本身的平滑：工业界实际做法

### 6.1 Vercel AI SDK `smoothStream`（原 `useSmooth` 的现形）

一手来源：[packages/ai/src/generate-text/smooth-stream.ts](https://github.com/vercel/ai/blob/main/packages/ai/src/generate-text/smooth-stream.ts)
（路径经 GitHub API 核实；早期版本在 `util/`，现已移到 `generate-text/`）：

- 它是一个 **TransformStream**，对 `text-delta`/`reasoning-delta` 重新排节奏：
  缓冲输入，按块释放，块间 `await delay(...)`。**没有任何 DOM 测量、高度 transition 或布局动画。**
- 分块：内置 `word: /\S+\s+/m`、`line: /\n+/m`；支持自定义 RegExp、ChunkDetector、
  **`Intl.Segmenter`（CJK 推荐路径）**。释放的是「到匹配末尾为止的前缀」，半截词留在缓冲。
- 默认 `delayInMs = 10, chunking = 'word'`；delay 可注入（测试用），
  **隐藏标签页自动跳过 delay**（`isDocumentHidden()`，避免后台定时器节流卡死整条流）。
- 关键区别：这是**流级/字符级节流**（平滑「token 到达的不均匀」），不是高度动画。
  它让文字更均匀地出现，换行时的高度增长仍然是瞬时的。

### 6.2 llm-ui

一手来源：[richardgill/llm-ui](https://github.com/richardgill/llm-ui)（注意仓库在
`richardgill` 名下，`llm-ui/llm-ui` 是 404）：

- README：「Throttling smooths out pauses in the LLM's streamed output」「Renders output at
  native frame rate」——只声称文本平滑，无任何高度/布局动画表述。
- [packages/react/src/core/useLLMOutput/index.tsx](https://github.com/richardgill/llm-ui/blob/main/packages/react/src/core/useLLMOutput/index.tsx)：
  自续订 **requestAnimationFrame 循环**，每帧调注入的 throttle 函数取
  `visibleTextIncrement`（本帧揭示的**字符数**），按累计目标长度重解析 markdown 并推状态。
- [packages/react/src/throttle/basic.ts](https://github.com/richardgill/llm-ui/blob/main/packages/react/src/throttle/basic.ts)：
  用 `performance.now()` 实测 fps，回看窗口估算到达速度（frames-per-character），
  read-ahead 缓冲（15 字符）防饥饿，缓冲超目标时 ±20% 加速追赶/减速漂移。
- 成本形态：**每帧重解析 markdown**（`matchBlocks`）换取字符级均匀。对本仓库这意味着
  每帧跑 `compileMarkdown` 管线——与现有「冻结块 LRU + 尾块 transient」的 80ms 批处理设计
  （`draft-body.tsx:4-13`）正面冲突，且字符级切分会放大半截 markdown 的闪烁。

### 6.3 本仓库的 `useStreamingReveal`：已经是「视觉平滑」路线

对照 §6.1/6.2 的分类，CRW 现状 = **80ms 批处理（输入侧节流）+ 尾行空间 mask 揭示（paint 侧平滑）**：

- 输入侧：80ms flush 本身就把 token  burst 整形成 12.5Hz 的均匀批次（`store.ts:104-110`）。
- paint 侧：mask 扫过新到达的水平跨度（§1.3），换行时新行从行首重扫——
  **这实际上就是「per-line enter animation」的 mask 实现**：新行的出现已经被左→右 wipe 平滑，
  唯一未被平滑的是卡片高度的垂直台阶。
- 与 §6.1/6.2 的本质区别：它们平滑「文字何时可见」，CRW 的 mask 平滑「墨迹如何出现」，
  两者都不动几何。高度动画是第三条路（几何平滑），§2-5 已论证它与本仓库约束冲突。

### 6.4 ChatGPT / Claude.ai 网页版

**未验证**：两者均为混淆后的生产 bundle，无一手源码可查；本次未做运行时逆向。
可观察层面的普遍描述（字符级平滑 + 换行瞬时增长）与 §6.1/6.2 的开源实现一致，
但本报告不把它们的行为当作证据引用。

---

## 7. 与硬约束的冲突矩阵

| 方案 | 渲染隔离 pin（flush 只渲染叶子） | Virtuoso 测量 | scroll-follow | pixel-parity / DOM 契约 | 80ms 节奏 |
| --- | --- | --- | --- | --- | --- |
| CSS `interpolate-size`/`calc-size`/grid fr | 不违反 | 不触发（§2.2） | — | 不违反 | **根本不触发** |
| RO + WAAPI 高度 tween | 可留在叶子内 | **每帧 remeasure + 补偿**（§5.1） | **两种失败模式**（§5.2） | 需外层容器/overflow，交接需拆 | 追尾滞后 + 收尾台阶（§3.2） |
| Motion `layout` | 叶子内可触发 | transform 不改 offsetHeight → **测量/视觉脱节**（§3.4） | 同左 | scale 变形文字 | 每 flush projection 测量 |
| View Transitions（原生/React） | **违反**（需 Transition 通道/全树快照） | 快照 vs 虚拟化行卸载冲突 | 动画期渲染暂停/不可交互 | 快照冻结文本 | 每 80ms skip 上一个（§4） |
| per-token span 包装 fade | 可留在叶子 | 不违反 | 不违反 | **违反字节一致契约**（§1.2） | 每 flush 大量 DOM  churn |
| **mask/opacity paint 平滑（现状）** | 不违反 | 不触发额外测量 | **同帧一致**（§5.3） | DOM 字节不变 | 每 flush 一次 WAAPI 重定向，已验证 |

---

## 8. 推荐路线与理由

**结论：不做高度动画。保留「高度瞬时增长 + 同帧 bottom-pin」，视觉平滑继续走 paint 层。**

1. **CSS 路线不是「支持度不够」，是语义上不触发**（§2.2）——不要在这条路上花时间，
   也不要在折叠/展开之外的地方引入 `interpolate-size`。
2. **几何平滑（RO+WAAPI / Motion / View Transitions）与 follow 体系结构性冲突**（§5.2）：
   本仓库滚动机器的全部设计（paint 前 append pin、每帧重读目标的 rAF、settle verify、
   fold-lockstep）都建立在「几何变化是离散事实、滚动同帧响应」之上。把高度变成连续动画
   等于把这条不变量拆掉，换来的只是把台阶从换行时刻挪到收尾时刻 + 全程滞后。
   KaTeX ~15px re-pin 是已付过学费的同类问题。
3. **若换行台阶仍被感知为问题，正确的增量是软化现有 mask 的垂直层**：
   `chat.css:2364-2370` 的垂直 mask 目前是硬 stop（`black … line-top, transparent line-top`）。
   把硬边改成几 px 的渐变、或对新行做 ~80-120ms 的垂直 fade（仍用 WAAPI 动画 mask，
   复用 `useStreamingReveal` 的重定向/cancel 纪律），即可让「新行浮现」而高度保持瞬时——
   纯 paint、零 layout、零额外 RO、DOM 字节不变、不碰 pixel-parity。
   这是「per-line enter animation」思路在本仓库约束下的唯一兼容形态
   （translateY 版需要 DOM 包装，违反契约，排除）。
   **是否值得做取决于实测观感**（§10 已实测：典型单行台阶不值得，多行 burst 才是唯一候选）。
4. **离散事件才是高度动画的合法领地**，且仓库已覆盖：定稿交接（pixel-parity，不跳）、
   折叠/展开（`AnimatedCollapse` + fold owner）、新卡入场（`msg-enter`，opacity/translateY）。
   新的高度动画需求应先问「这是离散事件还是连续增长」，再决定用哪套机器。
5. **输入侧 pacing（smoothStream/llm-ui 式）是可选产品决策，不是首选**：
   80ms flush 已经提供批处理平滑；字符级揭示要每帧重编译 markdown，与 LRU/像素契约冲突，
   CJK 下还需 `Intl.Segmenter` 级分块。若未来要做，参照 smoothStream 的「隐藏标签页跳过 delay」
   与 llm-ui 的「read-ahead 防饥饿」两个已验证细节。

---

## 9. 未验证 / 存疑的点

1. ~~**换行台阶的感知严重度未实测**~~ **已实测**，见 §10（2026-11-24，Playwright 逐帧几何 + screencast + 录像）。
   结论：典型单行台阶（20–22px、散文节奏 ~1.8s/行）观感温和，不值得做高度动画；
   唯一有真实「pop」的是模型停顿后的多行 burst（44–107px）。
2. **高度 tween 变体的每帧 layout 成本未实测**。§3.2/§5.1 的「每帧三个 RO + size tree 更新」
   是源码/规范推理；具体 ms 数需要 `node-loop-detective` / Performance 面板实测
   （仓库有 terminal serialize 的实测先例可参照方法）。
3. **ChatGPT / Claude.ai 内部实现无一手来源**（§6.4），未引用其行为作证据。
4. **Safari 口径差异**：BCD 标 `safari: "preview"`、STP 254 notes 明确列入两特性，
   但 WebKit bug 295132 仍 NEW/unassigned——实现应是以其他 commit/bug 落地的
   （STP notes 引用 321370@main / 322574@main）。稳定版 Safari 何时发布未找到一手时间表。
5. **React `<ViewTransition>` 的稳定性标签**：react.dev 参考页未显式写 experimental，
   但全部示例 pin canary；本报告按「实验性/canary」对待，未核实其在稳定 19.x 的可用性。
6. **MDN `interpolate-size` 页面本次网络不可达**（ECONNREFUSED，重试两次）；
   支持度数据改从其上游 BCD 原始 JSON 直接取得，语义从 css-sizing-4 规范取得，结论不受影响。
7. **mask 垂直层软化的具体观感**（渐变宽度、fade 时长与 80ms flush 的配合）未做原型验证；
   §8.3 只是方向建议，参数需原型实测。
8. **`interpolate-size` 对 `@keyframes` 显式两端动画的适用性**未展开（与本问题无关：
   流式增长没有显式两端）；若未来用于折叠动画的 CSS 化，需另行调研。

---

## 10. 实测：换行台阶的观感（2026-11-24）

**方法**。Python Playwright 无头 Chromium（1400×900）对运行中的 dev 服务（API :3456 / vite :5174）
开一次性会话，驱动两个流式回合：A = 40 项有序列表（硬换行），B = 约 500 字单段中文散文（软换行，CJK 核心场景）。
采集三层证据：rAF 逐帧采样器（草稿卡 `offsetHeight` + Virtuoso scroller 的
`scrollTop`/`scrollHeight`/`clientHeight`）、CDP `Page.startScreencast` 带墙钟时间戳的视觉帧、context 全程录像。
**回合结束用服务器真值**（`SessionInfo.working` / `phase`），不用 DOM 存在性——
第一版用 `.draft-body` 消失判定回合结束，在 thinking→正文的草稿空窗上误判，把 A 的尾巴错记成 B。
产物：`%TEMP%\streaming-step-measure-2\`（`trace-*.json` / `frames/` / `video/` / `analysis.json`）。
选择器口径：`.msg.assistant .draft-body` 同时匹配 **thinking 草稿卡**；trace 里的「null 空窗」
是 thinking 定稿→正文草稿建立之间的间隔（模型 pacing），**不是卡片消失缺陷**。

**结果**。

1. **软换行（散文，核心场景）**：8 个台阶，每个 20–21px = 恰好一行（实测 computed line-height
   20.58px @ 14px 字号），节奏 p50 ≈ 1.76s/行（本回合模型约 30 字/s）。
   **观感形态的关键 reframing**：因为 bottom-pin 同帧生效，台阶在视觉上不是「卡片底边下跳」，
   而是「新行以上的全部可见内容整体上移一行、新行出现在底部」（帧 `f00107`→`f00108`）——
   即所有聊天 UI 的标准棘轮。在此节奏下观感温和。
2. **硬换行（列表）**：正文窗口约 6s 内 29 个台阶；p50 22px（一项一行）、p90 44px（一个 flush 两项）、
   最大 107px（约 5 项的 burst，紧跟一次 ~0.8s 模型停顿）；节奏 p50 ≈ 150ms。
   **真正 noticeable 的是两行批与停顿后 burst**：垂直 mask 层是硬 stop，尾行以上的多行瞬时 pop，
   只有尾行被水平 wipe 平滑。
3. **滚动跟随实测健康**（证实 §5.3 的同帧不变量在运行时成立）：每个增长帧的距底间隙
   （`scrollHeight − scrollTop − clientHeight`）在**下一个采样帧归零**（≤1 帧，~16–28ms）；
   最大瞬时间隙等于最大台阶（107px；第一版录到 175px）；2px 微台阶落在 ≤3px 微抖带、
   ~100ms 后 trailing pin 收掉。无持续空洞、无持续落后。
4. **thinking→正文草稿空窗**实测最长 ~3.3s（v2 A）/ ~650ms（v1）：期间无草稿卡、WorkingBubble 仍在。
   属模型 pacing，与台阶无关，是另一个（更长的）「停顿」观感来源，不在本调研范围。
5. **对 §8.3 的裁决**：典型单行台阶（20–22px、~1.8s 或 ~150ms 节奏）**不值得**做高度动画——
   那会把「1 帧 20px 的上移」换成「240ms 滞后 + 裁字/空洞」（§3.2/§5.2）。
   唯一有真实 pop 的是**停顿后多行 burst**（44–107px、尾行以上多行同帧出现）。
   若要做增量，只针对它：对多行 flush 新揭示的「尾行以上区域」做纯 paint 的短 fade / 垂直软边，
   高度保持瞬时。可选、低优先级。
6. **仍未实测**（保留 §9.2 / §9.7）：假想高度 tween 的每帧 layout 成本；mask 软边原型的具体参数。
7. **录像的「卡」是采集争用伪影，不是应用 jank**（2026-11-24 对照实测）。v2 同时开
   CDP screencast + Playwright 录像时整页 rAF p50 = 24–30ms（~35–40fps），且**流式段与非流式段同慢**、
   长帧不集中在流式；**关掉全部采集**的对照探针 rAF p50 = 17ms（满 60fps）、流式段 p90 18ms /
   最大 28ms / 1392 帧仅 3 帧 >25ms。故 v2 的 webm 严重低估真实顺滑度，**不可用于判断「顺滑度」**；
   几何结论（单步=一行、同帧 pin）不受影响，且真实节奏是 60fps 下单帧 16.7ms 的 crisp 棘轮。
   复核观感应在用户真实浏览器（60fps）里看，或只用单一采集消费者重录。

**口径限制**。无头浏览器的字体/DPR 与用户真实浏览器略有差异；台阶节奏依赖模型速度
（本回合散文 ~30 字/s；更快的模型节奏更密，但单步大小不变，仍是一行）。
**v2 录像因采集争用只有 ~35–40fps 页面 + 更低编码帧率，观感偏卡，不代表真实浏览器**（见 §10.7）。
逐帧几何数据可供复核：`trace-*.json` / `analysis.json`；视觉帧 `frames/f00107.jpg`/`f00108.jpg`（散文换行）、
`frames/f00038.jpg`（列表 burst）。

---

## 引用清单（一手来源）

**规范**

- CSS Sizing 4 §7（calc-size / interpolate-size）: https://drafts.csswg.org/css-sizing-4/#interpolate-size
- CSS Transitions 1 §3（Starting of transitions）: https://drafts.csswg.org/css-transitions-1/#starting
- CSS Transitions 2（transition-behavior / @starting-style）: https://drafts.csswg.org/css-transitions-2/
- CSS Grid 1 §7.2 / §11.7（computed track list / Expand Flexible Tracks）: https://drafts.csswg.org/css-grid-1/
- Resize Observer 1: https://drafts.csswg.org/resize-observer-1/
- Web Animations 1 §5.4.4 / §5.5: https://drafts.csswg.org/web-animations-1/
- CSS View Transitions 1: https://drafts.csswg.org/css-view-transitions-1/

**浏览器状态**

- New in Chrome 129: https://developer.chrome.com/blog/new-in-chrome-129
- BCD interpolate-size.json: https://raw.githubusercontent.com/mdn/browser-compat-data/main/css/properties/interpolate-size.json
- Mozilla bug 1945962（依赖 1896734）: https://bugzilla.mozilla.org/show_bug.cgi?id=1945962
- Mozilla standards-positions #1022: https://github.com/mozilla/standards-positions/issues/1022
- WebKit bug 295132: https://bugs.webkit.org/show_bug.cgi?id=295132
- WebKit standards-positions #348: https://github.com/WebKit/standards-positions/issues/348
- Safari Technology Preview 254 release notes: https://webkit.org/blog/18420/release-notes-for-safari-technology-preview-254/
- MDN calc-size(): https://developer.mozilla.org/en-US/docs/Web/CSS/calc-size

**库文档 / 源码**

- Motion layout animations: https://motion.dev/docs/react-layout-animations
- React `<ViewTransition>`: https://react.dev/reference/react/ViewTransition
- AI SDK smooth-stream.ts: https://github.com/vercel/ai/blob/main/packages/ai/src/generate-text/smooth-stream.ts
- llm-ui useLLMOutput: https://github.com/richardgill/llm-ui/blob/main/packages/react/src/core/useLLMOutput/index.tsx
- llm-ui throttle/basic.ts: https://github.com/richardgill/llm-ui/blob/main/packages/react/src/throttle/basic.ts
- react-virtuoso 4.18.6（本机）: `node_modules/react-virtuoso/dist/index.mjs:289-334,2038-2064`

**本仓库**（路径相对仓库根，行号固定到卷首 commit）

- `src/session-store/store.ts:14,104-110`
- `src/components/message-list/draft-body.tsx:1-13,34-50,58-65`
- `src/components/message-list/MessageView.tsx:659-675`
- `src/components/MessageList.tsx:598-636,1605-1619,1694-1740`
- `src/components/message-list/MeasuredItem.tsx:38-50`
- `src/components/message-list/useTranscriptScroll.ts:67,74,103-139,476,536-559,650-675,794-885,1352-1357`
- `src/hooks/useStreamingReveal.ts:1-17,79-85,124-133,211-214,294-309`
- `src/styles/chat.css:1833-1843,2254-2260,2267-2275,2324-2340,2361-2398`
- `src/components/AnimatedCollapse.tsx:18,20-30,39-45`；`src/components/collapse-animation.ts`
- `src/components/streaming-render-isolation.test.tsx:1-11,16-25`
- `src/utils/reveal-duration.ts:4-8`
- `docs/superpowers/specs/2026-10-28-inplace-streaming-card-design.md`（定稿不跳契约）
- `CLAUDE.md`（KaTeX 懒加载 re-pin ~15px 教训；渲染隔离；调试纪律）