# Agent Note: 侧边面板对齐 v1 效果图（V3）

Status: implemented

## Problem

v1 概念效果图与真实渲染之间有三处结构性差距：

1. 效果图里活动栏在**窗口最右**，实际渲染里它在 chat 与 panel **之间**。原因是效果图照着 P0 之前的布局画的——那时 768–1280px 面板是浮层抽屉、活动栏是窗口最后一个 flex 项；P0 让面板常驻后，DOM 顺序（自第一个 side-panel 提交 `213798d3` 起就是 rail 在前）把它放到了面板左侧。
2. v1 把卡片边框全删了，效果图每张卡片下方有一条 hairline；实际只剩 16px gap + 大写小标题，页面"更空但更散"。
3. v2 把 Environment 换成了 chip 行（我方新增，不在效果图里），10px + `--bg-elev-2` 在浅色面板上几乎看不出胶囊，观感就是三行纯文本；效果图是带图标的 key/value 列表。

此外 Last turn 行没有效果图里的竖线与行内比例条、留白偏紧、meter 在低占比时填充只有 7px 几乎不可见。

## Decision

- **活动栏移到窗口最右。** `SidePanel.tsx` 里 `<nav className="side-rail">` 排到 `<aside className="side-panel">` 之后（DOM 顺序 = 视觉顺序，焦点顺序不与视觉顺序相反）。分隔线从 `.side-panel` 的 `border-left` 换成 `border-right`（跟着面板走，面板隐藏时活动栏干净）；拖拽把手从 `left: -3px` 改成 `left: 0`——面板成了 dock 的第一个子元素，跨出面板的部分会被 dock 的 `overflow: hidden` 裁掉。
- **卡片之间加回 hairline。** `.side-page-overview > .side-card + .side-card::before` 在 gap 中点画 1px `var(--border)`（`top: calc(var(--card-gap) / -2)`）；卡片本身仍然无框。
- **Environment 回退成 key/value 列表。** `dl.side-kv` + `EnvRow`（图标 + key 在左、值右对齐并用 `--mono`、行间 1px hairline）；`.side-chips` / `.side-chip*` 规则随之删除（无其他引用）。
- **Last turn 行补竖线与行内比例条。** `.side-list-row .side-diff` 加 `border-left` + `padding-left`；文件数 ≤ 12（`ROW_BAR_MAX_FILES`）时行内渲染比例条，长列表只有数字。
- **meter 最小可见宽度。** `.side-meter > span { min-width: 4px }`，0% 时不渲染填充（空窗口要读成空，而不是一条细线）。
- **留白放宽。** 概览页 padding `--space-3` → `--space-4`、卡片 gap `--space-4` → `--space-5`、列表行上下 padding `--space-1` → `--space-1-5`。
- **顺带修两处既有问题。**
  - `.side-body > .side-page-overview { animation: none }` 被后面的 `.side-body > .side-page` 运动规则覆盖（同特异性、声明更靠后），页面其实一直在整块淡入；补成 `.side-page.side-page-overview` 让"只让卡片入场"的意图真正生效。
  - Last turn 列表上限 60 行（`ROWS_SHOWN`）+ 卡片内滚动（`.side-list { max-height: 320px; overflow-y: auto }`）+ 滚动盒外的 `Show all N files` 页脚。400 行的 turn 之前每次开面板都要挂 400 个按钮。
- **放弃"给入场动画加 JS 兜底"。** 排查中发现 400 行会话在当前浏览器里入场动画一直 pending、面板整片空白（同一帧里连聊天区都没绘制）。用 `git stash` 对照验证这是 v1 就有的现象，且与 DOM 规模无关（裁到 60 行依旧 pending），属于该环境的渲染卡死。真实窗口里动画一帧内启动，不为它加定时器兜底。

## Alternatives considered

**用 CSS `order` 调换活动栏与面板。** 视觉等价，但 DOM 顺序与视觉顺序相反，Tab 焦点会先到最右的活动栏再回到面板；改 JSX 顺序更干净。

**分隔线挂在活动栏上（`border-left`）。** 面板隐藏时活动栏会留一条无对象的竖线；挂在面板上，隐藏面板后 dock 里只剩一条干净的栏。

**拖拽把手留在面板左边缘外侧（`left: -3px`）。** 面板变成 dock 第一个子元素后，跨出面板的 3px 会被 dock 的 `overflow: hidden` 裁掉，只剩 3px 可抓；改为完全落在面板内。

**Environment 保留 chip 行、只加大字号。** 10px + `--bg-elev-2` 在浅色面板上几乎看不出胶囊；效果图的 kv 列表还能让六个事实右对齐可比。

**给每行都加比例条。** 400 行 × 48px 比例条会把路径挤成省略号；限定 ≤ 12 行，长列表由卡片头部那一条比例条承担形状。

**把入场动画的 `opacity: 0` 起点改成 transform-only（内容永远可见）。** 能彻底消除"动画不启动就空白"，代价是所有人失去淡入；排查结论是动画不启动只在渲染卡死时出现，保留淡入。

## Consequences

- 得到：活动栏回到窗口最右（与效果图、用户原始截图一致）；卡片之间有分区细线；Environment 回到可扫读的 kv 列表；Last turn 行有竖线分隔、短列表有行内比例条；低占比 meter 可见；留白更接近效果图。
- 放弃：v2 的 chip 行（`.side-chips` / `.side-chip*` 删除）；行内比例条只在 ≤ 12 行时出现。
- 列表行更高（上下 padding 4px → 6px），长 turn 的滚动距离相应变长；Last turn 首次只渲染 60 行，其余在 `Show all` 之后。
- 新增测试：`OverviewPage.test.tsx` 覆盖 kv 行数、行内比例条阈值、长列表上限与 `Show all`、0% meter 不渲染填充。
