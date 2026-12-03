# DSH 模型 Context Size（上下文窗口容量）获取机制调研

> 2026-11-25。对象：`D:\codes\deepseek-harness`（下称 **DSH**）的模型上下文窗口容量
> （context size / context window）的**来源、发现机制、优先级与消费点**。
>
> **版本记录**：本次为只读调研，未对 DSH 仓库做任何修改，也未执行 pull。调研开始时工作树干净，
> 当前分支 `master`，HEAD 固定在 **`39163dd30f703a79079e2d2446545cff3c453738`**
> （2026-11-13，merge PR #8422），与 `2026-11-16-dsh-default-workspace-research.md` 的 pinned commit 相同。
> DSH 路径与行号均以该 commit 为准。
>
> **方法**：静态源码调研，未运行 DSH 的测试、构建或 UI。DSH 事实只使用其 checkout 内的源码与仓库内文档；
> pi-ai 目录数值一节（§3.1）额外引用了**已安装依赖** `node_modules/.pnpm/@earendil-works+pi-ai@1.3.0_*/…`
> 内的生成产物，作为依赖证据单独标注，不属于 DSH 自有代码。§7 的 CRW 对照使用本仓源码，明确标注为分析而非 DSH 事实。

---

## 0. 一句话结论（TL;DR）

**DSH 没有全局统一的 per-model context size 表：容量是 provider-owned 的"精确 provider/model 路由"元数据
（`LlmModelContext.contextWindow`），由各 LLM adapter 在每次请求准备时解析，经 `ctx.llm.resolveModelInfo()` /
`prepareCall()` 交给运行时。两条生产 adapter 家族的来源链不同：**

| 路由家族 | 来源与优先级（高 → 低） | 未知模型兜底 |
|---|---|---|
| **DeepSeek Messages**（`deepseek-official` api-key / `deepseek-account`） | 用户 `modelOverrides`（仅 account 路由）→ **运行时 `GET /models` listing 的 `context_window`**（带缓存）→ 内置/配置目录条目的 `contextWindow`（官方两模型为 **1,048,576**）→ 路由 `defaultContextWindow` | **1,000,000**（可配置） |
| **pi-ai 多 provider**（`llm-pi-ai`，anthropic/openai/google 等几十条路由） | profile `models` 条目或 `modelOverrides` 的 `contextWindow` → **已安装 pi-ai 静态目录**（npm 依赖内的 per-model JSON 表）→ 路由 `defaultContextWindow` | **1,000,000**（可配置）；请求路径**零网络发现** |

设置页的 "fetch available models"（`discoverModels`）是**草稿探测**：探测结果只有被用户 adopt 进 profile 配置后
才成为容量来源，本身不存储、不参与运行时解析（`packages/llm/llm-pi-ai/src/discovery.ts:11-14`）。
产品默认路由是 `deepseek-official/deepseek-flash`（`packages/bundle/base/cordis.patch.yml:90-94`）。

---

## 1. 词汇与运行时接缝：capacity 是 provider-owned 的精确路由元数据

容量数字的规范定义在 LLM  seams 的共享词汇里（`packages/llm/llm/src/types.ts`）：

```ts
// types.ts:387-391
/** Provider-owned context capacity for one exact provider/model route. */
export interface LlmModelContext {
  /** Maximum combined request and response context in tokens. */
  contextWindow: number
}
```

- `LlmResolvedModelInfo.context?: LlmModelContext` —— adapter 解析出的精确模型元数据，容量**可选**
  （"Provider-owned context capacity when known"，`types.ts:453-465`）。
- `LlmDiscoveredModel.contextWindow?: number` —— 端点自述的模型候选，注释明确：大多数 provider listing
  只披露 id，"a surface adopting one of these still owes the capacities its adapter needs"（`types.ts:336-352`）。
  即**发现结果不保证带容量，容量责任始终在 adapter**。

运行时接缝 `LlmRuntime`（`packages/llm/llm/src/index.ts`）：

- `resolveModelInfo(provider, model, signal)`（`:775-790`）→ 调 adapter 的 `resolveModel`，再经
  `normalizeModelInfo` 校验：`context.contextWindow` 必须是正整数，否则抛 `INVALID_MODEL_CONTEXT`（`:813-819`）。
- `prepareCall(config, signal)`（`:975-1033`）把解析出的 context **深冻结 detached** 后绑进 `PreparedLlmCall.context`
  （`:184-207`），与同一次 adapter dispatch generation 绑定 —— HMR/动态配置不能把一代的容量和另一代的端点拼在一起。
- **接缝层没有容量缓存**：每次 `prepareCall`/`resolveModelInfo` 都重新走 adapter 解析；缓存（如有）在 adapter 内部
  （DeepSeek 的 listing cache、pi-ai 的 snapshot memoization，见 §2.3 / §3.3）。

token-meter 的 README 把这条所有权合同写成了文档：
"model capacity belongs to the adapter that owns the exact provider/model route and is available through
`ctx.llm.resolveModelInfo().context`"（`packages/llm/token-meter/README.md:28`）。

---

## 2. DeepSeek Messages 路由：内置目录 + 运行时 /models listing + 配置覆盖

DeepSeek 家族是 DSH 自研的 Messages 协议 adapter（`packages/llm/llm-deepseek`），由两个 provider 插件注册路由：
`llm-deepseek-api-key`（路由 `deepseek-official`）与 `llm-deepseek-account`（路由 `deepseek-account`）。
**这是 DSH 唯一在请求路径上做运行时容量发现的地方。**

### 2.1 数字的定义处：内置目录与默认值

内置目录只有两个官方模型，容量常量的注释直接说明其来源是官方 listing：

```ts
// packages/llm/llm-deepseek/src/models.ts:4-23
/** Context window of both official models, as the official `/models` listing declares it. */
const OFFICIAL_CONTEXT_WINDOW = 1_048_576

export const DEFAULT_MODELS: DeepSeekCatalogModel[] = [
  { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', contextWindow: OFFICIAL_CONTEXT_WINDOW, … },
  { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', …, contextWindow: OFFICIAL_CONTEXT_WINDOW },
]
```

路由级兜底与输出上限（`packages/llm/llm-deepseek/src/defaults.ts:5-8`）：

```ts
export const DEFAULT_CONTEXT_WINDOW = 1_000_000
export const DEFAULT_MAX_TOKENS = 256_000
```

`defaultContextWindow` 是可配置的路由字段（"Positive context capacity used when the selected model has no exact
value (default 1,000,000)"，`config.ts:28-29`；schema 默认 `config.ts:97`；resolve 时 `config.defaultContextWindow ??
DEFAULT_CONTEXT_WINDOW`，`config.ts:323`；正整数校验 `config.ts:235-238`）。

**精确模型的最终解析**在 `modelInfo()`（`packages/llm/llm-deepseek/src/model-info.ts:64-103`）：

```ts
// model-info.ts:69-79
const configured = connection.models.find(entry => entry.id === model)
const contextWindow = configured?.contextWindow
  ?? connection.defaultContextWindow
return {
  // 未收录的 id 按 text-only 处理，但容量总是给出
  ...configured === undefined
    ? { provider, id: model, name: model, inputModalities: ['text' as const] }
    : catalogModelInfo(provider, configured),
  context: { contextWindow },
  …
}
```

注意两点：`connection.models` 此时已是 **listing/overrides 合并后的 resolution 目录**（§2.4）；
`context` 字段**永远存在**——DeepSeek 路由对任意 id 都给出容量，未收录 id 落到 `defaultContextWindow`。

### 2.2 运行时发现：GET /models 的请求与解码

**端点**：listing URL 固定取 Messages `baseURL` 的 **origin + `/models`**，保证凭证只发给同一 origin
（`packages/llm/llm-deepseek/src/listing.ts:24-26`）：

```ts
export function modelListingURL(baseURL: string): string {
  return new URL('/models', new URL(baseURL).origin).href
}
```

**请求**（`listing.ts:241-269` `requestModelListing`）：`fetch` GET，`redirect: 'error'`（重定向直接失败，
凭证不跟随跳转），带 attribution headers + 路由凭证头（api-key 路由 `x-api-key`，account 路由 `x-dsh-auth-token`）。
失败分类：deadline 超时 → `TIMEOUT`（reason `MODEL_LISTING_TIMEOUT`）、其他 abort → `ABORTED`、网络 → `TRANSPORT`、
非 2xx → `HTTP_<status>`、非 JSON / 无 `data` 数组 / 无可用条目 → `INVALID_RESPONSE`。

**响应解码**（`listing.ts:172-229`）：读 `data[]`，每条目：

- `context_window` 经 `capacity()` 校验：**正 safe integer 才接受**；缺失 → 不声明；非法值 → 整条 entry 判为
  unusable（`listing.ts:98-101,179-183`）。`max_output_tokens` 同理。
- 条目必须声明 `api_capabilities.anthropic_messages` 且支持 text 输出，否则 unusable（`listing.ts:173-178`）。
- 还解码 `input_modalities`、`system_prompt_update`/`tool_update`、`client_requirements[product].min_version`
  （版本门槛）、`client_metadata[product].badge`（选择器徽章）。
- 无 id / 重复 id 的行跳过并计数（`skipped`），不因单行坏掉拒绝整个 listing（`listing.ts:213-228`）。

**时机配置**（`packages/llm/llm-deepseek/src/listing-config.ts:6-19`）：

| 字段 | 默认 | 语义 |
|---|---|---|
| `modelsTimeoutMs` | **5,000 ms** | 单次 listing 请求 deadline，也是首次访问的等待上限 |
| `modelsMaxAgeMs` | **600,000 ms（10 分钟）** | 首次使用后的自动刷新间隔；失败按同一间隔重试；**0 = 每次访问都刷新且关闭自动刷新** |

### 2.3 缓存：ModelListingCache（credential-scoped、single-flight、last-known-good）

`packages/llm/llm-deepseek/src/listing-cache.ts:49-202`，每个路由一个实例，由
`createModelListingCache` 接线（`host.ts:21-36`；listing 变化时 `ctx.emit('llm/models-updated', provider)`，`host.ts:32`）。

- **scope = `url + '\n' + sha256(credential)`**（`:86`）：换端点或换凭证即换 scope，旧 listing 丢弃（`rescope`，`:112-121`）。
  无凭证 → scope undefined，不发 listing 请求（`authenticated: false`）。
- **首次访问等待加载**：`view()` 中 `settledAt === undefined` 时 `await` 本次 load（受 `modelsTimeoutMs` deadline 约束，
  caller signal 只放弃等待、不取消共享 load）；**之后的访问立即返回**，过期则后台刷新（`:82-93`）。
- **single-flight**：同一时刻只有一个 inflight load（`:123-124`）；generation 计数防止过期结果落地（`:126-133`）。
- **失败保留**：load 失败只记 `failing`/`settledAt`，**保留上一次成功的 listing**；从未成功过则用内置目录。
  首次失败的 warn 文案把两条 fallback 路径写明（`:140-148`）：

```ts
const fallback = this.listing === undefined ? 'using the bundled catalog' : 'keeping the previous catalog'
this.dependencies.warn(`model listing from ${settings.url} failed (${String(error)}); ${fallback}`)
```

- **自动刷新**：每次 load settle 后按 `maxAgeMs - age` 排 timer（`:165-176`）；刷新读最新路由配置，
  配置消失则 invalidate（`:178-201`）。`invalidate()` 丢弃 listing 并 abort inflight，下次访问像首次一样等待（`:96-98`）。
- api-key 路由在"开始/停止跟随 listing"的配置翻转时主动 invalidate（`llm-deepseek-api-key/src/index.ts:113-123`）。

### 2.4 目录合并与优先级：resolveListedCatalog

`packages/llm/llm-deepseek/src/listed-catalog.ts:103-164`。输入：上次成功 listing（可 undefined）、
内置/配置目录 `supported`、用户 `overrides`、路由输出上限、客户端版本。

- **无 listing**（未成功过 / 不跟随）：`resolution = supported + overrides`（`:119-122`）。
- **有 listing**：逐条目过版本门槛 `gateOf`（`:76-94`）——未声明 `min_version` 时**只有本 build 收录的模型才 offered**，
  其余 listed 模型拒绝（`unsupported`）；声明了 `min_version` 且本版本满足则放行（`upgrade-required` 拒绝否则）。
  可用条目按 `listed()` 分层（`:59-74`）：**listing 事实覆盖内置条目**——

```ts
// listed-catalog.ts:66-73（节选）
return layered(inherited, {
  ...entry.name === undefined ? {} : { name: entry.name },
  ...facts.contextWindow === undefined ? {} : { contextWindow: facts.contextWindow },
  ...facts.maxOutputTokens === undefined ? {} : { maxTokens: Math.min(routeMaxTokens, facts.maxOutputTokens) },
  …
})
```

  即 **listing 声明了 `context_window` 就用 listing 的；没声明则继承内置条目的值**。
- **用户 overrides 最后覆盖**：`withOverride`（`:107-118`）把 `modelOverrides.<id>` 的字段层叠在（listing 合并后的）
  条目上，非法 override 记诊断并放弃该 override。
- `resolution = offered + supported 中未被 listing offer 的条目`（`:160-163`）——请求解析目录比选择器目录宽：
  listing 暂时没 offer 的内置模型仍可解析（仍受 `admit` 的 refusals 约束，见 §2.5）。

### 2.5 两条路由的接线差异（official api-key / account）

**api-key 路由（`deepseek-official`）**——`packages/llm/llm-deepseek-api-key/src/`：

- **只有"官方 origin + 内置目录未定制"才跟随 listing**（`config.ts:55-60`）：

```ts
const listed = new URL(connection.baseURL).origin === OFFICIAL_ORIGIN && isBuiltInCatalog(connection.models)
return { ...connection, …, ...listed ? { listing: { url: modelListingURL(connection.baseURL), ...timing } } : {} }
```

  换了 baseURL（网关/自部署）或定制了 `models` 目录 → 没有 listing，纯静态配置 + `defaultContextWindow`。
- `connect(signal)`：`await listings.view(connection.listing, signal)` 后 `connectionOf` 合并目录；
  凭证查找失败（非 abort）时**不做门槛**，退回无 listing 视图（`index.ts:86-98`）。
- 同步 `options()` 路径只读 `listings.current()`，**不等待 I/O**（`index.ts:82-85`）。
- 这条路由的 `overrides` 恒为 `{}`（`index.ts:67`）——用户改容量走 `models` 目录编辑（设置页
  `DeepSeekModelsEditor.tsx:20,103-107` 可写 `contextWindow`），而定制 `models` 会关闭 listing 跟随。
- `admit`：请求前 `refuseListedModel`，被拒的 listed 模型抛 `CLIENT_UPGRADE_REQUIRED` / `MODEL_UNSUPPORTED`
  （`index.ts:100`；`listed-catalog.ts:172-186`）。

**account 路由（`deepseek-account`）**——`packages/llm/llm-deepseek-account/src/`：

- **总是跟随 listing**：`catalog.url = modelListingURL(protocol.baseURL)`（`config.ts:94`）；
  `models` 字段**不可配置**，显式配置会报错："the account /models listing supplies the catalog…
  adjust single models with modelOverrides.<model id>"（`config.ts:84-88`）。
- 用户覆盖走 `modelOverrides`（`config.ts:15-18,22-32`），在 `connectionOf` 里传入 `resolveListedCatalog`
  （`index.ts:58-72`）。`connect` 同样 `await catalog.view(...)`（`index.ts:89`）。

### 2.6 请求时解析链与触发时机

adapter 侧（`packages/llm/llm-deepseek/src/adapter.ts`）：

```ts
// adapter.ts:39-41
override async resolveModel(provider, model, signal) {
  return modelInfo(await this.connection(signal), provider, model)
}
// adapter.ts:50-54  prepareCall：同一 connection 快照 + admit 门槛
// adapter.ts:61-63  connection(signal) = dependencies.connect?.(signal) ?? options()
```

即 **每次 `resolveModel` / `prepareCall` 都触发一次 `connect`**：首次访问某 credential scope 时等待 listing
（≤ `modelsTimeoutMs`），之后读缓存立即返回。agent loop 每个 step 都 `prepareCall`（§4），所以容量解析是
**每请求步**发生的，不是 spawn 时一次性。

**DeepSeek 路由完整优先级链**（高 → 低）：

1. `modelOverrides.<id>.contextWindow`（仅 account 路由；api-key 路由等价物是定制 `models` 条目，但会关闭 listing）
2. listing 条目的 `context_window`（运行时发现，缓存 ≤10 分钟，失败保留 last-known-good）
3. 内置/配置目录条目的 `contextWindow`（官方模型 1,048,576）
4. 路由 `defaultContextWindow`（默认 **1,000,000**）——未收录 id 也走这里，解析永不因缺容量失败

---

## 3. pi-ai 多 provider 路由：安装目录 + profile 覆盖，请求路径零网络

`packages/llm/llm-pi-ai` 是通用多 provider adapter（包描述自称 "design-verification twin of dsh-llm-deepseek"），
backed by npm 依赖 `@earendil-works/pi-ai`。base bundle 挂载它但**不预置任何 provider profile**——
路由由用户设置（web Models 页）供给（`packages/bundle/base/cordis.patch.yml:129-136`）。

### 3.1 目录来源：@earendil-works/pi-ai 的静态 per-model 表

DSH 侧的目录读取（`packages/llm/llm-pi-ai/src/catalog.ts`）：

```ts
// catalog.ts:15
import { builtinProviders, getAllBuiltinModels, getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
// catalog.ts:217-220
export function catalogModels(provider: string): Map<string, Model<Api>> {
  if (!catalogProviders().has(provider)) return new Map()
  const models = getBuiltinModels(provider as BuiltinProvider) as Model<Api>[]
  return new Map(models.map(model => [model.id, model]))
}
```

`createModels` 用 pi-ai 的 `builtinModels(options)` 建集合后清空 provider，再按 profile 注册
（`models.ts:32-36`；`adapter.ts:302-311`）。

**依赖证据**（已安装 `@earendil-works/pi-ai@1.3.0`，声明范围 `^1.3.0`，
`packages/llm/llm-pi-ai/package.json` dependencies）：pi-ai 的目录是**生成的静态 JSON 表**，不是运行时发现——

- `dist/providers/deepseek.models.js:1-6`：`// This file is auto-generated by scripts/generate-models.ts`，
  数据来自 `./data/deepseek.json`，经 `flattenChatModelCatalog` 按条目 `id` 展平（`dist/model-catalog.js:1-9`）。
- `dist/providers/data/deepseek.json`：`id: deepseek-flash` → `contextWindow: 1000000, maxTokens: 384000`；
  `id: deepseek-v4-pro` 同值。
- `dist/providers/data/anthropic.json`：如 `claude-haiku-4-5` → `contextWindow: 200000, maxTokens: 64000`。

注意一个可核对的差异：**同一个 `deepseek-flash`，pi-ai 的 `deepseek` 路由（OpenAI-completions 协议）目录值是
1,000,000，而 DSH 自研 Messages 路由的内置目录是 1,048,576**（§2.1）——容量按精确路由各自所有，两条路由互不共享。

### 3.2 物化与优先级：resolveRouteModels

`packages/llm/llm-pi-ai/src/catalog.ts:858-987`。核心一行（`:931`）：

```ts
// catalog.ts:927-934
// Capacities fall back to the route's own defaults, so a model listing that
// discloses nothing but ids still yields a serviceable route. The fallback
// is a guess by construction, which is why it is a configurable route field
// rather than a constant buried here.
const contextWindow = entry.contextWindow ?? base?.contextWindow ?? request.defaultContextWindow
if (!Number.isInteger(contextWindow) || contextWindow <= 0) {
  invalid(provider, `model "${entry.id}" contextWindow must be a positive integer`)
}
```

三层语义：

1. **`entry.contextWindow`** —— profile 配置。`models` 列表条目，或 `modelOverrides.<id>`：
   无 `models` 时目录条目逐个变成 `{ id, ...overrides[id] }` 再走同一解析路径（`:898-900`）；
   `models` 与 `modelOverrides` 并存会被拒绝（`:879-882`）；`models` 列表**整体替换**服务目录（`:865-868`）。
2. **`base?.contextWindow`** —— 已安装 pi-ai 目录中同 id 条目（`defaults.get(entry.id)`，`:917`）。
3. **`request.defaultContextWindow`** —— 路由级兜底，`DEFAULT_CONTEXT_WINDOW = 1_000_000`
   （`config.ts:77-78`；schema 默认 `config.ts:363`；resolve 传入 `config.ts:513`）。
   注释明说这是"构造性的猜测"，所以做成可配置路由字段而非埋死的常量（`catalog.ts:927-930`；
   `config.ts:141-146` "A guess by construction, so a deployment whose gateway serves smaller models corrects it here"）。

校验失败抛 `PiAiCatalogError`；strict（设置写入）立即拒绝，deferred（存储配置读取）把坏模型留在
`modelErrors` 诊断里、不拖累同路由其他模型（`:962-973`；adapter 侧 `modelOf` 把诊断转成 `INVALID_CONFIG`，
`adapter.ts:323-333`）。**容量解析失败是配置错误，不是静默兜底**——与 DeepSeek 路由"任意 id 都给容量"相反，
pi-ai 路由上未配置的 id 直接 `UNKNOWN_MODEL`（`adapter.ts:328-331`）。

### 3.3 适配器快照与解析（无网络）

`packages/llm/llm-pi-ai/src/adapter.ts`：

- `current()` 按 **profiles Map 的引用同一性** memoize 快照；配置变化构建全新 `Models` 集合，
  已捕获快照的在途请求不受影响（`:302-311`；模块 doc `:1-27`）。
- `resolveModel` / `prepareCall` 只读快照（`:365-374,395-401`），容量直接取物化后的模型描述符：

```ts
// adapter.ts:383-392（节选）
return {
  provider, id: model, name: resolvedModel.name,
  inputModalities: [...resolvedModel.input],
  context: { contextWindow: resolvedModel.contextWindow },
  ...configuredMaxTokens === undefined ? {} : { defaultMaxTokens: configuredMaxTokens },
  …
}
```

**pi-ai 路由的请求路径没有任何容量探测网络调用**：容量在配置解析时物化，请求时纯内存读取。
`model.contextWindow` 还有一个流内消费点：传给 `toStreamChunks` 做 usage-based 溢出检测（`adapter.ts:483`，§5.2）。

### 3.4 设置页 discoverModels：草稿探测，不是运行时容量来源

`packages/llm/llm-pi-ai/src/discovery.ts` 的模块 doc 把边界写得很清楚（`:1-24`）：
catalog 路由**直接用安装目录回答、零网络**；只有目录不认识的路由（网关/自部署）才走 wire；
**两条路径都不是目录刷新，什么都不存储**——"cordis.patch.yml remains the only thing that decides what a route serves"。

机制（`discoverModels`，`:322-418`）：

- **catalog-first**：`request.provider` 命中安装目录 → 直接返回目录条目（含 `contextWindow`/`maxTokens`），
  理由是"pi-ai's registry… carries the capacities a listing endpoint would not disclose"（`:326-339`）。
- **wire 探测**：仅支持 4 种协议的 listing（`anthropic-messages` / `google-generative-ai` /
  `openai-completions` / `openai-responses`，`:43-48`）；未选协议的草稿按 OpenAI Chat Completions 问（`:347-353`）。
  URL（`:126-132`）：OpenAI 系 `{baseURL}/models`；Anthropic `{root}/v1/models?limit=1000`（归一化尾部 `/v1`，
  带 `anthropic-version: 2023-06-01` + `x-api-key`）；Gemini `{baseURL}/models?pageSize=1000`（`x-goog-api-key`）。
  Azure/Codex 等因认证形状不同被明确排除（`:34-41`）。
- **容量字段解析**（`readListing`，`:217-223`）：按序取第一个正整数——
  `contextWindow` → `context_window` → `context_length` → `max_input_tokens` → `limit.context`
  （覆盖 OpenAI/Anthropic 标准 `data[]` 与网关 enriched `models` map 两种形状，`:191-240`）。
  Gemini 读 `inputTokenLimit`（`:273`）。输出上限另有 6 个候选字段（`:224-231`）。
- **防护**：响应体 4 MiB 上限（声明长度预检 + 实读累计，超限拒绝而非截断，`:66,140-175`）；
  单页读取不翻页（`:53-57`）；坏行跳过不拒整个 listing（`:186-190`）；
  失败码 `DISCOVERY_FAILED` / `DISCOVERY_UNSUPPORTED` / `ABORTED`，401/403 提示检查 key（`:393-397`）。
- 运行时接缝侧：`LlmRuntime.discoverModels(settingsNs, request)` 明确"nothing here reads or writes settings or
  credentials… the reply is candidate metadata a surface may offer for adoption"（`packages/llm/llm/src/index.ts:606-647`），
  经 `@Remote` 暴露给设置页（`:657-670`）。

**adopt 才成为配置**：web Models 页 `ModelListEditor` 的 `adopt()` 把候选的 `contextWindow`/`maxTokens`/`input`
写进 profile `models` 草稿（`packages/client/ui-settings-models/src/client/ModelListEditor.tsx:142-150`），
用户已调过的行优先于 provider 数字（`:267-268`），`adoptPicked` 提交（`:277-281`）。
容量输入框的占位提示硬编码为 `1M` / `128K`，注释说明与 llm-pi-ai 内置默认对齐（`:120-128`）。
DeepSeek 路由的目录编辑器同样可写 `contextWindow`（`DeepSeekModelsEditor.tsx:20,103-107,232`）。

---

## 4. 触发时机、缓存与失败路径总表

**触发时机**：agent loop 每个 step 的 `prepareRequest` 调 `llm.prepareCall`
（`packages/core/agent-loop/src/agent.ts:619-659`，调用点 `:650`）——容量解析是**每请求步**的，
不是 spawn 时一次。解析出的容量随 `request/context` 事件**持久化进 session log**（仅当 provider/model/容量/
systemPromptUpdate 变化时追加，`agent.ts:715-729`；事件类型 `RequestContext.contextWindow?`，
`packages/core/session/src/types.ts:259-269`）。切换模型时 compaction 还会对新目标额外做一次
`resolveModelInfo`（§5.1 的 model-switch 触发器）。

| 维度 | DeepSeek Messages 路由 | pi-ai 路由 |
|---|---|---|
| 运行时网络发现 | 有：`GET {origin}/models`（api-key 仅官方 origin+内置目录；account 总是） | **无**（请求路径纯内存） |
| 首次触发 | 首次 `connect`/`view` 等待 load，≤5s deadline | 配置加载/更新时物化目录 |
| 缓存 | credential-scoped listing cache：single-flight、10min 自动刷新、last-known-good | profiles 引用同一性 memoize 快照；配置变更换新集合 |
| 发现失败 | 保留上次成功 listing；从未成功 → 内置目录（warn 一次） | 不适用；配置非法 → `PiAiCatalogError`/`modelErrors`/`INVALID_CONFIG` |
| 容量缺失 | 不会缺失：未收录 id 落 `defaultContextWindow`（1M） | 未配置 id → `UNKNOWN_MODEL`；listed-but-uncatalogued 落路由默认 1M |
| 接缝校验 | `normalizeModelInfo`：非正整数 → `INVALID_MODEL_CONTEXT`（llm/index.ts:813-819） | 同左 |
| 变更通知 | listing 变化 → `llm/models-updated`（host.ts:32） | 配置更新 → `registration.replace(routes)` 重新注册（`llm-pi-ai/src/index.ts:331-340`），触发 `llm/adapters-updated`（types.ts:13-31） |

---

## 5. 消费点

### 5.1 压缩（compaction）阈值 —— 容量的主要决策消费

`packages/compaction/compaction-basic/src/index.ts:345-360`：压力检查**实时**调
`ctx.llm.resolveModelInfo(target.provider, target.model)`，容量缺失直接抛错（不猜）：

```ts
// index.ts:348-360（节选）
if (info.context === undefined) {
  throw new TargetPressureConfigError(targetKey,
    `compaction-basic: no context capacity for ${targetKey}; configure contextWindow on that adapter model`)
}
const spec = resolveCompactSpec(policy, info.context.contextWindow,
  reservedCompletionTokens(header, info.defaultMaxTokens))
if (measurement.totalTokens < spec.thresholdTokens) return null
```

预算公式（`compaction-basic/src/config.ts:153-213`）：

- `messageBudget = contextWindow - reservedCompletionTokens`；输出预留 =
  `header.config.maxTokens ?? info.defaultMaxTokens ?? 0`（`index.ts:68-70`）。
- `thresholdTokens = floor(min(contextWindow × thresholdRatio, messageBudget - headroomTokens))`（`:191-194`）。
- `retainTokens = floor(messageBudget × retainRatio)` 或显式值（`:195-197`）。
- 默认：`thresholdRatio = 0.8`、`retainRatio = 0.16`（`config.ts:20-23`）、`headroomTokens = 65,536`（`config.ts:75`）。
  预算非正 → `TargetPressureConfigError`，报错文案直接指导"configure the adapter model's contextWindow…"（`:172-189`）。

三个触发器都消费同一容量解析：

1. **step 间压力**：`agent/pre-step` → `compactIfNeeded('pressure')`（`index.ts:172-190`）；
   `TargetPressureConfigError` 每目标 warn 一次后**继续 turn**（`:180-187`）。
2. **模型切换**：`agent/request` prepend listener 对**新目标**定价，必要时先压缩；失败抛
   `MODEL_SWITCH_COMPACTION_FAILED`，保留旧模型（`index.ts:198-218`）。
3. **上下文溢出恢复**：`agent/request-error` 收到 `CONTEXT_WINDOW_EXCEEDED` → `compactIfNeeded('context-overflow')`，
   绕过正常阈值强制压缩后重试，受 `maxOverflowRetries` 限制（`index.ts:228-272`）。

### 5.2 溢出检测（usage-based）

pi-ai 流翻译把容量传给 `mapStopReason`：`stop` 但 usage 超过 `contextWindow`、或零输出 `length` 且 input 填满窗口
→ `CONTEXT_WINDOW_EXCEEDED` finish error（`packages/llm/llm-pi-ai/src/stream.ts:78-99,232`；
`isContextOverflow` 来自 pi-ai `utils/overflow`，`stream.ts:14`；adapter 传入点 `adapter.ts:483`）。
DeepSeek 路由则按错误文本分类（`packages/llm/llm-deepseek/src/transport.ts:34`）。
两者汇入 §5.1 的溢出恢复。pi-ai 依赖的 `utils/overflow.js` 还维护了一张各 provider 溢出措辞的正则表
（Anthropic "prompt is too long"、OpenAI "exceeds the context window" 等，含 z.ai/Xiaomi 的静默截断检测）——
这是**错误识别**，不是容量来源。

### 5.3 context usage 显示（ContextMeter）

容量经 `request/context` 事件进入 token-meter 的 `contextPressure` projection：
**分子分母是独立的 last-wins 槽位**——最新 usage 样本供 `pressureTokens`，最新 `request/context` 记录供
`contextWindow`（`packages/llm/token-meter/src/usage-projection.ts:146-155,175-185`；view 合成
`projectedTokens = pressureTokens + surfaceDelta`，`:204-210`）。投影词汇明确这不是原子观测：
切换模型可能短暂配对"新容量 + 旧压力"，是有意取舍（`projection.ts:22-50`）。

UI：`ContextMeter` 读 `useProjection('contextPressure')`，在 provider 同时报告压力与容量前不渲染
（`packages/client/ui-conversation/src/client/skeleton/ContextMeter.tsx:1-5,57,143`）；
百分比 = `min(100, round(usedTokens / contextWindow × 100))`，usedTokens 优先 `projectedTokens`
（`context-occupancy.ts:15-25`）。README 强调占用率只是参考值，**compaction 决策读 `measure()` 而非占用率**
（`token-meter/README.md:68`）。

### 5.4 其他消费点

- **跨会话引用字节预算**：`maxReferenceBytes = max(DEFAULT_MAX_REFERENCE_BYTES,
  floor(contextWindow × 4 × referenceContextFraction))`——4 bytes/token 是 sizing 启发式；
  无 adapter/无容量时用默认字节数（`packages/context/session-reference/src/index.ts:400-408`）。
- **请求输出预留**：`defaultMaxTokens`（与容量同批解析）参与 compaction 的输出预留（§5.1）；
  pi-ai 侧只有**显式配置**的 maxTokens 才成为请求默认，目录能力值不会（`catalog.ts:939-941`；`adapter.ts:380-382`）。

---

## 6. 不同模型/路由的差异与未知模型默认值

- **产品默认**：base bundle 的 `agent-default-model` = `deepseek-official/deepseek-flash`
  （`packages/bundle/base/cordis.patch.yml:90-94`）；挂载 `llm-pi-ai`（`:135-136`）、
  `llm-deepseek-api-key`（`:546-547`）、`llm-deepseek-account`（`:549-550`）。
  即默认场景走 §2 的 listing 链路，官方模型容量 1,048,576（listing 未成功时内置同值）。
- **同名模型不同路由容量不同**：`deepseek-flash` 在 DSH Messages 路由是 1,048,576，在 pi-ai `deepseek`
  路由目录是 1,000,000（§3.1 依赖证据）——容量按精确路由所有，没有跨路由共享表。
- **未知模型兜底**：
  - DeepSeek 路由：任意未收录 id → `defaultContextWindow`，默认 **1,000,000**（`model-info.ts:69-79`；`defaults.ts:6`）。
    listing 中本 build 不认识的模型另有版本门槛拒绝（`listed-catalog.ts:76-94`），但那是**可用性**门槛，不是容量解析。
  - pi-ai 路由：目录路由上未配置 id → `UNKNOWN_MODEL` 错误（`adapter.ts:328-331`）；
    手工声明路由（网关）的模型若只写 id 不写容量 → 路由 `defaultContextWindow`，默认 **1,000,000**
    （`catalog.ts:931`；`config.ts:78`）。
- **transport 差异**：DSH 的"多 transport"体现在 adapter 家族（自研 Messages fetch vs pi-ai 库）与 pi-ai 内部协议
  （anthropic-messages/openai-completions/openai-responses/google 等）。**容量获取机制按 adapter 家族分**，
  不按 pi-ai 内部协议分——所有 pi-ai 协议共用同一静态目录+覆盖链；运行时 listing 发现只存在于 DeepSeek Messages 家族。
  设置页探测则按协议区分 listing 端点与字段形状（§3.4）。

---

## 7. 对 CRW native provider 的对照启示（分析，非 DSH 事实）

> 本节是本仓（claude-react-web）视角的对比分析。CRW 侧依据：`server/providers/native/model-context.ts`（已读）
> 与 CLAUDE.md 的 native context capacity 描述；DSH 侧依据上文各节。

CRW 的 `NativeModelContextResolver`（`server/providers/native/model-context.ts:42-115`）走
**profile override（`profile.modelContextWindows[model]`，`:53-56`）→ current-transport discovery
（`AnthropicModelDiscovery.retrieve`，`:81-84`）→ 200K fallback（`:4,38-40`）**，缓存按 profile WeakMap +
`[baseUrl, model]` key（`:45,64`），成功 TTL 5 分钟、失败冷却 30s（`:6-7`），single-flight + last-known-good（`:72-114`）。

**同构之处**：

1. 容量按**精确路由**所有，override > 发现 > 兜底的三层链两边一致。
2. 缓存都是 single-flight + last-known-good + 失败退避，发现失败不阻塞请求。
3. 都把容量当"参考/决策输入"而非计费事实（DSH token-meter README:68；CRW 的 usage 显示同理）。

**差异与可借鉴点**：

1. **兜底值**：CRW 200K（Claude 系默认）vs DSH 1M（DeepSeek V4 系默认）——兜底应跟随产品默认模型族，
   两边都是"构造性猜测"，DSH 把它做成可配置路由字段并写明理由（`catalog.ts:927-930`），CRW 的
   `DEFAULT_CONTEXT_WINDOW` 目前是常量。
2. **发现的 richness**：DSH 的 `/models` listing 解码一整组能力（modalities、prompt/tool update 模式、
   版本门槛、badge），容量只是其中一个字段，且**listing 事实层叠在内置目录上**（缺失字段继承内置知识）；
   CRW discovery 只取一个数字。DSH 的"发现结果不覆盖内置知识、只覆盖其声明的字段"是值得借鉴的合并语义。
3. **静态目录路线**：DSH pi-ai 家族证明"安装时静态目录 + 配置覆盖、请求路径零网络"是可行且更省的设计；
   CRW 每个非 override 路由都要探测端点。对已知模型族，静态表 + 探测校正可能比纯探测更稳。
4. **持久化**：DSH 把容量写进 session log（`request/context`），断线重放/离线投影都能恢复分母；
   CRW 的 capacity metadata 不进 native session log（CLAUDE.md），重连后依赖重新解析。
5. **缺失容量的行为**：DSH compaction 对无容量目标 fail-loud（`TargetPressureConfigError`）但 warn-once 继续 turn；
   DeepSeek 路由解析层永不缺容量（兜底 1M），pi-ai 路由缺配置直接 `UNKNOWN_MODEL`。
   CRW 的 threshold 0 语义（无可行主动压缩）与 DSH 的"预算非正即报错"是两种不同的降级哲学。
6. **首访等待**：DSH listing 首访有显式 5s deadline（`modelsTimeoutMs`），超时即用内置目录；
   CRW resolver 首访 await discovery（`model-context.ts:81`），超时控制取决于 discovery 实现本身。

---

## 8. 关键文件索引

| 关注点 | 文件（DSH 仓库相对路径） |
|---|---|
| 容量词汇 / 解析结果 / 发现候选 | `packages/llm/llm/src/types.ts:336-352,387-391,453-465` |
| 运行时接缝（resolveModelInfo / prepareCall / discoverModels） | `packages/llm/llm/src/index.ts:305-310,606-647,775-819,975-1033` |
| DeepSeek 内置目录 / 默认值 | `packages/llm/llm-deepseek/src/models.ts:4-23`；`defaults.ts:5-8` |
| DeepSeek 精确模型解析 | `packages/llm/llm-deepseek/src/model-info.ts:64-103` |
| DeepSeek /models 请求与解码 | `packages/llm/llm-deepseek/src/listing.ts:24-26,98-101,172-229,241-269` |
| DeepSeek listing 缓存 / 时机 | `packages/llm/llm-deepseek/src/listing-cache.ts:49-202`；`listing-config.ts:6-19` |
| DeepSeek 目录合并 / 版本门槛 | `packages/llm/llm-deepseek/src/listed-catalog.ts:59-94,103-164,172-186` |
| official / account 路由接线 | `packages/llm/llm-deepseek-api-key/src/{index.ts:55-123,config.ts:55-60}`；`packages/llm/llm-deepseek-account/src/{index.ts:51-98,config.ts:84-97}` |
| pi-ai 目录物化（三层链） | `packages/llm/llm-pi-ai/src/catalog.ts:217-220,858-987`（核心 `:931`） |
| pi-ai 路由默认值 / profile schema | `packages/llm/llm-pi-ai/src/config.ts:77-81,141-146,355-365,505-515` |
| pi-ai adapter 快照 / 解析 | `packages/llm/llm-pi-ai/src/adapter.ts:302-333,365-401,483` |
| pi-ai 设置页发现 | `packages/llm/llm-pi-ai/src/discovery.ts:43-48,126-132,191-240,258-283,322-418` |
| 发现结果 adopt 进配置 | `packages/client/ui-settings-models/src/client/ModelListEditor.tsx:120-150,267-281` |
| 每步解析 / request/context 持久化 | `packages/core/agent-loop/src/agent.ts:619-659,715-729`；`packages/core/session/src/types.ts:259-269` |
| compaction 阈值 / 触发器 | `packages/compaction/compaction-basic/src/index.ts:68-70,172-272,345-360`；`config.ts:20-23,75,153-213` |
| 溢出检测 | `packages/llm/llm-pi-ai/src/stream.ts:78-99,232`；`packages/llm/llm-deepseek/src/transport.ts:34` |
| usage 投影 / UI | `packages/llm/token-meter/src/usage-projection.ts:146-210`；`projection.ts:22-50`；`packages/client/ui-conversation/src/client/{skeleton/ContextMeter.tsx:57,143,context-occupancy.ts:15-25}` |
| 产品默认路由 / 挂载 | `packages/bundle/base/cordis.patch.yml:90-94,129-136,546-550` |
| pi-ai 静态目录（依赖证据，1.3.0） | `node_modules/.pnpm/@earendil-works+pi-ai@1.3.0_*/node_modules/@earendil-works/pi-ai/dist/providers/data/{deepseek,anthropic}.json`；`dist/model-catalog.js:1-9` |

---

## 9. 追问补查：DSH 是否提供用户调整 Context Size 的能力（2026-11-25）

**结论：提供，但入口按路由分三种**——pi-ai 家族与 official api-key 路由有设置页 UI 编辑器；
产品默认的 account 路由**只有配置文件覆盖，明确不提供 UI 编辑器**。三条入口的写入物都位于
各自解析链的最顶层（§2.4 / §3.2），改的是"用户声明"，不是发现结果本身。

### 9.1 pi-ai 家族（含自定义 provider）：设置页逐模型编辑

- `ModelListEditor` 每个模型行有 `contextWindow` 输入框
  （`packages/client/ui-settings-models/src/client/ModelListEditor.tsx:366-369`，
  `editCapacity(index, 'contextWindow', text)`，`:187-190`）。
- 支持 K/M 简写（`256K` / `1M`）：`parseCapacity`/`formatCapacity` 定义在
  `DeepSeekModelsEditor.tsx:22-40`，两个编辑面共享同一套 K/M 词汇
  （`ModelListEditor.tsx:130-139` 注释）。存储值仍是纯 token 数。
- **留空 = 继承下层**（不是 0）：空字段从 profile 里删除而非写入
  （`ModelListEditor.tsx:195-210` `patch` 的 cleared 逻辑）；placeholder 提示继承值 `1M`（`:125-128`）。
- 写入 profile 的 `models` 数组：`ProviderEditor.tsx:470-479`
  （`schema.setPath(current, ['models'], next)`；reset = `deletePath`，移除覆盖而非复制默认值）。
- adopt 发现候选时携带其公布的 `contextWindow`（`ModelListEditor.tsx:142-150`）。
- 运行时生效位置：§3.2 三层链顶层 `entry.contextWindow ?? base?.contextWindow ?? request.defaultContextWindow`。

### 9.2 official api-key DeepSeek 路由：设置页编辑 advisory catalog

- `DeepSeekModelsEditor`——"Curated editor for the direct DeepSeek adapter's advisory model catalog"
  （`DeepSeekModelsEditor.tsx:1-6`），可写字段 `id | name | contextWindow | maxTokens`（`:20`）。
- 首次编辑前显示继承容量；**首次编辑才物化用户覆盖，reset 移除覆盖**而非把默认值抄进覆盖（`:2-5`）。
- 校验：正整数，非法值在任何写入前被 `validateDeepSeekModels` 拒绝（`:103-105`）。
- 副作用见 §2.5：内置目录被定制后，api-key 路由不再跟随运行时 listing
  （`packages/llm/llm-deepseek-api-key/src/config.ts:55`）——即 UI 改容量会同时切断该路由的自动发现。

### 9.3 account 路由（产品默认）：仅配置文件，明确无 UI 编辑器

- 入口是 `modelOverrides.<model id>.contextWindow`，写
  `$DSH_HOME/profiles/<profile>/cordis.patch.yml`，**下一次请求即生效**
  （`packages/llm/llm-deepseek-account/README.zh.md:40-51`，示例 `contextWindow: 524288`）。
- 覆盖作用在 listing + 内置目录之上；未设置字段沿用下层；**不能新增模型、不能让被拒绝的模型变可用**；
  覆盖不受 listing 声明的能力约束（超出服务端限制由服务端拒绝）（`README.zh.md:40`）。
- 原文："模型页不为此路由提供编辑器"（`README.zh.md:40`）；schema 侧 `models` 字段加载即报错并提示改用
  `modelOverrides`（`packages/llm/llm-deepseek-account/src/config.ts:85-87`）。
- 覆盖指向未知/被拒绝的模型时，成为模型页上该提供方的诊断信息（`README.zh.md:40`）。