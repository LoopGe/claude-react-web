# DSH 插件管理：分组与行组织调研

> 2026-12-03。只读调研 `D:\codes\deepseek-harness`，用于 Plugin Center UI 重构。
> 结论先行：**DSH 不按业务域分组**（没有“Git / 搜索 / 记忆 / UI”这类
> category）。它按 **ownership + 生命周期 + 策展名单** 分组；管理单元是
> **bundle**，bundle 内部再按 **plugin rows** 展开。

## 1. 管理单元：bundle，不是单个插件

DSH Web 的 Plugins 页面管理 profile 的 bundles。一个 bundle 可以声明多行
插件；页面上的总开关是 **bundle 级**，进入详情页后才有 **row 级**开关。

证据：

- `packages/client/ui-plugin-manager/src/client/PluginManagerPage.tsx`
  - `PackageCard` / `EnableSwitch`：卡片上的 `Switch` 绑定 `pkg.enabled`；
  - `RowsSection` / `RowSwitch`：详情页的每一行绑定 `row.enabled`；
  - `partsSummary`：一行摘要统计 rows 的 total / running / off / failed。
- `packages/boot/plugin-manager/README.md`：`listBundles` 返回 bundle 及其
  plugin rows，含 `meta`、`official`、`optional`、`availability`、
  `installed`、`enabled`、`update`、平台兼容、错误。
- `packages/util/official-bundles/src/bundles.ts`：`PROFILE_TEMPLATES` 是
  bundle 层列表；`OPTIONAL_BUNDLES` / `ON_DEMAND_BUNDLES` /
  `CONNECTOR_BUNDLES` 也都是 bundle 名。

对我们的含义：CRW 的一个 app plugin 已经承担了“bundle”的角色——它自己
声明 service、client、commands、panels、toolServers 等贡献。因此不需要为了
模仿 DSH 再造一层 bundle；一个 app plugin 就是列表卡片，插件内部的贡献就是
详情页的“组件/行”。

## 2. Installed 页的四段分组

`PluginManagerPage` 的 Installed 页按以下顺序渲染：

| 分组 | 代码 id | 内容 | 判定 |
| --- | --- | --- | --- |
| 内置插件配置 | `basic` | 官方插件的配置入口（`ledger.items`） | 由官方插件注册的 `plugins.item` |
| 实验性插件 | `extensions` | 主列表上的官方可选 bundle | `official && pinnedToMainList` |
| 已安装插件 | `bundles` | 非官方 bundle | `!pkg.official` |
| 更多 | `more` | 被主列表暂缓的官方可选 bundle | `MORE_BUNDLES`，且未被 profile 启用 |

关键代码：

```ts
const mine = listed.filter(pkg => !pkg.official)
const official = listed.filter(pkg => pkg.official)
const ordered = orderOptionalBundles(official)
const pinned = new Set(official.filter(pinnedToMainList).map(pkg => pkg.name))
const extensions = ordered.filter(pkg => pinned.has(pkg.name))
...
renderGroup('basic', t('basicTitle'), basicCards)
renderGroup('extensions', t('extensionsTitle'), extensions.map(packageCard))
renderGroup('bundles', t('bundlesTitle'), mine.map(packageCard))
```

其中 `pinnedToMainList(pkg)` 是：

```ts
return !MORE_BUNDLES.includes(pkg.name) || pkg.enabled
```

也就是说：**分组不是从 manifest 的“类别”字段读出来的**，而是由安装侧维护
的名单（`EXTENSION_BUNDLES`、`MORE_BUNDLES`、`HIDDEN_BUNDLES`、
`DESKTOP_ONLY_BUNDLES`）和运行时状态共同决定。

## 3. 没有业务域分组

调研范围内没有发现按业务域分组的设计：

- `PackageView` 上用于列表/详情的字段是 `official`、`optional`、`installed`、
  `enabled`、`availability`、`update`、`error`、`rows` 等，没有 `category` /
  `domain` / `group` 字段。
- `official-bundles` 里只有按“随安装提供 / 可选 / 按需 / 连接器 / 已退役”
  划分的名单，没有按功能域划分。
- `ui-plugin-manager` 的 locale 里没有“Git / 搜索 / 记忆 / 工具”这类分组标题；
  只有 `basicTitle`、`extensionsTitle`、`bundlesTitle`、`moreTitle`。
- `packages/client/ui-plugin-settings` 一类的旧 inventory 页面也未形成业务域
  分组；当前主线以 `ui-plugin-manager` 为准。

因此，如果 CRW 的 Plugin Center 按“Git / 工具 / UI / 记忆”分组，那是我们
自己的新设计，不是 DSH 的既有模式。以本轮“参考 DSH、不要自创”的约束，
**不建议引入业务域分组**。

## 4. 行（row）的组织方式

DSH 的详情页把 bundle 的 rows 作为“组件”列表：

- 每行：图标、标题（可点开配置）、描述、`rowId`、`moduleName`；
- 状态：`StateDot` + 文案（等待依赖 / 加载中 / 运行中 / 异常 / 卸载中 /
  已关闭）；
- 开关：仅当 bundle 开启时显示；没有 live entry 或 Host 不允许 profile
  patch 时锁定，并给出原因；
- 超过 10 行出现过滤框，匹配 row id、module name、所有语言的标题/描述；
- 行级错误就地显示在行下方，不弹全局错误。

对我们的含义：CRW 的插件详情可以把“contributions + tool servers + 权限 +
配置”组织成同样的“组件”列表；tool server 就是其中一类行，不需要另起一套
完全不同的视觉语言。

## 5. 状态标签与其他设计

DSH 的卡片/详情用 `Tag`（共享组件）表达状态，不在每处自绘 badge：

- `Experimental`：来自 `EXPERIMENTAL_BUNDLES` 名单；
- `Not running`：bundle 已选但 Host 报错，且所有 rows 都没有 live entry；
- `Problem`：有错误，或已启用但有 row `failed`；
- `Update available`：安装来源有更新；
- `Missing files` / `Not installed`：文件不可用；
- 开关忙碌时旁边显示进度点，并保留状态播报区域。

此外还有：

- `PROTECTED_PLUGINS`：管理自身依赖的插件，禁止停用/移除；
- `HIDDEN_BUNDLES`：不在页面出现，但 Host 可用性和激活不变；
- `DESKTOP_ONLY_BUNDLES`：只在 Desktop 渲染器出现；
- `listedByDefault: false`：默认不出现在列表，除非已启用/已安装/有 row 在跑；
- bundle 详情页有“来源 / 版本 / 文档 / 组件 / 配置”分区；
- Installed / Discover 两个 tab；Discover 负责安装前的检查与信任提示；
- 安装流程是 inspect-first + 安装日志 + 失败回滚 + “Enable now”；
- 页面滚动时头部收缩，列表保持同一滚动容器；窄屏 20px inset。

注意：DSH 的安装流程会跑 pnpm、需要脚本审批；CRW 已决定 **prebuilt-only**，
不执行安装期构建。这一条不能照搬。

## 6. 可借鉴 / 不借鉴

**借鉴：**

1. 列表卡片 + 详情页的两级结构，而不是把所有配置塞进列表行内展开；
2. bundle 级总开关 + 组件/行级开关的两级启停；
3. `StatusBadge` 式的共享状态标签，不在业务组件里自绘 badge；
4. 按 ownership 分组：内置（bundled）/ 已安装（third-party）；
5. 详情页的“组件 / 权限 / 配置 / 来源”分区；
6. 行数多时提供过滤，错误就地展示；
7. 开关忙碌态、锁定原因、空态与失败态都要有明确文案。

**不借鉴：**

1. 业务域分组（DSH 没有，且需要新 manifest 字段）；
2. pnpm 安装/构建/脚本审批链路（CRW 是 prebuilt-only）；
3. DSH 的 sidebar shell 本身（CRW 的左侧栏是 session 列表，不是全局导航）；
4. 直接复制 DSH 的 CSS/token；只复制信息架构与交互语义，视觉落回 CRW
   现有 `settings-group`、`StatusBadge`、`Switch`、`btn` 组件。

## 7. 对 CRW Plugin Center 的直接结论

- **分组只做两组**：`Bundled`（随应用提供，可停用不可移除）与
  `Installed`（第三方，可停用可移除）。不新增“实验性/更多/业务域”。
- **一个 app plugin = 一张卡片 = 一个详情页**；详情页内再列
  contributions / tool servers / permissions / configuration。
- **卡片开关 = 插件级启用**；详情页不新增第二套“组件开关”，除非未来
  manifest 真的支持单贡献启停。当前不做。
- **Tool servers 既是插件详情的一节，也可保留一个全局诊断 tab**；两处共用
  同一份 registry 数据和同一套 `StatusBadge` 语义。
- **入口不学 DSH 的 sidebar**：CRW 没有全局 sidebar 导航，硬造一个会与
  session 列表冲突。用标题栏的 Plugins 入口打开全页，Settings 中不再保留
  任何插件入口。
