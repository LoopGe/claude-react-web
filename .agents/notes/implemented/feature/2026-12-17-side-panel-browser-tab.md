# Agent Note: Side-panel browser tab (dual carrier)

Status: implemented

## Problem

用户想在会话旁浏览网页（预览 dev server、读文档、点开聊天里的链接），不离开
应用。Web 端被两堵墙挡住：跨域 iframe 读不到浏览器历史，所以前进/后退无从而来；
X-Frame-Options/CSP 可以整体拒绝嵌入。桌面端如果也只用 iframe，就白白放弃了
Electron 的真浏览器能力（原生历史、真实标题、无嵌入限制）。DSH 的
`ui-sidebar-browser` 是已调研的成熟先例：同一套 chrome 下 Web 走沙箱 iframe、
桌面走 `<webview>`，主进程持 lease/partition 隔离。功能必须纯用户侧——浏览内容
不进模型上下文、不注册任何工具。

## Decision

**资源协议**：`crw-resource://browser/<sessionId>/<uid>`（`shared/resource-address.ts`）。
uid 随机且**地址终身不变**——浏览中的 URL 是 tab 状态，不是身份；多 tab 并存天然
成立。`LOCAL_RESOURCE_KINDS` 收 `browser`（无 provider 流）；`onTabClosed` 钩子清理
每 tab 的持久化记录与标题。建在[侧栏单会话架构](../architecture/2026-12-07-single-session-group-with-side-panel.md)
的 tab store/slot 模型之上，未取代它。

**载体分层**（`src/side-panel/browser/`）：`BrowserChrome`（纯展示：工具栏/地址栏/
恢复卡/空态）之下是两个容器——`IframeBrowserBody`（应用自管历史 + revision 状态机，
`BrowserNavigation` ≤100 条，第二次同 revision load = unknown = 页面跳到了不可读
地址，此时禁前进/后退/外部打开，刷新回最后受控地址）与 `WebviewBrowserBody`
（纯逻辑在 `webview-frame.ts`：惰性 acquire、pending load、Chromium 原生历史观测、
首文档 `clearHistory` 一次、committed URL 才写 checkpoint、迟到 `page-title-updated`
刷新芯片标题、dropped-guest 自动重建、dispose 等待在途 release）。载体选择点唯一：
`host-capabilities.ts` 的 `desktopBrowserSurface()`（preload 的 `browser` 面存在即桌面）。

**保活**：dock 对每个打开的浏览器 tab 常驻渲染（hidden 而非卸载，仿
`side-page-slot` 语义）——页面必须经得起切 tab、折叠面板。这是对"其他资源 tab
按切换 remount"规则的有意偏离：每次切换重载页面会让功能不可用。切 Session 时
body 卸载（页面死亡，回来显示恢复卡）——与 Chat LRU 语义一致的诚实取舍。

**持久化**：`crw.browser-tabs.v1` 按 tabId 存 iframe 的完整历史栈或 webview 的
address checkpoint。**恢复卡永不自动加载**：重启/重进显示标题+URL+显式 Restore
按钮；显式 open-tab 地址（导航 params，如弹窗转 tab）是唯一的即刻加载路径。

**桌面隔离**（`desktop/browser-guests.ts`，移植 DSH）：renderer IPC
`acquire(workspace)` → 主进程发 `{lease, partition}`；webview 初始
`src="about:blank#<lease>"`，`will-attach-webview` 核验 lease/partition 配对并
强制覆盖全部安全 preferences（sandbox、contextIsolation、无 nodeIntegration、
禁嵌套 webview、禁对话框、devTools 仅未打包时）。partition 按 `cwd:<path>` 共享、
**进程生命周期内不持久**（cookie 随应用死）；权限/设备/屏幕共享/下载全拒；导航
白名单 http/https 且无内嵌凭证；弹窗一律 deny 后经 `crw:browser-open-requested`
转成新浏览器 tab。桌面不 block 回环地址——应用自身 origin 是 crw://（协议白名单
已不可达），localhost 正是 dev-server 预览场景。

**guest 快捷键转发**：焦点在 webview 内时按键被吞，主进程在 guest 的
`before-input-event` 拦截固定清单（`DESKTOP_BROWSER_GUEST_SHORTCUTS`：mod+alt+n、
mod+alt+b、mod+alt+t、mod+k、ctrl+`）→ preventDefault → IPC 推 combo → renderer
合成 keydown 走 `useKeyboardShortcuts`。匹配镜像 dispatcher 的 mod 语义（任一主键
折叠、平台固定 ctrl 保持字面），平台无关。Escape 留给页面。刻意不做 DSH 的全量
键盘子系统；清单有跨侧同步测试锚定到注册处。

**入口**：`+` 菜单浏览器项（每次新 tab）+ `mod+alt+n`（`src/app/browser-shortcut.ts`，
mod+alt+b 已被面板切换占用）+ palette 动作 + 聊天里的 http(s) 外链普通点击。

**聊天外链**：消息列表的 `ResourceLinkProvider` 开启 `openExternalLinksInBrowser`，
`MarkdownLink` 在侧栏 dock 已挂载（宽视口）且 `parseBrowserAddress` 接受该 http(s) URL 时，
把普通点击（无修饰键）用 `newBrowserTabAddress(sessionId)` + `{ params: { url } }` 开成
侧栏 browser tab（复用恢复卡规则里的显式 open-tab 即刻加载路径）；外链浏览器上下文独立于
文件链接的 `baseDir`，所以没有 cwd 的会话也能打开。文件预览里的 Markdown 不开启该选项；
窄视口（dock 未挂载）、带凭据/应用自身源链接、无上下文渲染仍是普通 `_blank`。
Ctrl/Cmd/Shift/Alt 与中键点击保留 `target="_blank"`：Web 端走浏览器新标签页，桌面端由
主窗口的 `setWindowOpenHandler` → `shell.openExternal` 交给系统浏览器
（`desktop/window-controls.ts` 的 `attachExternalLinkPolicy` 同时挡掉主窗口的
`will-navigate`，不再生成原生 `BrowserWindow`；主窗口与 guest 共用
`desktop/browser-url.ts` 的 http(s)+无凭据策略）。

## Alternatives considered

- **单 iframe 载体（桌面也用 iframe）**：实现减半，但桌面端永远拿不到原生历史、
  真实标题，也躲不开 X-Frame-Options——桌面壳的存在意义被浪费。双载体 + 共享
  chrome 的分层成本主要在 `webview-frame.ts` 一个文件，值得。
- **WebContentsView 替代 `<webview>`**：Electron 官方推荐方向，但要手动跟踪 dock
  几何（我们的面板可调宽/可折叠），复杂度不成比例。`<webview>` 弃用但无移除计划，
  迁移点集中在 `webview-frame.ts` 的 `mount()`；记债等 Electron 给时间表。
- **每 URL 一个 tab 身份（地址随导航变化）**：违背 tab store 的身份语义（导航
  不应改变 tab），且前进后退会制造 tab 风暴。uid 身份 + URL 状态是 DSH 同款。
- **恢复时自动加载上次页面**：重启即弹网络请求 + 可能触发登录态操作，与资源面板
  "持久化布局但不自动弹内容"的既有惯例冲突。显式 Restore 一步换确定性。
- **DSH 式全量 guest 键盘子系统**：DSH 的快捷键体系在主进程所以其拦截层厚；我们
  的在 renderer，搬整套等于体系搬家。固定清单 + 合成 keydown 覆盖核心场景，裁剪
  面小且有同步测试防漂移。
- **桌面 partition 持久化（`persist:` 前缀）**：cookie 跨重启存活意味着登录态
  落盘且不可见地长期存在。v1 选进程生命周期（DSH 同款），未来要做是纯增量。

## Consequences

- **Web 的嵌入限制无解**：X-Frame-Options 拒绝、mixed content、被浏览器隐藏的加载
  失败都是平台边界。逃生口是"在系统浏览器打开"按钮；限制写进 UI 提示（unknown 态、
  瞬时失败条）。
- **切 Session 页面不保活**：恢复卡兜底，不做跨 Session 的 iframe/webview 池。
- **桌面 `<webview>` 是弃用 API**：迁移债集中在 `mount()` 一处。
- **不做**：模型侧 browser-use（另一套系统）、下载管理（桌面一律拒）、DevTools
  内嵌、书签、多窗口、聊天外链的独立设置项（默认普通点击进内置浏览器，修饰键走系统
  浏览器）。
- **弹窗转 tab 仅桌面**：Web iframe 的 allow-popups 沙箱逸出保留 opener（浏览器平台
  行为），不假装能拦。
- **验证**：`desktop/browser-guests.test.ts`（lease/隔离策略全分支，mock electron）、
  `desktop/window-controls.test.ts`（主窗口外链策略与 IPC）、`desktop/browser-url.test.ts`
  （主窗口与 guest 共用的外链 URL 策略）、`webview-frame.test.ts`（假桥 + 假元素驱动全生命周期）、`BrowserBody.test.tsx`
  （chrome 交互 + 载体选择）、`Markdown.links.test.tsx`（聊天外链普通/修饰键/中键/无上下文）、
  SidePanel 集成测试（保活/恢复卡/标题芯片）；DSH 参考
  语义的每一处偏离（无 host block、迟到标题刷新、dispose 等待）都在上述测试里固定。
