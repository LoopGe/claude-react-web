import { createLogger } from '../../log.js'
import { positiveTokenCount, type NativeModelFacts } from '../../../shared/model-facts.js'
import type { NativeModelDiscovery, NativeModelRoute } from './model-context.js'

const DISCOVERY_TIMEOUT_MS = 5_000
const MAX_DETAIL_RESPONSE_BYTES = 64 * 1024
const MAX_LISTING_RESPONSE_BYTES = 512 * 1024
const log = createLogger('native-model-discovery')

/** One discovery failure. `status` lets the resolver distinguish "this surface
 *  is not implemented" (404/405 → try the listing) from a credential or
 *  transport failure (keep the last-known-good facts and cool down). */
export class DiscoveryFailure extends Error {
  readonly status?: number

  constructor(message: string, status?: number) {
    super(message)
    this.status = status
  }
}

function diagnosticBaseUrl(baseUrl: string): string {
  try {
    return new URL(baseUrl).origin
  } catch {
    return '<invalid-url>'
  }
}

function cancelResponseBody(response: Response): void {
  if (response.body) void response.body.cancel().catch(() => undefined)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Decode the two facts from one model object. Both the Anthropic API names
 *  (`max_input_tokens` / `max_tokens`) and the DSH listing names
 *  (`context_window` / `max_output_tokens`) are accepted; every field is
 *  validated independently, and a missing/invalid field is simply absent. */
export function decodeModelFacts(raw: Record<string, unknown>): NativeModelFacts | undefined {
  const contextWindow = positiveTokenCount(raw.max_input_tokens) ?? positiveTokenCount(raw.context_window)
  const maxOutputTokens = positiveTokenCount(raw.max_tokens) ?? positiveTokenCount(raw.max_output_tokens)
  if (contextWindow === undefined && maxOutputTokens === undefined) return undefined
  return {
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
  }
}

async function readBoundedBody(response: Response, signal: AbortSignal, maxBytes: number, label: string): Promise<string> {
  if (!response.body) throw new DiscoveryFailure(`Anthropic model discovery returned an empty ${label} body`)
  const reader = response.body.getReader()
  const onAbort = () => {
    void reader.cancel().catch(() => undefined)
  }
  signal.addEventListener('abort', onAbort, { once: true })
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const next = await reader.read()
      if (signal.aborted) throw new DiscoveryFailure('Anthropic model discovery timed out')
      if (next.done) break
      if (total + next.value.byteLength > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new DiscoveryFailure(`Anthropic model discovery ${label} exceeded ${Math.floor(maxBytes / 1024)} KiB`)
      }
      chunks.push(next.value)
      total += next.value.byteLength
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
    reader.releaseLock()
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(bytes)
}

export class AnthropicModelDiscovery implements NativeModelDiscovery {
  private readonly fetchFn: typeof fetch

  constructor(opts: { fetchFn?: typeof fetch } = {}) {
    this.fetchFn = opts.fetchFn ?? fetch
  }

  /** Exact-model facts. A 404/405 means the detail surface is not implemented;
   *  the resolver then asks for the listing. */
  async retrieve(route: NativeModelRoute): Promise<NativeModelFacts | undefined> {
    return this.withDeadline(route, 'model', (signal) => this.requestDetail(route, signal))
  }

  /** Route listing, exact id → facts. Optional on the interface so a custom
   *  test discovery can omit it (no fallback source). */
  async listing(route: NativeModelRoute): Promise<ReadonlyMap<string, NativeModelFacts> | undefined> {
    return this.withDeadline(route, 'listing', (signal) => this.requestListing(route, signal))
  }

  private async withDeadline<T>(
    route: NativeModelRoute,
    label: string,
    request: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController()
    const baseUrl = diagnosticBaseUrl(route.baseUrl)
    let rejectDeadline!: (reason: DiscoveryFailure) => void
    const deadline = new Promise<never>((_resolve, reject) => {
      rejectDeadline = reject
    })
    const timeout = setTimeout(() => {
      controller.abort()
      rejectDeadline(new DiscoveryFailure('Anthropic model discovery timed out'))
    }, DISCOVERY_TIMEOUT_MS)
    timeout.unref()
    try {
      return await Promise.race([request(controller.signal), deadline])
    } catch (error) {
      if (controller.signal.aborted) {
        log.debug(`provider=${route.providerId} baseUrl=${baseUrl} model=${route.model} ${label}=fallback reason=timeout`)
        throw new DiscoveryFailure('Anthropic model discovery timed out')
      }
      if (error instanceof DiscoveryFailure) {
        log.debug(`provider=${route.providerId} baseUrl=${baseUrl} model=${route.model} ${label}=fallback reason=${error.message}`)
        throw error
      }
      log.debug(`provider=${route.providerId} baseUrl=${baseUrl} model=${route.model} ${label}=fallback reason=request-error`)
      throw new DiscoveryFailure('Anthropic model discovery request failed')
    } finally {
      clearTimeout(timeout)
    }
  }

  private async requestDetail(route: NativeModelRoute, signal: AbortSignal): Promise<NativeModelFacts | undefined> {
    const { authToken } = route.credentials()
    if (!authToken) throw new DiscoveryFailure('Anthropic model discovery credentials are unavailable')
    const response = await this.fetchFn(`${route.baseUrl}/v1/models/${encodeURIComponent(route.model)}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${authToken}`,
        'anthropic-version': '2023-06-01',
      },
      redirect: 'error',
      signal,
    })
    if (signal.aborted) {
      cancelResponseBody(response)
      throw new DiscoveryFailure('Anthropic model discovery timed out')
    }
    if (!response.ok) {
      const status = response.status
      cancelResponseBody(response)
      throw new DiscoveryFailure(`Anthropic model discovery returned HTTP ${status}`, status)
    }
    const text = await readBoundedBody(response, signal, MAX_DETAIL_RESPONSE_BYTES, 'model')
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      throw new DiscoveryFailure('Anthropic model discovery returned invalid JSON')
    }
    if (!isObject(body)) return undefined
    if ('id' in body && body.id !== route.model) return undefined
    return decodeModelFacts(body)
  }

  private async requestListing(route: NativeModelRoute, signal: AbortSignal): Promise<ReadonlyMap<string, NativeModelFacts> | undefined> {
    const { authToken } = route.credentials()
    if (!authToken) throw new DiscoveryFailure('Anthropic model discovery credentials are unavailable')
    const response = await this.fetchFn(`${route.baseUrl}/v1/models`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${authToken}`,
        'anthropic-version': '2023-06-01',
      },
      redirect: 'error',
      signal,
    })
    if (signal.aborted) {
      cancelResponseBody(response)
      throw new DiscoveryFailure('Anthropic model discovery timed out')
    }
    if (!response.ok) {
      const status = response.status
      cancelResponseBody(response)
      throw new DiscoveryFailure(`Anthropic model discovery returned HTTP ${status}`, status)
    }
    const text = await readBoundedBody(response, signal, MAX_LISTING_RESPONSE_BYTES, 'listing')
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      throw new DiscoveryFailure('Anthropic model discovery returned invalid JSON')
    }
    const entries = Array.isArray(body)
      ? body
      : isObject(body) && Array.isArray(body.data)
        ? body.data
        : undefined
    if (entries === undefined) throw new DiscoveryFailure('Anthropic model discovery listing returned no data array')
    const facts = new Map<string, NativeModelFacts>()
    for (const raw of entries) {
      if (!isObject(raw)) continue
      const id = raw.id
      if (typeof id !== 'string' || id === '') continue
      const decoded = decodeModelFacts(raw)
      if (decoded !== undefined) facts.set(id, decoded)
    }
    return facts
  }
}