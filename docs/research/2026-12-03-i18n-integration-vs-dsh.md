# 接入 i18n 的方案调研，与 DSH 对照

> 2026-12-03。对象：**CRW**（`D:\codes\claude-react-web`，HEAD `17392a57`，`main`，工作树有他人
> 未提交改动，本文未改任何源码）与 **DSH**（`D:\codes\deepseek-harness`，HEAD `841f76d3c5`，
> 2026-11-28，`master`，工作树干净）。
>
> 方法：只读静态源码、设计文档与门禁脚本，未运行构建或测试，未对任何一侧写入代码。CRW 结论给
> `文件:行`；DSH 结论标 **CONFIRMED**（源码/文档直接写明）或 **INFERRED**（由机制推出）。
> 本文只新增本文件。
>
> **一句话**：CRW 现在是"零 i18n"——文案直接长在 JSX、属性和域模块里，粗估 2 千条量级；DSH 的
> 做法不是引一个 i18n 库，而是把**字典所有权**收进一个插件（`packages/client/locale`），再用
> **AST 门禁**禁止 UI 源码自己藏文案。CRW 值得照搬的是这套"所有权 + 门禁 + 基线棘轮"，不值得
> 照搬的是它的 cordis 插件骨架、zh 优先的 key 方向，和一次铺 8 种语言。

---

## 0. 结论先行

1. **CRW 的问题不是"缺一个库"，而是"没有文案所有权"**。同一个产品词现在有 5 种落点：JSX 内联
   （`src/components/SettingsPanel.tsx:1052` 的 `aria-label="Session settings"`）、copy 属性
   （`:1092` `title="Provider"`）、域模块常量（`src/utils/provider-display.ts:5-24`、
   `shared/permission-modes.ts:42-57`、`src/setup-required.ts:23`）、服务端错误串
   （`server/errors.ts:16` 的 `{ error: message }`，548 处 `new HttpError`）、清单/菜单
   （`plugins/translator/crw-plugin.json:4-6`、`shared/desktop-menu.ts` 39 个 `label`）。
   不先定"谁拥有文案"，装任何库都会变成同一句话散在四五处。
2. **建议自建运行时，不引 i18next/react-intl**。DSH 也就是一个 ~200 行的小运行时（snapshot +
   revision + 命名空间注册 + fallback 链 + `{name}` 占位），我们照结构做，零新依赖，不吃包体，
   也不和现有 `useSyncExternalStore` 习惯打架（`src/hooks/useTheme.ts`、45 处
   `useSyncExternalStore` 已是既有范式）。
3. **语言偏好必须放 Host（`config.json` 的 GlobalPrefs），不能只放 localStorage**。CRW 天生多端：
   桌面窗口 + 手机扫码（`ShareTab` 的 `qrcode`）。DSH 把 preference 放 Host settings 正是为了
   "同一 home 的每个浏览器读到同一选择"（**CONFIRMED**，`packages/client/locale/README.md:12`）。
   只放 localStorage 会让手机和桌面各说各的语言。
4. **迁移用"基线棘轮"，不要大爆炸**：先落地运行时 + 一条 AST 门禁（只拦**新增**硬编码文案），
   然后按界面面积分 5 个阶段收口。第一批必须是 `en` 身份字典——英文值逐字节等于现有文案，
   渲染结果不变，因此 **1003 个测试文件里的 2065 条文案断言不用改**；中文翻译放在英文抽离
   之后单独一轮。
5. **范围只到 GUI**。服务端 / CLI / 日志保持英文，548 处 `HttpError` 走"结构化 `code` + 客户端
   字典"的渐进路线（`ApiError` 已经支持 `{ error: { code, message } }`，
   `src/transport/types.ts:12-18`）；模型输出、工具返回、会话内容永远不翻译——DSH 也把"翻译
   思维链"做成独立的 experimental 插件（`packages/experimental/client-ui-cot-translation`），
   不混进 locale 轴。

---

## 1. 现状：CRW 是一张没有 i18n 的盘面

### 1.1 硬数据（本次实测）

| 指标 | 值 | 说明 |
|---|---|---|
| `package.json` 依赖里的 i18n 库 | **0** | 无 i18next / react-intl / lingui / formatjs |
| `src` 下的 `.tsx`（非测试） | 249 | `src` 全量 ts/tsx 1124 个（含测试与 node_modules 内文件） |
| 含 CJK 的 `src` 源文件 | **18** | 基本是中文注释，说明 UI 文案是纯英文硬编码 |
| copy 属性字面量 | 518 | `placeholder=` / `aria-label=` / `title=` / `label=` / `alt=` / `description=` 等 |
| 疑似 JSX 文本节点 | ~850 | 正则粗测，口径见下 |
| 测试里的文案/角色查询 | 2065 | `getByText` / `getByLabelText` / `getByRole(...)` 等，横跨 1003 个测试文件 |
| `Intl` / `toLocale*` 调用 | 14 | 日期数字格式化几乎全靠隐式默认 locale |
| `document` 语言声明 | 写死 `lang="en"` | `index.html:2`，运行时不改 |

口径说明：`518` 是 `(?:placeholder|aria-label|title|label|alt|description|confirmLabel|cancelLabel)="…"`
的匹配数；`~850` 是 `> 大写开头连续文本 <` 的匹配数，会漏掉模板拼接与短词。加上域模块里的
长 hint、toast 文案、`HttpError` 串，实际用户可见字符串量级在 **2000–3000 条**（估算，非精确）。

### 1.2 五类落点与各自的坑

**① JSX 内联。** 最典型的一处：

```tsx
// src/components/SettingsPanel.tsx:1052 / 1092 / 1095 / 1118
<aside className="settings-panel" aria-label="Session settings">
<SettingsRow stack title="Provider" hint={providerDescription(session.provider)}>
<SettingsRow stack title="CWD">
placeholder="(auto)"
```

坑：`title={<label htmlFor={...}>Title</label>}` 这种把文案包进元素当 prop 的写法，codemod
必须能进到表达式内部；`"(auto)"`/`"(none)"` 这种标点壳，翻译成中文要换成 `（自动）`——
**全角/半角括号属于文案，不属于代码**。

**② 域模块常量（其实是好事）。** 仓库已经有一部分文案被收敛到了单一来源，这直接就是字典的
切入点：

- `src/utils/provider-display.ts:5-24`：`PROVIDER_LABELS` + `providerDescription()`，注释写着
  "so the wording cannot drift"。
- `shared/permission-modes.ts:42-57`：三个预设的 `label` / `description`（`Always ask` /
  `Ask when needed` / `Allow everything`）。**已核对**：服务端只 import 词表判定
  （`server/routes/sessions.ts:13` 的 `isAcceptedPermissionMode` / `permissionModeList`），
  **不消费 label**，所以这三条可以安全地搬进字典。
- `src/components/permission-mode-display.tsx:1-31`：把 legacy 词表投影到预设上，取 label 的地方
  只有一个。
- `src/setup-required.ts:23`：`SETUP_REQUIRED_MESSAGE = 'An API key is required…'`，一处定义、
  多处抛错（连 `App.tsx` 的 `SETUP_REQUIRED_EVENT` 一起用）。

**③ 服务端错误串。** `server/errors.ts:16` 的 `{ error: err.message }` 直接被客户端 toast：

- `HttpError` 站点 **548** 处（`new HttpError(...)`）。
- `shared/control-errors.ts:12-45` 已经证明了正确姿势：`code + title + hint` 三元组，"unknown
  messages classify to null so callers keep showing the raw text"。这正是错误文案 i18n 的模板。
- `src/transport/types.ts:12-18` 已经把 `{ error: { code, message } }` 的结构化体接进 `ApiError`
  了（`PluginCommandError` 在用）。**通道已存在，缺的只是覆盖率。**

**④ 清单与菜单。** `plugins/translator/crw-plugin.json:4-6` 的 `name` / `description`、
`contributes.commands[].title`、`configuration.properties[].title/description` 全是单语字符串；
`shared/desktop-menu.ts` 的 39 个 `label` 同时喂 macOS 原生菜单（`desktop/menu.ts`）和 Windows
☰ 下拉（`src/components/DesktopAppMenu.tsx`）——**一个字典能同时覆盖两个宿主**，这是 CRW 比
DSH 更好办的地方。

**⑤ 桌面壳与安装器。** Electron 主进程的菜单/对话框（`desktop/update-offer.ts`、`desktop/main.ts`）、
electron-builder 的 NSIS 安装器（`desktop/electron-builder.yml:70` `target: [nsis]`，没有任何
语言配置）。DSH 专门有一条 `verify-installer-locales` 门禁（**CONFIRMED**，
`scripts/run-gates.ts:438`），说明这块在真实产品里确实会漏。

### 1.3 三个容易被忽略的既有约束

- **`index.html:2` 写死 `lang="en"`。** 切到中文后 `<html lang>` 不动，等于对屏幕阅读器撒谎，
  CSS 的 `:lang()` 选择器也失效。DSH 的做法是运行时只在该值变化时写 `<html lang>`
  （**CONFIRMED**，`packages/client/locale/README.md:94`）。
- **标题字体是 Poppins（纯拉丁）。** `src/styles/brand-fonts.css:38-42` 把 Poppins 挂在
  `--font-head` 上，中文会掉到系统字体，字重/行高与 `rowGap`/`textSpacing` 预设的调参会失真。
  中文界面要么补 CJK 字体栈，要么接受"标题中文与拉丁混排密度不一致"。
- **格式化是隐式 locale。** 全仓只有 14 处 `toLocale*`/`Intl`，且都没传 locale
  （如 `SettingsPanel.tsx` 的 `new Date(session.createdAt).toLocaleString()`）。切语言后日期
  格式不会跟着变，除非统一走一个绑定 active locale 的 formatter。

---

## 2. DSH 的四条轴：i18n 不是一件事

DSH 把"多语言"拆成四条**互不依赖**的轴，各自有载体和门禁。看清这个分工，才不会把 CRW 的
工作揉成一坨。

| 轴 | 拥有者 | 载体 | 门禁 | 对 CRW 的适用性 |
|---|---|---|---|---|
| **A. 客户端 UI 字典** | `@deepseek-ai/dsh-client-locale` 插件 | 每包 `src/client/locales.ts`，扁平语义 key，`{name}` 占位 | `check:i18n`、`verify-client-ui-i18n`、字典 parity 测试 | **照搬结构**（本方案主体） |
| **B. 语言偏好与选择** | locale 插件 + Host settings | `locale.preference` 写进 Host 用户设置文档 | settings scope 策略 | **照搬思路**（落 `config.json`） |
| **C. 包/插件元数据** | 各包 `locale/*.json` | `LocalizedText` = `{ en, zh, ja… }`，小写 id，`en` 兜底 | `verify-locale-metadata` | 只借**形态**（插件清单加多语字段） |
| **D. 文档双语配对** | 仓库根 `docs/i18n/` | `README.md` + `README.zh.md` + `README.i18n.yaml`（逐标题 en/zh 哈希） | `verify-translation-pairing` | **暂不做**（CRW 的 `README.zh-CN.md` 先接受漂移） |

**A 轴的规模感**（本次统计）：`packages/**/locales.ts` **91 个**，`zh` 字典 key 约 **2.6 万条**；
`SHIPPED_LOCALE_IDS = ['en','zh','ja','es','fr','de','ru','pt']`（**CONFIRMED**，
`scripts/shipped-locales.ts:2`）。也就是说：**它敢把"UI 源码不许写文案"做成硬门禁，是因为它真
的按 91 个命名空间、8 种语言把字典写满了**。CRW 不可能一步到位，必须靠棘轮。

**D 轴的细节**（只作参考，不建议现在做）：`README.i18n.yaml:1-6` 是逐标题的 en/zh 哈希记录，
改一侧忘了另一侧，`verify-translation-pairing` 就报；配套还有 `docs/i18n/terminology.md`（术语
表，"不要译作"清单）、`style-samples.md`（每种文体的金标对）、`translation-prompt.md`。这是
"翻译质量工程"，投入不比 UI 字典小。

---

## 3. DSH 运行时的契约（可直接借的部分）

### 3.1 字典形态：一侧定义 key 集，其余侧编译期兜底

```ts
// packages/client/locale/src/locales/settings.ts:4-29（**CONFIRMED**）
/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = { 'language.title': '语言' } satisfies Record<string, string>
export type SettingsLocaleKey = keyof typeof zh
/** English dictionary, checked complete against the zh key set. */
export const en = { 'language.title': 'Language' } satisfies Record<SettingsLocaleKey, string>
export const ja = { 'language.title': '言語' } satisfies Record<keyof typeof en, string>
```

三个要点值得抄：**扁平点分 key**、**`satisfies` 而不是 interface**（少一条就编译失败，不是
运行时回退到裸 key）、**每种语言单独 `satisfies` 上一侧的 key 集**，形成链条。

### 3.2 查找链：ns → common → key 文本

> "For each key, lookup walks the active language's declared fallback chain in the requested
> namespace, repeats that chain in `common`, then displays the key itself."
> — `packages/client/locale/README.md:96`（**CONFIRMED**）

即 `zh` 缺 key 时先查 `zh.common`，再查 `en` 同名 key，最后**把 key 当文本显示**。最后这一步是
刻意的降级：宁可界面上出现 `settings.provider.label`，也不要白屏或空字符串。

### 3.3 语言定义与 `<html lang>`

```ts
// packages/client/locale/src/client/index.ts:119-125（**CONFIRMED**）
const BUILT_IN_LOCALE_METADATA = {
  zh: { label: '中文', fallback: 'en' },
  en: { label: 'English' },
}
```

语言标签用**该语言自己的写法**（`中文` / `English` / `日本語`），fallback 链必须终止于 `en`
（`README.md:68`：未知目标、重复 id、环，注册期就失败）。`<html lang>` 只在值变化时写。

### 3.4 注册即生效，切换不重挂

`ctx.locale.register(ns, { zh, en, ja })` 之后，已挂载的 UI 无需 remount 就更新；`ctx.locale.bind(ns)`
返回的 `t` **按 ns 保持引用稳定**（`README.md:40`、`:96`），所以能安全地穿过 memo 边界。对 CRW
的意义：`useT('settings')` 必须返回稳定函数（按 ns 缓存），否则把 `t` 放进 `useMemo`/`React.memo`
的地方会全员重渲染。

### 3.5 它明确承认的三个限制

> - Registry-held text reads its translation once —— 注册期捕获的文案（命令面板的 command
>   description）保持注册时的语言，直到重新注册。
> - Language packs own language-specific behavior —— registry 不做复数规则、不做 RTL 布局。
> — `packages/client/locale/README.md:139-140`（**CONFIRMED**）

这两条对我们都是**有用的负面经验**：命令/菜单这类"注册期快照"对象，切语言后要么重建，要么
接受它不变；复数不要指望运行时统一处理。

---

## 4. CRW 的落地方案

### 4.1 分层与目录

关键判断：**字典必须放在 `shared/`，运行时的一半也必须放 `shared/`**。理由：桌面主进程
（`desktop/menu.ts` 已经在 import `../shared/desktop-menu.js`）、服务端（`server/**` 全量 import
`shared/**`）、插件宿主都要读同一份文案；而 React 那半只能在 `src/`。

```
shared/i18n/
  locales.ts            # LocaleId、LocalePreference='auto'|LocaleId、默认语言、navigator 匹配
  translate.ts          # 纯函数：translate(dict, key, params)、fallback 链、缺 key 回原 key
  format.ts             # Intl 封装：number / date / relative / plural（绑 active locale）
  dictionaries/
    en/{common,settings,session,transcript,permission,setup,error,desktop,plugin}.ts
    zh/{common,settings,session,transcript,permission,setup,error,desktop,plugin}.ts
    index.ts            # 汇总导出 + 每个 ns 的 Key 类型
src/i18n/
  LocaleProvider.tsx    # 从 globalPrefs.language 取 active；写 <html lang>；useSyncExternalStore
  useT.ts               # useT(ns) → 稳定的 t(key, params?)
  locale-store.ts       # active + revision 的 snapshot store（供 Provider 与非 React 共享）
scripts/
  verify-i18n-copy.mjs      # AST 门禁（拦新增硬编码文案）
  i18n-copy.baseline.json   # per-file 违规计数基线
```

`shared/` 里不出现 React、不出现 `document`——这样 `desktop/build.mjs` 和 `build.mjs`（server）
都能直接打包进去，不必新开 IPC 通道传字典。DSH 是把字典塞进 client bundle、主进程另走
`__DSH_LOCALE__` 桥（**CONFIRMED**，`README.md:36`），我们更简单：**同一份 TS 源码两边编译**。

### 4.2 运行时 API（建议签名）

```ts
// shared/i18n/translate.ts
export type Dict = Record<string, string>
export type Params = Record<string, string | number>

/** 单一 key 的解析：ns dict → common dict → 原 key。占位符 {name} 做单遍替换。 */
export function translate(dict: Dict, key: string, params?: Params): string

/** 非 React 入口：给桌面主进程菜单、服务端拼装用。默认 en。 */
export function configureI18n(pref: LocalePreference, navigatorLanguages?: readonly string[]): void
export function tt(ns: Namespace, key: string, params?: Params): string
```

```tsx
// src/i18n/useT.ts
const t = useT('settings')      // 编译期校验 settings 命名空间的 key
t('provider.label')             // "Provider"
t('session.count', { n: 3 })    // "{n} 个会话"
```

三条硬规矩（写进 `AGENTS.md`，否则三周后一定散）：

1. **组件只准 `useT`/`tt`，不准 import 字典**。门禁负责守。
2. **一个 key = 一整句**，禁止 `t('a') + ' ' + t('b')` 拼句子（中英语序不同，拼出来必错）。
3. **占位符只认 `{name}`**，不引 ICU MessageFormat；复数用 `Intl.PluralRules` + 显式
   `key.one` / `key.other` 两个 key（en/zh 用不上，将来接 ru/pl 才用得上，DSH 把这块留给语言包，
   我们留同样的口子）。

### 4.3 key 约定

点分两段式：`<ns>.<域>.<词性>`，例：`settings.provider.label`、`transcript.empty.title`、
`error.connection.closed.hint`、`desktop.menu.view.reload`。

- 域名词表（`label` / `title` / `hint` / `placeholder` / `empty` / `confirm` / `cancel`）固定，
  这样 codemod 能机械生成 key，评审时也一眼看出这是"哪类文案"。
- **不复用同文案的不同语境**：`Close` 在按钮和菜单里将来可能一个译"关闭"一个译"收起"。DSH 的
  `common` 命名空间只放真正跨特性的词（`cancel`/`close`），其余归各自 ns。
- 数量少但语义强的 key 直接手写；批量提取靠 codemod 生成 `ns.域.序号` 再人工改名——不许
  留 `settings.1`、`settings.2` 这种编号 key。

### 4.4 语言集合与基线的方向（这里**故意与 DSH 相反**）

DSH 是中文作者，所以 `zh` 定义 key 集（**CONFIRMED**，`locales/index.ts:1-4`
"Chinese defines the keys"）。CRW 的作者侧是英文（`README.md` 英文主、`README.zh-CN.md` 从属），
硬套会变成"先写中文再翻回英文"，纯亏。

所以 CRW 的链条反过来：

```ts
// shared/i18n/dictionaries/en/settings.ts —— 作者侧，定义 key 集
export const en = {
  'provider.label': 'Provider',
  'provider.hint': 'Runs in-process against the configured Anthropic API.',
} as const
export type SettingsKey = keyof typeof en

// shared/i18n/dictionaries/zh/settings.ts —— 必须完整，缺一条编译失败
import type { SettingsKey } from '../en/settings'
export const zh = {
  'provider.label': '提供方',
  'provider.hint': '在当前进程内调用已配置的 Anthropic API。',
} satisfies Record<SettingsKey, string>
```

语言表（第一批）：

| id | label（自写法） | fallback | 备注 |
|---|---|---|---|
| `en` | English | — | 兜底，永远存在 |
| `zh` | 中文 | `en` | 必填，否则 gates 红 |
| `auto` | （不是语言，是偏好值） | — | 按 `navigator.languages` 匹配主语言，落 `en` |

日/俄/葡等**先不铺**：DSH 一次上 8 种是因为它要进公开市场；CRW 先把 en/zh 做成"永不破"的
对称对，再加语言是纯增量（多一个 `satisfies` 文件 + 一行语言表）。

### 4.5 偏好持久化：Host 持有，浏览器只做"暂定值"

```ts
// src/types/config.ts:25-35 现有 GlobalPrefs，加一个字段
export interface GlobalPrefs {
  language: LocalePreference      // 'auto' | 'en' | 'zh'，默认 'auto'
  // …现有字段不动
}
```

链路（照 DSH 的"暂定 → Host 值覆盖"，**CONFIRMED** `README.md:88-90`）：

1. 首屏：`language='auto'` 时用 `navigator.languages` 匹配，落不到就 `en`。**同时**把上次生效的
   语言写一份到 localStorage 做 seed，避免"刷新时先英文再跳中文"的闪一下（DSH 用原生壳的
   `__DSH_LOCALE__` 做同一件事）。
2. `GET /config` 回来后：以 `config.language` 为准覆盖暂定值（若它是 `auto` 则重新按 navigator
   解析）。这一步 CRW 已有现成机制：`src/state/modelOptionsStore.ts` 的
   `fetchConfig`/`patchConfigCache`，`App.tsx` 已经在用。
3. 用户在设置里改语言：`PATCH /config` 写 `config.json`（走 `server/config.ts` 的
   `updateConfigFile`/`queueConfigWrite`，与 `rowGap`/`fontSize` 同一套 `isXxxPreset` 校验
   写法），再用 `patchConfigCache` 更新本地缓存 → Provider 切 active → 写 `<html lang>`。
4. 桌面：主进程菜单要跟着变。走现有 preload 桥加一个 `locale/change` 事件（renderer →
   main），main 侧用 `Menu.setApplicationMenu` 重建（即 DSH 说的"注册期快照"，**必须重建**）。

为什么不放 localStorage：本仓 `ShareTab` 提供手机扫码接入，同一台 host 会有两个浏览器；localStorage
会让"桌面中文、手机英文"，用户改一次要改两次。DSH 的 `locale.preference` 落 Host settings
文档正是同一个动机（`README.md:12`、`:72`）。

### 4.6 非 React 路径

| 场景 | 做法 | 依据 |
|---|---|---|
| 桌面主进程菜单/对话框 | `configureI18n(locale)` + `tt('desktop', …)`；`shared/desktop-menu.ts` 的 `label` 改成 `labelKey` | 39 个 label 是唯一来源（`shared/desktop-menu.ts:1-16`） |
| 服务端拼接的用户可见串 | 不翻译。返回 `code`，客户端查字典 | `server/errors.ts:16`、`src/transport/types.ts:12-18` |
| 插件 runtime 结果（notice/dialog 的 `title`/`label`） | v1 接受英文；后续在 `ExecuteCommandRequest` 里带 `locale`，插件自理 | `packages/plugin-api/src/types.ts` 的 `PluginResult` 分支 |
| 校验/日志/CLI | 永远英文 | DSH 同样只把 locale 做成 client 插件（`README.md:126` "registers nothing model-facing"） |
| 测试 | `translate()` 无 Provider 时回 `en`，断言不变 | 见 5.3 |

### 4.7 格式化与字体（容易被当成"以后再说"）

- 新增 `shared/i18n/format.ts`：`formatNumber` / `formatDate` / `formatRelative` / `plural`，全部
  显式传 active locale。把现有 14 处 `toLocale*` 逐个换成它；否则切到 `zh` 后日期还是 `12/3/2026`。
- `<html lang>` 由 Provider 写；`lang="en"` 的写死值（`index.html:2`）降级为"首屏兜底"。
- 标题字体：`--font-head` 在 Poppins 之后补一条 CJK 栈（如 `'PingFang SC','Microsoft YaHei',sans-serif`），
  并复核 `textSpacing` 预设对中文行高的观感（`src/types/config.ts` 的 presets 是按拉丁调参的）。

---

## 5. 门禁与测试：把"不许藏文案"变成 CI 事实

### 5.1 AST 门禁（移植 `verify-client-ui-i18n`）

DSH 的实现是**扫描 AST 而非正则**，白名单两处：

```ts
// scripts/verify-client-ui-i18n.ts:15-36（**CONFIRMED**）
const MINIMUM_CLIENT_UI_SOURCES = 450
const COPY_ATTRIBUTES = new Set(['alt','aria-label','aria-valuetext','cancelLabel','closeLabel',
  'confirmLabel','description','emptyLabel','label','placeholder','title','truncatedLabel', …])
const COPY_ATTRIBUTE_SUFFIX = /(?:Aria|Copy|Description|Heading|Label|Message|Placeholder|Summary|Text|Title|Tooltip)$/

// :69-75 —— 字典文件本身豁免
function localeOwner(file) { return base === 'locale.ts' || base === 'locales.ts' || path.includes('/locales/') }
```

CRW 版要改三点：

1. **豁免路径**改成 `shared/i18n/**` 与 `src/i18n/**`。
2. **不做"零容忍"，做棘轮**：`scripts/i18n-copy.baseline.json` 记 `{ "src/components/SettingsPanel.tsx": 47, … }`，
   门禁只在**计数变大**时失败。理由：CRW 现有 2000+ 条，零容忍等于要求一次性全清，实际不可行；
   而"新增即红"能立刻止住增量。这个模式在本仓有先例（AST 结构钉
   `server/host-vocabulary-neutrality.test.ts:1-30` 就是同一套 TypeScript AST 扫描思路；`npm run
   verify:agent-notes` 也是自建 verify 脚本）。
3. **加一条反向检查**：`src/**` 里不许 `import … from '…/dictionaries'`（除 `src/i18n/**`）。否则
   有人绕过 `useT` 直接读字典，运行时切换就失效。

顺带补 `verify-i18n-dictionaries.test.ts`（vitest，随 `npm test` 跑）：

- 每个 ns：`zh` 的 key 集合 === `en` 的 key 集合（`satisfies` 已挡编译期，这里挡"运行时拼出来的
  动态 key"）。
- **占位符 verbatim**：`{name}` 集合两侧一致（DSH 用 `localeTokens()`
  提取 `{x}` / `/slash` / `snake_case` 并比对数集，**CONFIRMED** `scripts/shipped-locales.ts:12`）。
- **不可见字符**：拒绝 `\u200b` / `\ufeff`（翻译服务常见污染物，`shipped-locales.ts:22`）。
- **zh 不许等于 en**（白名单：`MCP`、`Token`、`Git`、`API`、纯产品名）。否则"漏翻"会被当"译完"。

### 5.2 迁移与测试的兼容策略（决定能不能不炸 1003 个测试文件）

- **en 身份**：`en` 字典每个值 = 抽取前那一串英文，逐字节相同。这样默认渲染输出不变，
  `getByText('Appearance')` 这类 2065 条断言全部继续绿。
- **无 Provider 兜底**：`translate()` 在拿不到 active 语言时用 `en`。因此没挂 Provider 的既有
  组件测试不需要改 setup（DSH 的 `apply.client.spec.ts` 证明了这种"无壳也解析"的可行性）。
- **只改文案时才改测试**：抽离阶段禁止顺手改英文措辞。要改就单独一个 PR，测试跟着改。
- 可选：给 dev 加一个 `qps`/`en-XA` 伪语言（每个字母替换 + 加长 30%），用来肉眼找"漏抽的
  硬编码"和"按英文长度写死的布局"。DSH 没做，但这是低成本高收益的一块。

### 5.3 一个必须提前定的取舍：语义 key vs 英文原串当 key

| | 语义 key（DSH 方案，推荐） | 英文原串当 key（msgid 风格） |
|---|---|---|
| 抽取成本 | 每条要起名，codemod 只能给半成品 | 一行 wrap 即可，当天能跑 |
| 改文案 | 只改字典值，key 不动 | key 跟着变，所有语言字典要同步改名 |
| 类型安全 | 编译期挡拼错、挡漏 key | 拼错就静默渲染英文原串 |
| 评审可读性 | 看代码只见 key，要跳字典 | diff 里直接是文案 |
| 与仓库文化 | 契合（结构钉、类型钉遍地） | 弱一些 |

**建议语义 key**。CRW 是长期产品、文案会被反复改（`Always ask` → `Ask` 这种），msgid 的改名
成本会持续复利；而抽取的一次性成本可以靠 codemod+人工过一遍吃掉。

---

## 6. 迁移路径

假设单人推进、每阶段"抽离 → 门禁基线更新 → 翻译 → 回归"闭环。工作量是**估算**，按文案条数与
耦合度给。

| 阶段 | 范围 | 预估文案 | 预估工时 |
|---|---|---|---|
| **P0 地基** | `shared/i18n` 运行时 + Provider + `useT` + 门禁脚本与基线 + 字典一致性测试 + `GlobalPrefs.language` 全链路（server/config/client/`<html lang>`） | 0（不改文案） | 1.5–2 d |
| **P1 外壳** | 左栏 `SessionList`/`SessionNavStrip`/`ContextMenu`、`DesktopAppMenu`、toast 通用词、空状态、`SetupPage`/`SetupWebImport` | ~250 | 2–3 d |
| **P2 设置** | `GlobalSettingsModal` 全部 tab（appearance/server/skills/mcp/marketplace/app-plugins/share/logs/about）+ `SettingsPanel` 抽屉 + `SettingsRow`/`SettingsTabNav` | ~450 | 3–4 d |
| **P3 会话主体** | `MessageList`/transcript rows、`ToolCard` 家族、权限三档 UI、plan/review、`ContextBar`、错误 toast 的 `code → 字典` 映射（先收口 top 30–50 个高频错误） | ~700 | 5–8 d |
| **P4 外围** | 插件清单多语字段 + 市场卡片 `resolveText`、桌面菜单重建 + 更新对话框、NSIS `installerLanguages`、`README.zh-CN.md` 配对（可选） | ~100 + 3 处构建配置 | 3–5 d |

每阶段的验收口径（缺一条不算完）：

1. 该范围的 baseline 计数降到 0（P1–P4 目标逐块归零，不是全仓归零）。
2. `npm run typecheck`（5 个 tsconfig）/ `npm test` / `npm run lint` 绿，**测试改动数为 0**
   （除因文案措辞变更而必须改的）。
3. 手动过一遍 `en` ↔ `zh` 切换：`<html lang>` 变、日期数字跟着变、桌面菜单跟着变。
4. 新增 key 全部有 zh 译文，无 `TODO`、无英文残留（gates 会挡）。

---

## 7. 对照表与借/不借

| 维度 | CRW 现状 | DSH 做法 | 建议 |
|---|---|---|---|
| 文案所有权 | 散在 5 类落点 | 只在字典，AST 门禁强制 | 收进 `shared/i18n`，棘轮过渡 |
| key 形态 | 无 | 扁平点分、语义化、`{name}` 占位 | 照搬 |
| key 定义侧 | — | `zh` 定义（中文作者） | **反过来**：`en` 定义 |
| 语言集合 | 1（写死 en） | 8 种 | en/zh 先做对称对，其余增量 |
| 偏好位置 | 无 | Host settings + navigator fallback | Host（`config.json`）+ localStorage seed |
| `<html lang>` | 写死 `index.html:2` | 运行时同步 | 照搬 |
| 复数/RTL | 无 | 留给语言包，不做 | 同样不做，`Intl.PluralRules` 兜口子 |
| 服务端文案 | 548 处英文串直出 | Host 文案保持英文，只有 GUI 本地化 | 保持英文 + `code` 字典化 |
| 插件文案 | 清单单语 | `LocalizedText` + `resolveText`（`README.md:44`） | 只借形态（`{en,zh}` + en 兜底） |
| 文档双语 | `README.zh-CN.md` 无人守 | 逐标题哈希 + 术语表 + 文体金标 | 暂不做，接受漂移 |
| 安装器语言 | 无配置 | `verify-installer-locales` 门禁 | P4 补 `installerLanguages` |

**可以从 DSH 借的 5 点**

1. **字典即唯一文案源**，配合 AST 门禁——这是整套方案的地基，不是锦上添花。
2. **fallback 链终止于 `en`、缺 key 原样显示**——比抛错/空串更适合产品。
3. **catalog/语言自写法标签**（`中文` / `English`），不是"Chinese (Simplified)"。
4. **偏好落 Host**，浏览器值只当暂定——和 CRW 的多端现实完全对齐。
5. **错误文案用 `code + title + hint` 三元组**，而不是把服务端英文翻一遍（`shared/control-errors.ts`
   已经是这套了，扩展它即可）。

**不建议照搬的 4 点**

1. **cordis 插件骨架 / `ctx.locale` / slot 注入 `t`**。CRW 没有 slot 体系，硬造一层抽象只会让
   `useT` 变难用；React context + `useSyncExternalStore` 就够。
2. **zh 定义 key 集**。作者侧是英文，反向照搬等于给自己加一道翻译。
3. **一次铺 8 种语言 + 包级 `locale/*.json` 导出表**。CRW 是单应用，不是插件平台；先把 en/zh
   做扎实。
4. **文档配对哈希门禁**。它要求术语表、文体样本、翻译 prompt 三件套一起维护，投入远超 UI 字典，
   且 CRW 的 zh 文档目前是"从属品"，先不立这个 flag。

---

## 8. 风险与未定项（诚实清单）

1. **`shared/` 域模块的文案归属**。`shared/permission-modes.ts` 的 `label`/`description` 已核实
   服务端不消费（只 import 词表判定，`server/routes/sessions.ts:13`），可以搬；但 `shared/` 里
   还有别的"半文案"（如 `src/setup-required.ts` 的常量跨 server/client 共用），每一条都要按
   "这句话会不会进 prompt / 日志 / 模型上下文"过一遍。**进了模型上下文的永远不翻译**，否则
   同一条错误在两种语言下会改变模型行为。
2. **动态拼接与语序**。现有代码有 `Provider "${provider}" as registered by the server.`
   （`src/utils/provider-display.ts:24`）这种模板串，抽离时容易图省事写成拼接。门禁看不出语序
   问题，只能靠 review 规矩（一 key 一整句）。
3. **插件 runtime 文案无语言通道**。`packages/plugin-api` 的 `PluginResult` 只有 `title`/`label`
   字符串，没有 locale 入参。第三方插件要本地化，得在 `ExecuteCommandRequest` 加 `locale`
   字段——这是 plugin-api 的版本面变更（`engines.pluginApi` 语义），需要单独决策。
4. **桌面主进程的语言切换时序**。菜单是注册期快照，切语言必须重建；如果语言偏好改在
   `config.json` 而主进程没订阅，就会出现"界面中文、菜单英文"。P4 要专门写一条 e2e/手测项。
5. **中文字体与布局**。Poppins 无 CJK；`rowGap`/`textSpacing`/`fontSize` 三套预设按拉丁调参，
   中文观感未必成立。这是"翻译之外的一半工作量"，容易被漏在工时估算外。
6. **2065 条文案断言的隐性耦合**。en 身份能保住绝大多数，但有些测试断言的是**服务端错误串**
   （走 `toast` 显示 `e.message`），一旦 P3 把错误改成 `code + 字典`，那批断言必须跟着改。建议
   P3 分两步：先加 `code` 不动展示文案，再切展示。
7. **未定项**：① 是否支持第三方语言包（DSH 支持，CRW 目前没有插件 UI 注入面）；② 是否做
   "翻译思维链"（DSH 是独立 experimental 包，默认关；建议明确列为 out of scope）；③ `auto`
   在无 `navigator` 的桌面壳里（Electron 有 `app.getLocale()`）如何取值——建议主进程把
   `app.getLocale()` 通过 preload 暴露，优先级高于 `navigator.language`。

---

## 9. 来源表

| 结论 | 依据 |
|---|---|
| DSH 语言插件定位、8 语言、Host 持久化 | `packages/client/locale/README.md:12` |
| 浏览器 fallback、暂定值、`<html lang>` | `packages/client/locale/README.md:34,88-90,94` |
| 注册字典、zh/en 基线、`check:i18n`、占位符 verbatim | `packages/client/locale/README.md:40` |
| `resolveText` / `LocalizedText` 规则 | `packages/client/locale/README.md:44` |
| 语言包注册、fallback 链终止于 en | `packages/client/locale/README.md:48-68` |
| 字典所有权 + `verify-client-ui-i18n` | `packages/client/locale/README.md:86` |
| 三条已知限制（注册期快照 / 不做复数与 RTL） | `packages/client/locale/README.md:139-140` |
| `satisfies` 链条字典 | `packages/client/locale/src/locales/settings.ts:4-29`、`src/locales/index.ts:1-4` |
| 语言自写法标签、`BUILT_IN_LOCALE_METADATA` | `packages/client/locale/src/client/index.ts:119-125` |
| 8 语言清单、占位符提取、不可见字符 | `scripts/shipped-locales.ts:2,12,22` |
| 字典对称/占位符一致的动机 | `scripts/locale-dictionary-parity.spec.ts:1-20` |
| copy 属性白名单、字典文件豁免 | `scripts/verify-client-ui-i18n.ts:15-36,69-75` |
| i18n gate 组合（installer / metadata / dictionaries） | `scripts/run-gates.ts:436-441` |
| 包级 `locale/*.json` 导出 | `packages/client/locale/package.json:22` |
| 文档双语哈希记录与三件套 | `README.i18n.yaml:1-6`、`docs/i18n/translation-rules.md`、`docs/i18n/terminology.md` |
| 思维链翻译是独立轴（默认关） | `packages/experimental/client-ui-cot-translation/README.md` |
| CRW 无 i18n 依赖 | `package.json` dependencies（无 i18next/react-intl/formatjs/lingui） |
| CRW 硬编码示例（属性/prop 内元素/括号壳） | `src/components/SettingsPanel.tsx:1052,1092,1095,1118` |
| CRW 域模块常量（provider / permission / setup） | `src/utils/provider-display.ts:5-24`、`shared/permission-modes.ts:42-57`、`src/components/permission-mode-display.tsx:1-31`、`src/setup-required.ts:23` |
| 权限预设 label 不被服务端消费 | `server/routes/sessions.ts:13` 只 import `isAcceptedPermissionMode` / `permissionModeList` |
| 服务端错误直出、`HttpError` 数量 | `server/errors.ts:5-22`（548 处 `new HttpError`） |
| `ApiError` 已支持 `{error:{code,message}}` | `src/transport/types.ts:12-18` |
| `code+title+hint` 现有范式 | `shared/control-errors.ts:12-45` |
| 全局偏好契约与默认值 | `src/types/config.ts:25-35,71-96` |
| 配置写入路径（`updateConfigFile`/校验函数风格） | `server/config.ts:17-20,161-163`、`server/routes/config-routes.ts` |
| 桌面菜单单一来源、39 个 label | `shared/desktop-menu.ts:1-16,39`、`desktop/menu.ts:1-16` |
| 插件清单单语字段 | `plugins/translator/crw-plugin.json:4-6`、`packages/plugin-api/src/types.ts` |
| 桌面壳/安装器 | `desktop/electron-builder.yml:70`、`desktop/update-offer.ts` |
| 写死 `lang="en"`、标题字体 Poppins | `index.html:2`、`src/styles/brand-fonts.css:38-42` |
| 既有 AST 结构钉与自建 verify 脚本习惯 | `server/host-vocabulary-neutrality.test.ts:1-30`、`scripts/verify-agent-notes.mjs` |
| `useSyncExternalStore` 已是既有范式 | 45 处（`src/hooks/**`、`src/**`） |
