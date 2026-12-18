// Bounded, application-known history and load state machine for the browser
// tab's iframe carrier (ported from DSH's `BrowserNavigation`). A cross-origin
// iframe cannot expose its session history, so Back/Forward re-load from this
// application-owned record, and the address is only trustworthy while the
// document generation matches the last controlled load — a second `load` for
// the same revision proves the page navigated itself somewhere unreadable.

import type { BrowserTarget } from './address'

/** Maximum retained application-known navigation entries per tab. */
export const MAX_BROWSER_HISTORY = 100

/** One retained address. */
export type BrowserHistoryEntry = BrowserTarget

/** Observability recorded for a controlled navigation. */
export type BrowserNavigationStatus =
  | { readonly status: 'empty' }
  | { readonly status: 'loading'; readonly revision: number }
  | { readonly status: 'known'; readonly revision: number }
  | { readonly status: 'unknown'; readonly revision: number }

/** Serializable per-tab navigation record; the carriers retain only what they
 *  can restore (the iframe the whole stack, the webview an address checkpoint). */
export interface BrowserNavState {
  readonly entries: readonly BrowserHistoryEntry[]
  readonly index: number
  readonly request: { readonly revision: number; readonly target: BrowserTarget } | undefined
  readonly navigation: BrowserNavigationStatus
}

/** Create state before a tab has a controlled navigation target. */
export function emptyBrowserNavState(): BrowserNavState {
  return { entries: [], index: -1, request: undefined, navigation: { status: 'empty' } }
}

/** Read the selected address from a saved navigation record. */
export function currentBrowserTarget(
  state: BrowserNavState | undefined,
): BrowserHistoryEntry | undefined {
  return state === undefined || state.index < 0 ? undefined : state.entries[state.index]
}

/** Checkpoint an observed address without serializing native history (the
 *  webview carrier's persistence shape). */
export function browserAddressCheckpoint(target: BrowserTarget, revision: number): BrowserNavState {
  return {
    entries: [target],
    index: 0,
    request: { target, revision },
    navigation: { status: 'known', revision },
  }
}

/** Owns the application-known URL history and the iframe observation state
 *  machine. The first load for a request keeps its URL authoritative; another
 *  load marks it unknown. */
export class BrowserNavigation {
  private value: BrowserNavState

  constructor(initial: BrowserNavState = emptyBrowserNavState()) {
    this.value = initial
  }

  /** Test whether the iframe carrier can use the preceding history entry. */
  static canGoBack(state: BrowserNavState): boolean {
    return state.navigation.status !== 'unknown' && state.index > 0
  }

  /** Test whether the iframe carrier can use the following history entry. */
  static canGoForward(state: BrowserNavState): boolean {
    return (
      state.navigation.status !== 'unknown' &&
      state.index >= 0 &&
      state.index < state.entries.length - 1
    )
  }

  get snapshot(): BrowserNavState {
    return this.value
  }

  /** Whether the iframe can safely use the application-owned Back entry. */
  get canGoBack(): boolean {
    return BrowserNavigation.canGoBack(this.value)
  }

  /** Whether the iframe can safely use the application-owned Forward entry. */
  get canGoForward(): boolean {
    return BrowserNavigation.canGoForward(this.value)
  }

  /** Add a controlled target and discard its stale forward branch. */
  navigate(target: BrowserTarget): NonNullable<BrowserNavState['request']> {
    const entries = [...this.value.entries.slice(0, this.value.index + 1), target]
    if (entries.length > MAX_BROWSER_HISTORY) entries.splice(0, entries.length - MAX_BROWSER_HISTORY)
    return this.request(target, { ...this.value, entries, index: entries.length - 1 })
  }

  /** Select the preceding application-known target. */
  back(): BrowserNavState['request'] {
    if (!this.canGoBack) return undefined
    const index = this.value.index - 1
    const target = this.value.entries[index] as BrowserHistoryEntry
    return this.request(target, { ...this.value, index })
  }

  /** Select the following application-known target. */
  forward(): BrowserNavState['request'] {
    if (!this.canGoForward) return undefined
    const index = this.value.index + 1
    const target = this.value.entries[index] as BrowserHistoryEntry
    return this.request(target, { ...this.value, index })
  }

  /** Start another load of the last application-known target. */
  reload(): BrowserNavState['request'] {
    const target = currentBrowserTarget(this.value)
    return target === undefined ? undefined : this.request(target, this.value)
  }

  /** Record a frame load for its captured revision. */
  frameLoaded(revision: number): void {
    const navigation = this.value.navigation
    if (navigation.status === 'empty' || navigation.revision !== revision) return
    if (navigation.status === 'loading') {
      this.value = { ...this.value, navigation: { status: 'known', revision } }
    } else if (navigation.status === 'known') {
      this.value = { ...this.value, navigation: { status: 'unknown', revision } }
    }
  }

  private request(
    target: BrowserTarget,
    basis: BrowserNavState,
  ): NonNullable<BrowserNavState['request']> {
    const request = { revision: (this.value.request?.revision ?? 0) + 1, target }
    this.value = {
      ...basis,
      request,
      navigation: { status: 'loading', revision: request.revision },
    }
    return request
  }
}
