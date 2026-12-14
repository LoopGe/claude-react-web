# DSH 桌面端「关闭窗口、后台继续执行」机制调研

> 2026-12-14。对象：`D:\codes\deepseek-harness`（下称 **DSH**）的 Desktop 应用生命周期：
> 关闭窗口后进程、Host、会话与任务如何继续，以及真正退出时如何收尾。
>
> **版本与拉取记录**：调研前工作树干净，当前分支 `master`，HEAD 固定在
> **`841f76d3c51966375ebed9b25512ebce4ac02079`**（2026-11-28，merge PR #9462，
> release dsh 0.2.3-alpha.3）。未 pull、未 stash、未修改 DSH 工作树，也未运行其测试、构建或 UI。
> DSH 路径与行号均以该 commit 为准；文档与代码不一致时以代码为准。
>
> CRW 对照使用本仓当前工作树，只做静态阅读，未改动任何代码。

---

## 0. 一句话结论

**DSH 不是「后台服务」模式，而是把「关闭窗口」和「退出应用」拆成两个动作：关窗只 `hide()` 窗口，
Electron 主进程、Host、Session 和正在跑的任务全部继续；Windows 常驻一个托盘图标作为回到窗口的入口；
真正的退出必须走托盘 Quit / 菜单 Quit / ⌘Q，并在有运行中任务时弹原生确认框。**

没有设置项、没有「关闭时最小化到托盘」开关、关闭也不发系统通知。桌面端的行为对所有用户一致。

---

## 1. 行为矩阵

| 动作 | Windows | macOS | Linux |
|---|---|---|---|
| 点关闭 / Alt+F4 / 任务栏 Close | 隐藏窗口；**首次**隐藏前弹一次说明 | 隐藏窗口（全屏先退出全屏） | 隐藏窗口 |
| 回到窗口 | 托盘单击 / 托盘菜单 Open；再次启动 | Dock 图标；再次启动；`dsh://open` | 再次启动（单实例） |
| 真正退出 | 托盘菜单 Quit | ⌘Q / 应用菜单 Quit | 应用菜单 Quit |
| 系统关机 / 重启 / 注销 | `session-end` 跳过确认 | `powerMonitor 'shutdown'` 跳过确认 | 同 macOS |
| 托盘图标 | **全程常驻** | 无 | 无 |

关键点：关窗后**同一个渲染进程和同一个 document 都还在**，只是窗口不可见；再次显示时会话、草稿、
滚动位置原样保留（`apps/desktop/README.md:76`）。

---

## 2. 关窗 = hide 的具体实现

主窗口在创建时挂 `close` 监听（`apps/desktop/src/main.ts:1395-1411`）：

```ts
window.on('close', (event) => {
  if (quitting || shellInstallerOwnsQuit || sessionEnding) return
  event.preventDefault()
  if (updateDialog.isOpen) { updateDialog.focus(); return }
  const hide = (): void => {
    if (!quitting && !shellInstallerOwnsQuit && !sessionEnding && !window.isDestroyed())
      hideMainWindow(window)
  }
  if (backgroundNotice === undefined) hide()
  else backgroundNotice.close(hide)
})
```

要点：

- **`preventDefault()` 后只 `hide()`**，窗口对象、webContents、Host 子进程都不销毁。
- macOS 全屏下不能直接 hide（会留一块黑区），先 `leave-full-screen` 再 hide
  （`hideMainWindow`，`main.ts:1386-1393`）。
- 更新对话框正在显示时，关窗只把对话框提到前面，不隐藏主窗口（`main.ts:1405`）。
- `window-all-closed` 只在非 macOS 上 `app.quit()`（`main.ts:1582-1584`）。正常关窗被
  `preventDefault()` 拦住，所以这个事件只有窗口真的被销毁（真正退出）时才到。
- 关闭窗口**不发系统通知**（`README.md:78`）。

### 2.1 Windows 首次隐藏说明

Windows 用户第一次关窗时，会看到一次说明「任务会继续，可从系统托盘重新打开窗口」：

- 实现：`apps/desktop/src/background-notice.ts:18-58`。
- 对话框实际是 DSH 自己的样式化 overlay（`ordinaryMessageBox` → `updateDialog.show`，
  `main.ts:466-475`），不是原生 MessageBox。
- 确认后写标记文件 `<userData>/background-close-confirmed`；之后关窗直接 hide
  （`background-notice.ts:30-33`）。
- **取消 / Esc / 对话框失败都保持窗口可见，不写标记**（`background-notice.ts:38-57`）。
- 重复关窗请求会聚焦已打开的对话框，不叠加（`background-notice.ts:31`）。

---

## 3. 托盘（仅 Windows）

`apps/desktop/src/tray.ts:18-47` 的 `DesktopTray`：

- 创建即 `new Tray(nativeImage.createFromPath(iconPath))`，**全程存在**，不是只在隐藏时出现。
- 单击托盘 → `open()` → `focusPrimaryWindow()`。
- 右键菜单只有两项：`Open DeepSeek Harness` / `Quit DeepSeek Harness`，随 shell locale 重建。
- 退出确认后 `dispose()`，不留死图标。

创建位置与平台条件（`main.ts:1318-1324`）：

```ts
const trayIconPath = development
  ? join(app.getAppPath(), 'resources', 'tray-windows.ico')
  : join(process.resourcesPath, 'tray.ico')
if (process.platform === 'win32') {
  try {
    tray = new DesktopTray({ ... })
  } catch (error) { console.warn('desktop tray: unavailable', error) }
}
```

- macOS **不提供**菜单栏图标；回到窗口靠 Dock、再次启动或 `dsh://open`。
- 托盘创建失败只打 warning，仍然 hide；再次启动应用会通过单实例锁把隐藏窗口拉出来
  （`main.ts:1318-1319` 注释）。

---

## 4. 再次启动 / 单实例

`apps/desktop/src/single-instance.ts:17-25`：

```ts
if (!application.requestSingleInstanceLock()) {
  application.quit()
  return false
}
application.on('second-instance', focusOwner)
```

- 第二个实例直接退出，第一个实例收到 `second-instance` 后 `focusPrimaryWindow()`。
- `focusPrimaryWindow` 会 `restore()` / `show()` / `focus()` 已有窗口；窗口被销毁时才重建
  （`main.ts:1557-1578`）。
- macOS `app.on('activate')` 在无可见窗口时同样调用 `focusPrimaryWindow()`
  （`main.ts:1579-1581`）。
- macOS 额外注册 `dsh://open` 协议，`open-url` 直接聚焦主窗口（`main.ts:1574-1577`）。

---

## 5. 真正退出的确认

### 5.1 所有退出入口都经过 `before-quit`

DSH 的 `before-quit`（`main.ts:1609-1631`）先 `preventDefault()`，再决定是否弹确认；
确认通过后进入 `finishQuit()`（`main.ts:1586-1608`）：

- 设置 `quitting = true`；
- 销毁托盘、关闭更新对话框、停掉更新调度；
- 隐藏 welcome/main 窗口；
- `backend.close()` 关闭 Host，并 drain operation journal；
- 最后 `app.quit()`，此时 close 监听因为 `quitting` 为 true 而放行。

### 5.2 「有任务在跑吗」由 Host 回答

DSH 的 Host 是独立子进程，桌面端通过私有 IPC 问它（`apps/desktop/src/host-process.ts:66-77,358-361`）：

```ts
interface DesktopQuitInspection {
  readonly activeTasks: boolean
  readonly scheduledTasks: boolean
}
```

「active」的判定（`README.md:80,292`）：

- 正在运行的 agent（含子 agent、权限审批等待）；
- 已排队但未发送的用户消息；
- running / stopping 的 job；
- 已武装的定时提醒（`scheduledTasks`）；
- **只有 API 请求不算**。

### 5.3 确认文案与交互

`apps/desktop/src/quit-confirmation.ts:15-35` 的 `resolveDesktopQuitPrompt` 三选一：

| Host 回答 | 文案 key |
|---|---|
| `activeTasks && scheduledTasks` | `quitActiveAndScheduledTasks` |
| 只有 `activeTasks` | `quitActiveTasks` |
| 只有 `scheduledTasks` | `quitScheduledTasks` |
| 都没有 | 不弹框，直接退出 |
| 检查失败 / 超过 2 秒 | 当作 `activeTasks`（保守） |

原生 `dialog.showMessageBox`（`quit-confirmation.ts:66-95`）：

- 标题「退出 DeepSeek Harness？」，按钮 Quit / Cancel，Quit 默认；
- Windows 显示应用图标，macOS 用系统警告样式；
- 对话框没有 owner window，隐藏的窗口保持隐藏；
- 确认期间再次请求退出只聚焦现有框，不叠加；
- 批准后不再重新检查；检查期间任务开始/结束不改变文案。

### 5.4 跳过确认的情况

- Windows `window 'session-end'`：系统关机/重启/注销（`main.ts:1412-1415`）；
- macOS/Linux `powerMonitor.on('shutdown')`（`main.ts:1585`）；
- 安装器已经拥有退出流程（`shellInstallerOwnsQuit`，`main.ts:1610-1621`）；
- 强制更新/安装重启已有自己的确认（`README.md:84`）。

---

## 6. DSH 的边界与取舍

- **没有设置项**：不存在「关窗退出 / 关窗驻留」开关，所有平台统一 hide。
- **macOS 无菜单栏图标**：回到窗口靠 Dock / 再启动 / URL scheme。
- **Linux 无托盘**：hide 后靠再次启动（单实例）拉回；DSH README 没有承诺 Linux 托盘。
- **关闭期间定时任务不运行**：`quitScheduledTasks` 文案明确说明（`README.md:80`）。
- **欢迎窗口例外**：workspace 打开前关闭欢迎窗口，Windows 直接退出，macOS 留在 Dock 无窗口
  （`README.md:76`）。
- **更新重启**：安装器拥有退出时跳过普通确认；下载完成后的 Install & Restart 另有确认。
- **托盘失败不阻塞关窗**：仍 hide，再次启动可回（单实例兜底）。

---

## 7. CRW 现状对照

### 7.1 生命周期

| 方面 | CRW 当前 | 证据 |
|---|---|---|
| 关窗 | 没有 `close` 拦截，窗口直接销毁 | `desktop/main.ts:122-167` 只建窗，无 close 监听 |
| 全部窗口关闭 | **所有平台** `app.quit()` | `desktop/main.ts:325-329` |
| 退出 | `before-quit` → `ctx.shutdown()` → `app.exit(0)` | `desktop/main.ts:331-340` |
| 托盘 | 无 | `desktop/` 无 Tray |
| 单实例 | 无 | 无 `requestSingleInstanceLock` |
| 再次激活 | 只在零窗口时重建 | `desktop/main.ts:312-314` |
| Windows ☰ Close | `win.close()` → 直接退出 | `desktop/window-controls.ts:48-49`；`shared/desktop-menu.ts:263` |
| macOS 全屏 | 无 hide 逻辑 | — |

### 7.2 为什么 hide 就能继续跑

与 DSH 不同，CRW 的 Host **就在 Electron 主进程里**：`desktop/main.ts:286`
`createServerContext(...)` 构建 SessionManager、Hono app；渲染进程通过 MessageChannel 拿到
`SessionConnection`（`desktop/main.ts:169-215`）。窗口 hide 不会销毁渲染进程，也不会断 MessagePort，
所以 pump、任务、终端、App Plugin 后台 watcher 都会继续。

真正的退出才走 `shutdown()`：`server/session-manager.ts:12006-12038` 会 unload 会话（不 terminate，
保留下次 resume），并给 pump 最多 5 秒收尾。也就是说**现在关窗是「优雅退出但进程结束」，
不是「继续执行」**。

### 7.3 「有没有任务在跑」的现成判定

- 核心谓词：`(s.pendingTurns > 0 || s.turnActive === true)`（`server/session-manager.ts:4445`）。
- 权限等待：`s.pending.size`（`session-manager.ts:12309` 的 `pendingPermissionCount`）。
- 排队消息：`countQueuedUserTurns(s.history)`。
- `debugSessions()`（`session-manager.ts:7048-7062`）已经把这些事实汇总出来，但它是 dev-only
  `appdebug` 接口；桌面主进程可以直接访问 `ctx.sessionManager`，实现时建议加一个正式的
  `inspectQuit()` / `hasInterruptibleWork()`，而不是复用 debug 面。

### 7.4 打包与更新

- `desktop/electron-builder.yml` 的 `files` 只含 `dist/**`，没有 `extraResources`；
  `desktop/build/icon.ico` 是 16/24/32/48/64/128/256 多尺寸（`desktop/icons.mjs:24-26`），
  可直接作为托盘图标，但需要明确打包到 `resources/`。
- `desktop/updater.ts:57` `autoUpdater.autoInstallOnAppQuit = true`，
  `desktop/updater.ts:91-95` 调 `autoUpdater.quitAndInstall()`。加入退出确认后，
  **更新安装/重启必须绕过确认**，否则会在无人值守的更新流程里弹框。

---

## 8. 推荐方案（分阶段，DSH parity）

### P1：关窗驻留 + 单实例 + Windows 托盘

1. `desktop/main.ts` 加 `requestSingleInstanceLock()`：
   - 拿不到锁直接 `app.quit()`；
   - `second-instance` → 显示/聚焦现有窗口。
2. 主窗口加 `close` 监听：
   - `quitting` / `sessionEnding` 时放行；
   - 否则 `event.preventDefault()` + `hide()`；
   - macOS 全屏先退出全屏（照抄 DSH 的 `hideMainWindow`）。
3. `activate`：有隐藏窗口就 `show()/focus()`，只在真的没有窗口时 `buildWindow()`。
4. Windows 托盘：
   - 全程常驻；单击 `show()/focus()`；菜单「打开 / 退出」；
   - 退出走 `app.quit()`，由 `before-quit` 统一收尾；
   - 图标复用 `desktop/build/icon.ico`，electron-builder 加 `extraResources` 复制成
     `resources/tray.ico`；开发态用仓库路径回退。
5. Windows ☰ 菜单建议加显式「退出」项（`shared/desktop-menu.ts` + `DesktopWindowAction`
   增加 `'quit'` 或复用菜单 command），否则关窗后只剩托盘可退出。

### P2：Windows 首次关窗说明

- 原生 `dialog.showMessageBox`（不必复制 DSH 的 overlay）。
- 文案：正在运行的任务不会中断，可从系统托盘重新打开窗口。
- 标记：`<app.getPath('userData')>/background-close-confirmed`。
- 取消 / Esc / 对话框失败：保持窗口可见，不写标记。
- 文案走现有 i18n 字典（en/zh，`shared/i18n/dictionaries/*/common.ts`），
  locale 复用 `menuLocale` / `DESKTOP_MENU_LOCALE_CHANNEL`。

### P3：安全退出确认

- `SessionManager` 增加 `inspectQuit(): { activeTasks: boolean }`：
  `pendingTurns > 0 || turnActive || pending.size > 0 || queueDepth > 0`。
- `before-quit`：
  - `quitting` 为 true 直接放行；
  - 否则 `preventDefault()`；
  - 无活动任务 → 直接 `shutdown()`；
  - 有活动任务 → 原生框「退出将中断正在运行的任务」，Quit / Cancel；
  - 批准后置 `quitting = true` 再走现有 `shutdown()`。
- 跳过确认：OS shutdown（Windows `session-end`、macOS/Linux `powerMonitor 'shutdown'`）、
  更新 `quitAndInstall`、启动失败/fatal 路径。
- 对话框期间的重复退出请求合并。

### P4：测试与文档

- 抽出纯函数测试：`resolveQuitPrompt(inspection)`、首次隐藏标记判定、`shouldHideOnClose(flags)`。
- `desktop/quit-confirmation.test.ts` / `desktop/background-notice.test.ts`（不启动 Electron）。
- 更新 `.agents/docs/`（当前没有 desktop 文档；建议新增 `desktop.md` 或在
  `tooling-build-logging.md` 增一节）并写一条 decision note。

---

## 9. 风险与取舍

1. **可发现性**：Windows 关窗后任务栏图标消失，托盘是唯一入口；首次说明不能省。
2. **托盘创建失败**：DSH 选择仍然 hide + 再启动兜底。CRW 也可以这样，但需要单实例先落地；
   否则第二个实例会抢同一个 state dir。若想更保守，可在托盘失败时保持「关窗即退出」。
3. **系统关机**：必须跳过退出确认；DSH 仍会短暂 `preventDefault()` 以完成 Host 关闭（本实现同款），所以超长的 store flush 仍可能拖慢关机。
4. **更新重启**：必须绕过确认；否则 `autoInstallOnAppQuit` 与 `quitAndInstall` 会卡在对话框。
5. **用户预期**：进程常驻、内存/CPU 不释放；关闭后没有系统通知。DSH 用首次说明处理，
   不需要额外设置项。
6. **隐藏窗口的渲染进程崩溃**：现有 `render-process-gone` 处理没有「窗口隐藏时怎么办」的分支，
   实现时要决定是显示错误还是重建。
7. **多窗口**：CRW 当前单窗口，close 监听可以直接挂在唯一窗口；未来多窗口需要 per-window 处理。

---

## 10. 决策（2026-12-14 已确认）

1. 关窗行为：**始终 hide**，不提供设置开关。
2. 平台范围：仅 Windows 加托盘（DSH parity）；macOS 用 Dock/再次启动，Linux 用再次启动。
3. Windows ☰ **增加**显式「退出」（File 组，Windows-only）。
4. 首次说明用原生 MessageBox（实现小；不复制 DSH 的样式化 overlay）。

---

## 11. 落地记录（2026-12-14）

实现与本调研的 DSH 机制对齐：

- `desktop/main.ts`：单实例锁；close 拦截为 `hide()`；`showPrimaryWindow()` 统一托盘/Dock/第二次启动的恢复路径；Windows 托盘与首次关窗说明；退出状态机（`quitting` / `shutdownReady` 防二次 quit）；macOS 全屏先退出全屏；Windows `session-end`、macOS/Linux `powerMonitor 'shutdown'` 跳过确认；`app.quit()` 取代 `app.exit(0)` 以保留 electron-updater 的 install-on-quit。
- `desktop/tray.ts` / `desktop/background-notice.ts` / `desktop/quit-confirmation.ts`：托盘、一次性说明、退出判定纯函数。
- `server/session-quit.ts` + `SessionManager.inspectQuit()`：除 `pendingTurns`/`turnActive` 外，还检查权限等待、provider 队列、clear、handoff 和**后台工作**（复用 `backgroundWorkCount()`：后台 shell/workflow/subagent，排除前台、ambient、skipTranscript）。第一版方案漏掉后台任务，review 时补上。
- `shared/desktop-menu.ts`：File → Quit（Windows-only，`window` action `quit`）；`shared/desktop-bridge.ts` 增加该 action；`desktop/window-controls.ts` 直接 `app.quit()`。
- `desktop/updater.ts`：`quitAndInstall()` 前触发一次性绕过，避免更新重启叠任务确认。
- `desktop/electron-builder.yml`：`extraResources` 把 `desktop/build/icon.ico` 复制到 `resources/tray.ico`。

单测覆盖：`desktop/background-notice.test.ts`、`desktop/quit-confirmation.test.ts`、`server/session-quit.test.ts`、`shared/desktop-menu.test.ts`、`desktop/updater.test.ts` 的绕过顺序断言。