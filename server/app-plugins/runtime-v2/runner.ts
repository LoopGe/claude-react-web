// Runtime v2 loader — one plugin service module, loaded in-process.
//
// Load lifecycle: dynamic `import()` of the manifest's `runtime.service`,
// then `default.activate(ctx)`. Handlers registered through `ctx.commands`
// are called directly on a command invocation; there is no child process and
// no JSON-RPC.
//
// Isolation: an activation that throws never reaches the manager as an
// unhandled rejection — the runner normalises it into `activate-failed` and
// clears whatever half-registered handlers existed. A command that throws
// becomes `command-failed` for THAT invocation only. (A plugin can still
// block the event loop or crash the host; in-process is a trust boundary,
// not a sandbox. The host-side mitigation is disable-on-activate-error.)

import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { createLogger } from '../../log.js'
import { EffectScope } from '../../../shared/app-plugins/effect-scope.js'
import { PluginRuntimeError } from './types.js'
import type { PluginCommandResult } from '../../../shared/app-plugins/command-result.js'
import type { PluginCommandContext } from '../../../shared/app-plugins/command-context.js'
import type { MentionsCandidatesParams, MentionsResolveParams } from '../../../shared/app-plugins/mention-sources.js'
import type {
  PluginCommandHandler,
  PluginCtx,
  PluginMentionSourceHandlers,
  PluginServiceModule,
} from './types.js'

const log = createLogger('app-plugins:v2')

// A real dynamic import, not a bundler-transformed one. Vite/Vitest rewrite
// bare `import()` into its own resolver, which refuses absolute paths outside
// the project root (i.e. any installed plugin). `new Function` keeps the
// native ESM loader in charge in production.
const importModule = new Function('specifier', 'return import(specifier)') as (
  specifier: string,
) => Promise<unknown>

// Vitest executes modules inside a vm context that does not supply a dynamic
// import callback, so the native import above throws there. Node 22's
// `require()` can load ESM synchronously; the cache is keyed by resolved
// path, so deleting that entry reproduces HMR semantics for a dev-linked
// single-file module. Production never takes this branch.
const requireHere = createRequire(import.meta.url)

async function loadServiceModule(filePath: string, bustCache: boolean): Promise<unknown> {
  const specifier = bustCache ? `${pathToFileURL(filePath).href}?v=${Date.now()}` : pathToFileURL(filePath).href
  try {
    return await importModule(specifier)
  } catch (err) {
    if (!/dynamic import callback/i.test((err as Error).message)) throw err
    const resolved = requireHere.resolve(filePath)
    delete requireHere.cache[resolved]
    return requireHere(resolved)
  }
}

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_TEARDOWN_TIMEOUT_MS = 5_000

export interface RunnerOptions {
  pluginId: string
  /** Absolute path of the `runtime.service` module. */
  servicePath: string
  /** Build a ctx for one activation. `register` captures command handlers,
   *  `registerMention` the handlers of a declared mention source, and `scope`
   *  owns every disposable effect registered during this activation. */
  createContext: (
    register: (commandId: string, handler: PluginCommandHandler) => void,
    registerMention: (sourceId: string, handlers: PluginMentionSourceHandlers) => void,
    scope: EffectScope,
  ) => PluginCtx
  /** Append a cache-busting query (dev-linked installs only — HMR). */
  bustCache?: boolean
  /** Dispose any tool-server leases this activation registered. Registered as
   *  the first scope effect, so it runs after plugin effects; must be
   *  idempotent. Also invoked directly when effect disposal times out, because
   *  a hung plugin cleanup would otherwise keep the sweep from ever running. */
  disposeTools?: () => void
  timeoutMs?: number
  /** Budget for scope disposal, independent of the module-hook `timeoutMs`. */
  teardownTimeoutMs?: number
  /** Test seam: override module loading. Production uses loadServiceModule. */
  loadModule?: (filePath: string, bustCache: boolean) => Promise<unknown>
}

export class InProcessPluginRuntime {
  private module: PluginServiceModule | null = null
  private scope: EffectScope | null = null
  private readonly handlers = new Map<string, PluginCommandHandler>()
  private readonly mentionHandlers = new Map<string, PluginMentionSourceHandlers>()
  private activated = false

  constructor(private readonly opts: RunnerOptions) {}

  get active(): boolean {
    return this.activated
  }

  get commandIds(): string[] {
    return [...this.handlers.keys()]
  }

  async activate(): Promise<void> {
    if (this.activated) return
    const scope = new EffectScope({
      onWarn: (message) => log.warn(`[${this.opts.pluginId}] ${message}`),
    })
    this.scope = scope
    if (this.opts.disposeTools) {
      // First in, last out: the host sweep runs after every plugin effect.
      scope.effect(() => this.opts.disposeTools, 'host-contributions')
    }
    let mod: unknown
    try {
      mod = await (this.opts.loadModule ?? loadServiceModule)(this.opts.servicePath, !!this.opts.bustCache)
    } catch (err) {
      await this.rollbackScope(scope)
      throw new PluginRuntimeError('activate-failed', `could not load ${this.opts.servicePath}: ${(err as Error).message}`)
    }
    const serviceModule = pickServiceModule(mod)
    if (!serviceModule) {
      await this.rollbackScope(scope)
      throw new PluginRuntimeError('no-activate', `module ${this.opts.servicePath} has no activate() export`)
    }
    try {
      const ctx = this.opts.createContext(
        (commandId, handler) => {
          if (scope.closed) {
            log.warn(`[${this.opts.pluginId}] command '${commandId}' registered after teardown; ignored`)
            return
          }
          if (this.handlers.has(commandId)) {
            throw new Error(`command '${commandId}' is already registered`)
          }
          this.handlers.set(commandId, handler)
        },
        (sourceId, handlers) => {
          if (scope.closed) {
            log.warn(`[${this.opts.pluginId}] mention source '${sourceId}' registered after teardown; ignored`)
            return
          }
          if (this.mentionHandlers.has(sourceId)) {
            throw new Error(`mention source '${sourceId}' is already registered`)
          }
          this.mentionHandlers.set(sourceId, handlers)
        },
        scope,
      )
      await withTimeout(
        Promise.resolve(serviceModule.activate(ctx)),
        this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        `activation of ${this.opts.pluginId}`,
      )
    } catch (err) {
      this.handlers.clear()
      this.mentionHandlers.clear()
      this.module = null
      await this.rollbackScope(scope)
      throw new PluginRuntimeError(
        'activate-failed',
        `activate() failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    this.module = serviceModule
    this.activated = true
  }

  /** Roll back a half-finished activation. Teardown failures are logged and
   *  never replace the activation error the caller is about to see. */
  private async rollbackScope(scope: EffectScope): Promise<void> {
    try {
      await withTimeout(scope.dispose(), this.teardownTimeout, `effect teardown of ${this.opts.pluginId}`)
    } catch (err) {
      log.warn(`[${this.opts.pluginId}] effect teardown after failed activation failed: ${(err as Error).message}`)
      this.sweepToolsAfterStuckTeardown(err, 'failed activation')
    }
    if (this.scope === scope) this.scope = null
  }

  /** A hung cleanup keeps the LIFO walk from reaching the host sweep effect
   *  registered first. The sweep is idempotent, so run it directly on the
   *  timeout branch; a completed walk already ran it in order. */
  private sweepToolsAfterStuckTeardown(err: unknown, context: string): void {
    if (!(err instanceof PluginRuntimeError) || err.code !== 'timeout') return
    if (!this.opts.disposeTools) return
    log.warn(`[${this.opts.pluginId}] effect teardown timed out (${context}); sweeping host contributions directly`)
    this.opts.disposeTools()
  }

  private get teardownTimeout(): number {
    return this.opts.teardownTimeoutMs ?? DEFAULT_TEARDOWN_TIMEOUT_MS
  }

  async executeCommand(
    commandId: string,
    context: PluginCommandContext,
    signal?: AbortSignal,
  ): Promise<PluginCommandResult> {
    if (!this.activated) throw new PluginRuntimeError('not-active', `plugin ${this.opts.pluginId} is not active`)
    const handler = this.handlers.get(commandId)
    if (!handler) {
      throw new PluginRuntimeError(
        'command-not-found',
        `plugin ${this.opts.pluginId} registered no handler for '${commandId}'`,
      )
    }
    return this.run(
      `command '${commandId}'`,
      (callSignal) => handler(context, { signal: callSignal }),
      signal,
      'command-failed',
    )
  }

  /** Candidates for one declared mention source. Same timeout/cancel envelope as
   *  a command: the composer's abort drops the work, and a slow plugin cannot
   *  hold the menu open past the invocation budget. */
  async mentionCandidates(
    sourceId: string,
    params: MentionsCandidatesParams,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (!this.activated) throw new PluginRuntimeError('not-active', `plugin ${this.opts.pluginId} is not active`)
    const handler = this.mentionHandlers.get(sourceId)?.candidates
    if (!handler) {
      throw new PluginRuntimeError(
        'mention-not-found',
        `plugin ${this.opts.pluginId} registered no candidates handler for '${sourceId}'`,
      )
    }
    return this.run(
      `mention candidates '${sourceId}'`,
      (callSignal) => handler(params, { signal: callSignal }),
      signal,
      'mention-failed',
    )
  }

  /** Resolved text for one mention token. A `null` handler result is a valid
   *  answer ("nothing usable"), not an error. */
  async mentionResolve(sourceId: string, params: MentionsResolveParams, signal?: AbortSignal): Promise<unknown> {
    if (!this.activated) throw new PluginRuntimeError('not-active', `plugin ${this.opts.pluginId} is not active`)
    const handler = this.mentionHandlers.get(sourceId)?.resolve
    if (!handler) {
      throw new PluginRuntimeError(
        'mention-not-found',
        `plugin ${this.opts.pluginId} registered no resolve handler for '${sourceId}'`,
      )
    }
    return this.run(
      `mention resolve '${sourceId}'`,
      (callSignal) => handler(params, { signal: callSignal }),
      signal,
      'mention-failed',
    )
  }

  /** Shared invocation envelope: bridge the caller's abort into a per-call
   *  controller, enforce the timeout, and normalise failures into a typed
   *  `PluginRuntimeError` under `failureCode`. */
  private async run<T>(
    label: string,
    invoke: (signal: AbortSignal) => T | Promise<T>,
    signal: AbortSignal | undefined,
    failureCode: 'command-failed' | 'mention-failed',
  ): Promise<T> {
    const controller = new AbortController()
    const onAbort = (): void => controller.abort()
    if (signal) {
      if (signal.aborted) controller.abort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      const work = Promise.resolve(invoke(controller.signal))
      return await withTimeout(work, this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, label)
    } catch (err) {
      if (controller.signal.aborted) {
        throw new PluginRuntimeError(failureCode, `${label} was cancelled`)
      }
      if (err instanceof PluginRuntimeError) throw err
      throw new PluginRuntimeError(failureCode, `${label} failed: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  /** Idempotent teardown. A throwing phase is logged, never propagated into
   *  the disable/uninstall path, and never stops the next phase:
   *  abort the lifetime signal → module `deactivate()` → scope disposal
   *  (plugin effects LIFO, host sweep last). */
  async deactivate(reason: string): Promise<void> {
    const mod = this.module
    const scope = this.scope
    this.activated = false
    this.handlers.clear()
    this.mentionHandlers.clear()
    this.module = null
    this.scope = null
    scope?.abort()
    if (mod?.deactivate) {
      try {
        await withTimeout(
          Promise.resolve(mod.deactivate()),
          this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          `deactivate of ${this.opts.pluginId}`,
        )
      } catch (err) {
        log.warn(`[${this.opts.pluginId}] deactivate (${reason}) failed: ${(err as Error).message}`)
      }
    }
    if (scope) {
      try {
        await withTimeout(scope.dispose(), this.teardownTimeout, `effect teardown of ${this.opts.pluginId}`)
      } catch (err) {
        log.warn(`[${this.opts.pluginId}] effect teardown (${reason}) failed: ${(err as Error).message}`)
        this.sweepToolsAfterStuckTeardown(err, reason)
      }
    }
  }

  /** HMR: drop the module instance and re-import with a fresh query. */
  async reload(): Promise<void> {
    await this.deactivate('reload')
    await this.activate()
  }
}

function pickServiceModule(mod: unknown): PluginServiceModule | null {
  if (!mod || typeof mod !== 'object') return null
  const ns = mod as { default?: unknown; activate?: unknown }
  const candidate = (ns.default ?? ns) as { activate?: unknown } | undefined
  if (candidate && typeof candidate.activate === 'function') return candidate as PluginServiceModule
  return null
}

function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new PluginRuntimeError('timeout', `${label} timed out after ${ms}ms`)), ms)
    timer.unref?.()
    work.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}
