// Host-managed effect scope for App Plugins.
//
// Every resource a plugin registers during activation is bound to one scope,
// so disable / uninstall / reload / shutdown tears it down automatically:
// cleanups run LIFO, a failure is isolated to its own effect, and the signal
// aborts before any cleanup runs. Shared by the server runner and the client
// loader — pure TypeScript, no Node- or DOM-specific imports.
//
// Semantics (see docs/superpowers/specs/2026-12-07-plugin-effect-scope-design.md):
// - `effect()` executes immediately; a synchronous throw propagates and
//   registers nothing (activation failure then rolls back the scope).
// - An async setup is awaited by teardown before its cleanup runs; a rejected
//   setup is reported through `onWarn` and never blocks other cleanups.
// - Once teardown has started (`abort()` or `dispose()`), `effect()` refuses
//   without executing the callback: plugin async work that lands after
//   disable must not create resources or recurse into cleanup.
// - A throwing cleanup is reported and collected; `dispose()` keeps running
//   every other cleanup and throws one AggregateError at the end.

export type PluginDisposable = () => void | Promise<void>

export interface PluginEffectHost {
  /**
   * Aborted when deactivation begins, before the module's `deactivate()` and
   * before any effect disposer runs.
   */
  readonly signal: AbortSignal

  /**
   * Run `execute` now and register its cleanup. A returned function is the
   * cleanup; `void` holds no resource; a promise is awaited at teardown before
   * its resolved cleanup runs. A synchronous throw propagates and registers
   * nothing. The returned handle reverts the effect early (idempotent).
   */
  effect(
    execute: () => PluginDisposable | void | Promise<PluginDisposable | void>,
    label?: string,
  ): PluginDisposable
}

export interface EffectScopeOptions {
  /** Receives warnings and cleanup failures; the owner adds its plugin prefix. */
  onWarn?: (message: string) => void
}

interface Entry {
  label: string
  reverted: boolean
  setup: Promise<void> | null
  dispose: PluginDisposable | null
}

const DEFAULT_LABEL = 'anonymous'

const noop: PluginDisposable = () => {}

export class EffectScope implements PluginEffectHost {
  readonly signal: AbortSignal

  private readonly controller = new AbortController()
  private readonly onWarn: ((message: string) => void) | undefined
  private readonly entries: Entry[] = []
  private closedFlag = false
  private disposePromise: Promise<void> | null = null

  constructor(options: EffectScopeOptions = {}) {
    this.signal = this.controller.signal
    this.onWarn = options.onWarn
  }

  get closed(): boolean {
    return this.closedFlag
  }

  effect(
    execute: () => PluginDisposable | void | Promise<PluginDisposable | void>,
    label: string = DEFAULT_LABEL,
  ): PluginDisposable {
    if (this.closedFlag) {
      this.warn(`effect '${label}' ignored after teardown`)
      return noop
    }
    const entry: Entry = { label, reverted: false, setup: null, dispose: null }
    this.entries.push(entry)
    let result: PluginDisposable | void | Promise<PluginDisposable | void>
    try {
      result = execute()
    } catch (error) {
      this.remove(entry)
      throw error
    }
    if (isThenable(result)) {
      entry.setup = Promise.resolve(result)
        .then((value) => {
          entry.dispose = this.asDisposable(value, entry.label)
        })
        .catch((error: unknown) => {
          this.warn(`effect '${entry.label}' setup failed: ${errorMessage(error)}`)
        })
    } else {
      entry.dispose = this.asDisposable(result, entry.label)
    }
    return () => this.revert(entry)
  }

  abort(): void {
    if (this.closedFlag) return
    this.closedFlag = true
    this.controller.abort()
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise
    // Cache the promise BEFORE abort(): an abort listener may call dispose()
    // re-entrantly and must share this teardown, not schedule a second walk.
    // The walk stays deferred by one microtask so the cache exists before the
    // first cleanup runs.
    this.disposePromise = Promise.resolve().then(() => this.runCleanups())
    this.abort()
    return this.disposePromise
  }

  private async runCleanups(): Promise<void> {
    // Snapshot the entries: a revert handle touched while a cleanup runs must
    // not make the walk skip or revisit an entry.
    const entries = [...this.entries]
    const errors: unknown[] = []
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]
      if (entry.reverted) continue
      try {
        await this.revert(entry)
      } catch (error) {
        this.warn(`effect '${entry.label}' cleanup failed: ${errorMessage(error)}`)
        errors.push(error)
      }
    }
    this.entries.length = 0
    if (errors.length > 0) {
      throw new AggregateError(errors, 'effect teardown failed')
    }
  }

  private revert(entry: Entry): void | Promise<void> {
    if (entry.reverted) return
    entry.reverted = true
    if (!entry.setup) {
      if (entry.dispose) return entry.dispose()
      return
    }
    // The setup promise never rejects (its catch handler absorbs the error),
    // so this waits out a pending setup and then runs the cleanup it produced.
    return entry.setup.then(() => {
      if (entry.dispose) return entry.dispose()
    })
  }

  private asDisposable(value: unknown, label: string): PluginDisposable | null {
    if (value == null) return null
    if (typeof value === 'function') return value as PluginDisposable
    this.warn(`effect '${label}' returned a non-function cleanup; ignored`)
    return null
  }

  private remove(entry: Entry): void {
    const index = this.entries.indexOf(entry)
    if (index !== -1) this.entries.splice(index, 1)
  }

  private warn(message: string): void {
    this.onWarn?.(message)
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value != null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
