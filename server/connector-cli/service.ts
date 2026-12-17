// Host CLI-account service backing `ctx.cliAccounts.register`.
//
// A CLI connector registers a vendor CLI plus its account operations. This
// service owns the shared contract with the connector-account registry:
//   - one running operation per registration, serialized through the Host;
//   - execute the registered CLI through the bounded process runner;
//   - accept authorization URLs only on the declared hosts;
//   - publish the CLI absolute-path runtime context once the CLI is ready;
//   - expose failures only as { command, exitCode } diagnostics.

import type {
  CliAccountControl,
  CliAccountHandle,
  CliAccountRegistration,
  CliCommandResult,
  CliRunOptions,
  ConnectorAccountCopy,
  ConnectorAccountDisplay,
} from '../../shared/app-plugins/connector.js'
import { cliAccountKey } from '../../shared/app-plugins/connector.js'
import type {
  ConnectorAccountRegistry,
  ConnectorAccountSource,
  ConnectorOperationControl,
  ConnectorOperationContext,
} from '../connector-accounts/registry.js'
import { isAbsolute } from 'node:path'
import { connectorContextRegistry, type ConnectorContextRegistry } from '../connector-context/registry.js'
import { CLI_DEFAULT_TIMEOUT_MS, runManagedCommand } from './process-runner.js'
import { createLogger } from '../log.js'

const log = createLogger('connector-cli')

export interface CliAccountServiceOptions {
  pluginId: string
  accounts: ConnectorAccountRegistry
  context?: ConnectorContextRegistry
  timeoutMs?: number
  /** Re-check the process.execute permission before every CLI run. */
  assertProcess?: (program: string) => void
}

export function cliRuntimeContextText(
  entry: Pick<CliAccountRegistration, 'cli'>,
  executable: string,
): string {
  const posixPath = executable.replace(/\\/g, '/')
  const dir = posixPath.includes('/') ? posixPath.slice(0, posixPath.lastIndexOf('/')) : posixPath
  const first = `${entry.cli.product} CLI: run \`${entry.cli.program}\` by its absolute path "${posixPath}"; the bare name may resolve to another installation or to none.`
  if (!entry.cli.scripts) return first
  const second = `Scripts in the ${entry.cli.product} skill call \`${entry.cli.program}\` by name; prefix only the commands that run them with PATH="${dir}:$PATH", and never export PATH or run \`${entry.cli.program}\` by name yourself.`
  return `${first}\n${second}`
}

/** Normalise a declared authorization host to lowercase ASCII / punycode.
 *  Returns null for anything that is not a bare host name. */
export function normalizeAuthorizationHost(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || /[\s/\\?#@:]/.test(trimmed)) return null
  try {
    const url = new URL(`https://${trimmed}`)
    if (url.pathname !== '/' || url.search || url.hash || url.port || url.username || url.password) return null
    const host = url.hostname.toLowerCase()
    if (!host || host.startsWith('.') || host.includes('..')) return null
    return host
  } catch {
    return null
  }
}

function isAuthorizationUrlAllowed(raw: string, hosts: readonly string[]): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' || url.username || url.password) return false
  const host = url.hostname.toLowerCase()
  return hosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`))
}

export function createCliAccountService(opts: CliAccountServiceOptions) {
  const context = opts.context ?? connectorContextRegistry
  const timeoutMs = opts.timeoutMs ?? CLI_DEFAULT_TIMEOUT_MS

  function register<Account, OpKind extends string>(
    entry: CliAccountRegistration<Account, OpKind>,
  ): CliAccountHandle<Account> {
    const authorizationHosts = validateRegistration(entry)
    const key = cliAccountKey(entry.name)
    const contextId = `cli:${entry.name}`
    const listeners = new Set<() => void>()
    const emit = (): void => {
      for (const listener of listeners) {
        try { listener() } catch { /* best effort */ }
      }
    }
    let state: Account = entry.account
    let prepareReady = true
    let active: { id: string; kind: string; phase: string } | null = null
    let authOffered = false
    let quietAbort: AbortController | null = null
    let quietRunning: Promise<void> | null = null
    let disposed = false

    const setState = (account: Account): void => {
      state = account
      emit()
    }

    const resolveExecutable = (): string => {
      const executable = typeof entry.cli.executable === 'function'
        ? entry.cli.executable()
        : entry.cli.executable
      if (typeof executable !== 'string' || executable.trim() === '') {
        throw new Error(`CLI executable is not resolved for '${entry.name}'`)
      }
      const resolved = executable.trim()
      if (!isAbsolute(resolved)) {
        throw new Error(`CLI executable must be an absolute path for '${entry.name}'`)
      }
      return resolved
    }

    const syncContext = (): void => {
      if (entry.prepare && !prepareReady) {
        context.remove(contextId)
        return
      }
      try {
        context.upsert(contextId, cliRuntimeContextText(entry, resolveExecutable()))
      } catch {
        context.remove(contextId)
      }
    }

    const evaluateReady = async (): Promise<boolean> => {
      if (!entry.prepare) return true
      try {
        return await entry.prepare.ready()
      } catch {
        return false
      }
    }

    // Initial prepare state: a synchronous `ready()` false shows the
    // unprepared account immediately. A throwing readiness check is treated as
    // not ready; the first check re-evaluates (and may run prepare).
    if (entry.prepare) {
      let initial: boolean | Promise<boolean>
      try {
        initial = entry.prepare.ready()
      } catch {
        initial = false
      }
      if (typeof initial === 'boolean') {
        prepareReady = initial
        if (!initial) state = entry.prepare.unprepared
      } else {
        prepareReady = false
        void initial.then((ready) => {
          if (disposed) return
          prepareReady = ready
          if (!ready) setState(entry.prepare!.unprepared)
          syncContext()
        }, () => undefined)
      }
    }
    syncContext()

    const ensurePrepared = async (
      kind: string,
      control: ConnectorOperationControl,
      signal: AbortSignal,
    ): Promise<boolean> => {
      if (!entry.prepare || kind !== entry.check) return true
      const ready = await evaluateReady()
      if (ready) {
        prepareReady = true
        syncContext()
        return true
      }
      prepareReady = false
      if (active?.id === control.operationId) active.phase = entry.prepare.phase
      control.stage(entry.prepare.phase)
      try {
        await entry.prepare.run(signal)
      } catch (err) {
        if (signal.aborted) return false
        prepareReady = false
        setState(entry.prepare.unprepared)
        syncContext()
        throw err
      }
      if (signal.aborted) return false
      prepareReady = true
      if (Object.is(state, entry.prepare.unprepared)) setState(entry.account)
      syncContext()
      return true
    }

    const execute = async (
      kind: string,
      control: ConnectorOperationControl,
      signal: AbortSignal,
      visible: boolean,
    ): Promise<void> => {
      let lastCommand: string | null = null
      let lastExit: number | null = null
      const cliControl: CliAccountControl<Account> = {
        run: async (command: string, args: readonly string[] = [], runOptions: CliRunOptions = {}): Promise<CliCommandResult> => {
          opts.assertProcess?.(entry.cli.program)
          lastCommand = command
          const result = await runManagedCommand({
            executable: resolveExecutable(),
            args,
            signal,
            awaitsUser: runOptions.awaitsUser,
            timeoutMs,
            onLine: runOptions.onLine,
          })
          lastExit = result.exitCode
          return result
        },
        stage: (phase: string) => {
          if (!visible) return
          if (active?.id === control.operationId) active.phase = phase
          control.stage(phase)
        },
        offer: (url: string): boolean => {
          if (!visible) return false
          if (!isAuthorizationUrlAllowed(url, authorizationHosts)) return false
          const accepted = control.offerAuthorization(url)
          if (accepted) authOffered = true
          return accepted
        },
        publish: (account: Account) => {
          setState(account)
        },
      }
      try {
        const prepared = await ensurePrepared(kind, control, signal)
        if (!prepared) return
        await entry.perform(kind as OpKind, cliControl, signal)
      } catch (err) {
        if (signal.aborted) throw err
        if (visible) {
          control.fail(undefined, failureDiagnostics(lastCommand, lastExit))
        }
        throw err
      }
    }

    const source: ConnectorAccountSource = {
      key,
      pluginId: opts.pluginId,
      copy: entry.copy as ConnectorAccountCopy,
      snapshot: (): ConnectorAccountDisplay => {
        if (!active) return entry.present(state)
        return {
          phase: 'connecting',
          buttons: [
            ...(authOffered ? [{ id: 'open-auth', action: { kind: 'open-auth' as const } }] : []),
            { id: 'cancel', action: { kind: 'cancel' as const } },
          ],
        }
      },
      observe: (listener) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      perform: async (operation, control, _context: ConnectorOperationContext) => {
        if (!entry.operations().includes(operation as OpKind)) {
          control.fail()
          return
        }
        // Track the running operation BEFORE preempting the background check so
        // a cancel arriving right after startOperation is accepted.
        active = { id: control.operationId, kind: operation, phase: 'starting' }
        authOffered = false
        emit()
        // A visible user operation preempts any background initial check.
        if (quietAbort) quietAbort.abort()
        if (quietRunning) await quietRunning.catch(() => undefined)
        try {
          await execute(operation, control, control.signal, true)
          if (!control.signal.aborted) {
            if (active?.id === control.operationId) {
              active = null
              authOffered = false
              emit()
            }
            control.succeed()
          }
        } catch {
          if (control.signal.aborted) return
          // Never log the thrown message: a plugin may embed raw CLI output
          // (which can carry credentials). The UI shows only the command and
          // exit code via diagnostics.
          log.warn(`[${entry.name}] CLI operation '${operation}' failed`)
        } finally {
          if (active?.id === control.operationId) {
            active = null
            authOffered = false
            emit()
          }
        }
      },
      cancel: (operationId) => {
        if (!active || active.id !== operationId) return false
        const cancellable: readonly string[] = entry.cancellable
        return cancellable.includes(active.kind) || cancellable.includes(active.phase)
      },
      operationSettled: (operationId) => {
        if (active?.id === operationId) {
          active = null
          authOffered = false
          emit()
        }
      },
      dispose: () => {
        quietAbort?.abort()
        active = null
        authOffered = false
        context.remove(contextId)
        listeners.clear()
      },
    }

    const runQuietCheck = (): Promise<void> => {
      if (quietRunning) return quietRunning
      const controller = new AbortController()
      quietAbort = controller
      const quietControl: ConnectorOperationControl = {
        operationId: 'quiet-check',
        signal: controller.signal,
        stage: () => {},
        offerAuthorization: () => false,
        succeed: () => {},
        fail: () => {},
      }
      quietRunning = execute(entry.check, quietControl, controller.signal, false)
        .catch(() => undefined)
        .finally(() => {
          if (quietAbort === controller) quietAbort = null
          quietRunning = null
        })
      return quietRunning
    }

    const registration = opts.accounts.register(source)

    const disposeHandle = (): void => {
      if (disposed) return
      disposed = true
      quietAbort?.abort()
      registration.dispose()
      context.remove(contextId)
    }

    // One background check on load (prepares/downloads when needed, then reads
    // the account state). Started after registration so the account exists.
    if (!disposed) {
      void runQuietCheck().finally(() => {
        if (!disposed) emit()
      })
    }

    return {
      snapshot: () => state,
      publish: (account: Account) => {
        if (disposed) return
        setState(account)
      },
      refresh: () => (disposed ? Promise.resolve() : runQuietCheck()),
      dispose: disposeHandle,
    }
  }

  return { register }
}

function failureDiagnostics(command: string | null, exitCode: number | null): string[] {
  if (command === null) return []
  return [command, `exit ${exitCode === null ? 'null' : exitCode}`]
}

function validateRegistration(entry: CliAccountRegistration<unknown, string>): readonly string[] {
  if (!entry || typeof entry !== 'object') throw new Error('CLI account registration is required')
  if (typeof entry.name !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(entry.name)) {
    throw new Error(`invalid CLI account name: ${JSON.stringify(entry.name)}`)
  }
  if (!entry.cli || typeof entry.cli !== 'object') throw new Error('CLI account registration needs a cli descriptor')
  if (typeof entry.cli.product !== 'string' || !entry.cli.product.trim()) throw new Error('cli.product is required')
  if (typeof entry.cli.program !== 'string' || !entry.cli.program.trim()) throw new Error('cli.program is required')
  if (typeof entry.cli.executable !== 'string' && typeof entry.cli.executable !== 'function') {
    throw new Error('cli.executable must be an absolute path or a resolver function')
  }
  if (typeof entry.cli.executable === 'string' && !isAbsolute(entry.cli.executable)) {
    throw new Error('cli.executable must be an absolute path')
  }
  if (!Array.isArray(entry.authorizationHosts) || entry.authorizationHosts.length === 0) {
    throw new Error('authorizationHosts must be a non-empty array')
  }
  const hosts: string[] = []
  for (const host of entry.authorizationHosts) {
    const normalized = normalizeAuthorizationHost(host)
    if (normalized === null) {
      throw new Error(`invalid authorization host: ${JSON.stringify(host)}`)
    }
    hosts.push(normalized)
  }
  if (!Array.isArray(entry.cancellable)) throw new Error('cancellable must be an array')
  if (typeof entry.perform !== 'function') throw new Error('perform must be a function')
  if (typeof entry.operations !== 'function' || !entry.operations().includes(entry.check)) {
    throw new Error(`operations() must include the check operation '${entry.check}'`)
  }
  if (typeof entry.present !== 'function') throw new Error('present must be a function')
  if (!entry.copy || typeof entry.copy !== 'object') throw new Error('copy is required')
  return hosts
}
