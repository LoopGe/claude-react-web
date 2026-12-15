import type { ProviderProfile } from '../../../shared/profile.js'
import { isPositiveTokenCount, type NativeModelFacts } from '../../../shared/model-facts.js'
import { AnthropicModelDiscovery, DiscoveryFailure } from './model-discovery.js'

export type { NativeModelFacts } from '../../../shared/model-facts.js'

export const DEFAULT_CONTEXT_WINDOW = 1_000_000

const SUCCESS_TTL_MS = 5 * 60_000
const FAILURE_COOLDOWN_MS = 30_000

export interface NativeModelRoute {
  profile: ProviderProfile
  providerId: string
  baseUrl: string
  model: string
  /** The dialect model discovery may speak: only 'anthropic-messages' has a
   *  discovery surface; 'openai-chat' skips discovery (overrides/defaults). */
  api: 'anthropic-messages' | 'openai-chat'
  credentials: () => { baseUrl: string; authToken: string }
}

export interface NativeModelContext {
  contextWindow: number
  source: 'override' | 'endpoint' | 'fallback'
}

export interface NativeModelDiscovery {
  /** Exact-model facts. A 404/405 means the detail surface is not implemented;
   *  the resolver then asks for the listing. */
  retrieve(route: NativeModelRoute): Promise<NativeModelFacts | undefined>
  /** Route listing, exact id → facts. Optional: a discovery without it has no
   *  listing fallback. */
  listing?(route: NativeModelRoute): Promise<ReadonlyMap<string, NativeModelFacts> | undefined>
}

interface CacheEntry {
  lastGood?: NativeModelFacts
  expiresAt: number
  nextRetryAt: number
  inFlight?: Promise<NativeModelFacts | undefined>
}

/** One listing cache per (profile, baseUrl): a network without the detail
 *  surface should not re-fetch the whole listing once per model. */
interface ListingEntry {
  lastGood?: ReadonlyMap<string, NativeModelFacts>
  expiresAt: number
  nextRetryAt: number
  inFlight?: Promise<ReadonlyMap<string, NativeModelFacts> | undefined>
}

/** Validate a facts object field by field; an invalid field is dropped. */
function confirmedFacts(facts: NativeModelFacts | undefined): NativeModelFacts | undefined {
  if (facts === undefined) return undefined
  const contextWindow = facts.contextWindow
  const maxOutputTokens = facts.maxOutputTokens
  const keepContext = isPositiveTokenCount(contextWindow)
  const keepOutput = isPositiveTokenCount(maxOutputTokens)
  if (!keepContext && !keepOutput) return undefined
  return {
    ...(keepContext ? { contextWindow } : {}),
    ...(keepOutput ? { maxOutputTokens } : {}),
  }
}

export class NativeModelContextResolver {
  private readonly discovery: NativeModelDiscovery
  private readonly now: () => number
  private readonly defaultContextWindow: () => number
  private readonly profiles = new WeakMap<ProviderProfile, Map<string, CacheEntry>>()
  private readonly listings = new WeakMap<ProviderProfile, Map<string, ListingEntry>>()

  constructor(opts: {
    discovery?: NativeModelDiscovery
    now?: () => number
    /** Live getter for the fallback window (config reload-safe, like the
     *  host config port). Absent = DEFAULT_CONTEXT_WINDOW. */
    defaultContextWindow?: () => number
  } = {}) {
    this.discovery = opts.discovery ?? new AnthropicModelDiscovery()
    this.now = opts.now ?? Date.now
    this.defaultContextWindow = opts.defaultContextWindow ?? (() => DEFAULT_CONTEXT_WINDOW)
  }

  private fallback(): NativeModelContext {
    const value = this.defaultContextWindow()
    return {
      contextWindow: isPositiveTokenCount(value) ? value : DEFAULT_CONTEXT_WINDOW,
      source: 'fallback',
    }
  }

  /** The freshest cached facts for this exact route, without network I/O. */
  peekFacts(route: NativeModelRoute): NativeModelFacts | undefined {
    const entry = this.profiles.get(route.profile)?.get(this.modelKey(route))
    if (entry?.lastGood !== undefined) return entry.lastGood
    return this.listings.get(route.profile)?.get(route.baseUrl)?.lastGood?.get(route.model)
  }

  /** Start a refresh without awaiting it. The request path uses peekFacts and
   *  never blocks on discovery; this keeps later rounds fresh. */
  prefetch(route: NativeModelRoute): void {
    if (route.api !== 'anthropic-messages') return
    const entry = this.modelEntry(route)
    const now = this.now()
    if (entry.inFlight !== undefined) return
    if (entry.lastGood !== undefined && now < entry.expiresAt) return
    if (now < entry.nextRetryAt) return
    void this.refreshModel(route, entry)
  }

  async resolve(route: NativeModelRoute): Promise<NativeModelContext> {
    const override = route.profile.modelContextWindows?.[route.model]
    if (override !== undefined && isPositiveTokenCount(override)) {
      // The override answers the context window; output facts still come from
      // discovery, so keep them warm without blocking this answer.
      this.prefetch(route)
      return { contextWindow: override, source: 'override' }
    }
    if (route.api !== 'anthropic-messages') return this.fallback()

    const facts = await this.ensureModelFacts(route)
    return facts?.contextWindow !== undefined
      ? { contextWindow: facts.contextWindow, source: 'endpoint' }
      : this.fallback()
  }

  private modelKey(route: NativeModelRoute): string {
    return JSON.stringify([route.baseUrl, route.model])
  }

  private modelEntry(route: NativeModelRoute): CacheEntry {
    let entries = this.profiles.get(route.profile)
    if (!entries) {
      entries = new Map()
      this.profiles.set(route.profile, entries)
    }
    const key = this.modelKey(route)
    let entry = entries.get(key)
    if (!entry) {
      entry = { expiresAt: 0, nextRetryAt: 0 }
      entries.set(key, entry)
    }
    return entry
  }

  private listingEntry(route: NativeModelRoute): ListingEntry {
    let entries = this.listings.get(route.profile)
    if (!entries) {
      entries = new Map()
      this.listings.set(route.profile, entries)
    }
    let entry = entries.get(route.baseUrl)
    if (!entry) {
      entry = { expiresAt: 0, nextRetryAt: 0 }
      entries.set(route.baseUrl, entry)
    }
    return entry
  }

  private async ensureModelFacts(route: NativeModelRoute): Promise<NativeModelFacts | undefined> {
    const entry = this.modelEntry(route)
    const now = this.now()
    if (entry.lastGood !== undefined) {
      if (now < entry.expiresAt || now < entry.nextRetryAt) return entry.lastGood
      if (!entry.inFlight) void this.refreshModel(route, entry)
      return entry.lastGood
    }
    if (now < entry.nextRetryAt) return this.listingFact(route)
    return (await (entry.inFlight ?? this.refreshModel(route, entry))) ?? this.listingFact(route)
  }

  private listingFact(route: NativeModelRoute): NativeModelFacts | undefined {
    return this.listings.get(route.profile)?.get(route.baseUrl)?.lastGood?.get(route.model)
  }

  private refreshModel(route: NativeModelRoute, entry: CacheEntry): Promise<NativeModelFacts | undefined> {
    const request = Promise.resolve().then(() => this.loadModelFacts(route))
    const flight = request.then(
      (value) => {
        if (entry.inFlight === flight) {
          const confirmed = confirmedFacts(value)
          if (confirmed === undefined) {
            entry.nextRetryAt = this.now() + FAILURE_COOLDOWN_MS
          } else {
            entry.lastGood = confirmed
            entry.expiresAt = this.now() + SUCCESS_TTL_MS
            entry.nextRetryAt = 0
          }
          entry.inFlight = undefined
        }
        return confirmedFacts(value)
      },
      () => {
        if (entry.inFlight === flight) {
          entry.nextRetryAt = this.now() + FAILURE_COOLDOWN_MS
          entry.inFlight = undefined
        }
        return undefined
      },
    )
    entry.inFlight = flight
    return flight
  }

  /** Detail first; a 404/405 on the detail surface falls back to the route
   *  listing (matched by exact id). Everything else is a failure. */
  private async loadModelFacts(route: NativeModelRoute): Promise<NativeModelFacts | undefined> {
    try {
      const detail = await this.discovery.retrieve(route)
      if (detail !== undefined) return detail
    } catch (error) {
      if (
        !(error instanceof DiscoveryFailure)
        || (error.status !== 404 && error.status !== 405)
        || this.discovery.listing === undefined
      ) {
        throw error
      }
    }
    const listing = await this.ensureListing(route)
    return listing?.get(route.model)
  }

  private async ensureListing(route: NativeModelRoute): Promise<ReadonlyMap<string, NativeModelFacts> | undefined> {
    if (this.discovery.listing === undefined) return undefined
    const entry = this.listingEntry(route)
    const now = this.now()
    if (entry.lastGood !== undefined) {
      if (now < entry.expiresAt || now < entry.nextRetryAt) return entry.lastGood
      if (!entry.inFlight) void this.refreshListing(route, entry)
      return entry.lastGood
    }
    if (now < entry.nextRetryAt) return undefined
    return await (entry.inFlight ?? this.refreshListing(route, entry))
  }

  private refreshListing(route: NativeModelRoute, entry: ListingEntry): Promise<ReadonlyMap<string, NativeModelFacts> | undefined> {
    const request = Promise.resolve().then(() => this.discovery.listing!(route))
    const flight = request.then(
      (value) => {
        if (entry.inFlight === flight) {
          if (value === undefined) {
            entry.nextRetryAt = this.now() + FAILURE_COOLDOWN_MS
          } else {
            entry.lastGood = value
            entry.expiresAt = this.now() + SUCCESS_TTL_MS
            entry.nextRetryAt = 0
          }
          entry.inFlight = undefined
        }
        return value
      },
      () => {
        if (entry.inFlight === flight) {
          entry.nextRetryAt = this.now() + FAILURE_COOLDOWN_MS
          entry.inFlight = undefined
        }
        return undefined
      },
    )
    entry.inFlight = flight
    return flight
  }
}