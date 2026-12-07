// Account info surfaced from the SDK's Query.accountInfo() control request
// (the data behind the CLI's account line: who is logged in, which auth
// backend is active). Browser-safe, SDK-agnostic: the server narrows the
// raw SDK response through coerceAccountInfo before it goes over the wire,
// so the client renders a guaranteed-clean shape.

/** Mirrors the SDK's AccountInfo (all fields optional — a third-party /
 *  gateway session reports little beyond apiProvider). */
export interface AccountInfoData {
  email?: string
  organization?: string
  subscriptionType?: string
  /** Where the auth token came from ('oauth', 'apiKey', …) — first-party
   *  sessions only. */
  tokenSource?: string
  apiKeySource?: string
  /** Active API backend. First-party OAuth login only applies when
   *  'firstParty'; for the others the remaining fields are absent and auth
   *  is external (AWS creds, gcloud ADC, …). 'gateway' means the CLI is
   *  authenticated against an enterprise gateway. */
  apiProvider?: 'firstParty' | 'bedrock' | 'vertex' | 'foundry' | 'anthropicAws' | 'mantle' | 'gateway'
}

const API_PROVIDERS = new Set([
  'firstParty', 'bedrock', 'vertex', 'foundry', 'anthropicAws', 'mantle', 'gateway',
])

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v : undefined
}

/** Defensive narrowing of an unknown SDK response into AccountInfoData.
 *  Non-string / empty fields are dropped rather than passed through; an
 *  entirely malformed value collapses to undefined. */
export function coerceAccountInfo(v: unknown): AccountInfoData | undefined {
  if (typeof v !== 'object' || v === null) return undefined
  const r = v as Record<string, unknown>
  const out: AccountInfoData = {}
  for (const key of ['email', 'organization', 'subscriptionType', 'tokenSource', 'apiKeySource'] as const) {
    const s = str(r[key])
    if (s !== undefined) out[key] = s
  }
  if (typeof r.apiProvider === 'string' && API_PROVIDERS.has(r.apiProvider)) {
    out.apiProvider = r.apiProvider as AccountInfoData['apiProvider']
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** Display keys for AccountInfoData.apiProvider. The UsagePanel resolves them
 *  through `useT('settingsPanel')`, so shared keeps no dictionary import. */
export type AccountProviderLabelKey =
  | 'panel.usage.provider.firstParty'
  | 'panel.usage.provider.bedrock'
  | 'panel.usage.provider.vertex'
  | 'panel.usage.provider.foundry'
  | 'panel.usage.provider.anthropicAws'
  | 'panel.usage.provider.mantle'
  | 'panel.usage.provider.gateway'

export const ACCOUNT_PROVIDER_LABEL_KEYS: Record<
  NonNullable<AccountInfoData['apiProvider']>,
  AccountProviderLabelKey
> = {
  firstParty: 'panel.usage.provider.firstParty',
  bedrock: 'panel.usage.provider.bedrock',
  vertex: 'panel.usage.provider.vertex',
  foundry: 'panel.usage.provider.foundry',
  anthropicAws: 'panel.usage.provider.anthropicAws',
  mantle: 'panel.usage.provider.mantle',
  gateway: 'panel.usage.provider.gateway',
}
