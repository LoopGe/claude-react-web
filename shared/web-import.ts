// 桌面版"从网页版导入"的线上形状。server 与 client 共用。
//
// 枚举只回屏幕真正渲染的字段——不是源文件的完整镜像：模型分组 / recap /
// commit 模型只由服务端在导入时读取，界面不展示，所以不上线；MCP 只带
// 行上要显示的几个键（值 / 密钥永不出现）。

import type { ProviderProtocol } from './profile.js'

export interface WebImportCredentialsView {
  /** 源 active profile 里**至少有一个**可写字段（token / baseUrl / 模型列表 /
   *  模型分组 / recap / commit 模型）。false ⇒ 这一行导不进任何东西：客户端
   *  按"不可用"渲染（压暗 + 禁用 + 一行原因），且不进任何一次提交。
   *  与写入侧 `imported` 的判据是同一个函数（server/web-import.ts 的
   *  hasUsableProfileFields），两处不允许各判一遍。 */
  available: boolean
  hasToken: boolean
  profileName: string
  /** maskToken() 的结果；源没有 token 时省略。 */
  authTokenMasked?: string
  baseUrl: string
  /** 源 profile 的接口协议（解析值）：导入时与凭证一起写入目标 profile，
   *  界面在元信息行展示。 */
  protocol: ProviderProtocol
  /** 源里确实有可用模型列表时的条数；源没有（或整条活不过 coercion）时省略——
   *  那时的 modelList 是 fallback，条数不是用户的，显示出来就是谎报。 */
  modelCount?: number
}

export interface WebImportMcpView {
  name: string
  type: 'stdio' | 'sse' | 'http'
  command?: string
  url?: string
  envKeys?: string[]
  /** 桌面版已经有一台同名服务器 → 行上显示 Already exists。 */
  exists: boolean
  importErrors: string[]
}

export interface WebImportEnumeration {
  /** 服务端实际探测的目录（不是猜的路径）。 */
  sourceDir: string
  /** 可移植文件里至少有一个存在。false = 没有可导入的东西。 */
  exists: boolean
  credentials: WebImportCredentialsView | null
  /** 读源 config.json 失败时的原始错误；与 credentials: null 同时出现。 */
  credentialsError?: string
  mcp: WebImportMcpView[]
  /** 读源 mcp-config.json 失败时的原始错误；与 mcp: [] 同时出现。
   *  逐栏失败隔离——它坏掉不影响凭证那一栏。 */
  mcpError?: string
}

export interface WebImportCredentialsResult {
  imported: boolean
  /** 写入后镜像 GET /config 的 configured —— 客户端据此决定是否收尾。 */
  configured: boolean
}

export interface WebImportCollectionResult {
  imported: string[]
  skipped: string[]
  failed: Array<{ name: string; error: string }>
}

export interface WebImportResult {
  credentials: WebImportCredentialsResult | null
  mcp: WebImportCollectionResult
}
