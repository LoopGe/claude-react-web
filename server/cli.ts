// claude-react-web — bin entry.
//
// Parses argv. A leading subcommand (`mcp`, `marketplace`, …) dispatches to a
// single-shot management command; otherwise it starts the Hono server on the
// chosen port and (unless --no-open) opens the user's default browser at the
// served URL.
//
// The server context (stores, SessionManager, Hono app) is built by
// server/bootstrap.ts so the desktop host shares one construction path; this
// file owns only the web-specific parts: auth gating, HTTP listen, WebSocket
// attach, browser open, and process lifecycle.

import { serve } from '@hono/node-server'
import type { Server } from 'node:http'
import { randomBytes } from 'node:crypto'
import open from 'open'
import QRCode from 'qrcode'
import { registerShutdownRequest } from './daemon/shutdown-request.js'
import pkg from '../package.json' with { type: 'json' }
import { isLoopbackHost, lanIPv4Addresses } from './net.js'
import { setWebAuth } from './auth.js'
import { loadConfig, config, setConfigPath } from './config.js'
import { disableFileLogging, getLogFilePath, createLogger, setLogToStderr } from './log.js'
import { installFatalReporting, recordShutdown, reportFatal } from './fatal-report.js'
import { defaultStateDir } from './persistence.js'
import { createServerContext } from './bootstrap.js'
import type { AppPluginManager } from './app-plugins/app-plugin-manager.js'
import { attachWebSocket } from './ws.js'
import { NativeSubagentTranscriptSource } from './providers/native-subagent-transcript-source.js'
import { createSubagentTranscriptHub } from './subagent-transcript-source.js'
import { createNativeHostPorts } from './providers/native-host-adapters.js'
import { checkForUpdates } from './update-checker.js'
import { startUpdateSchedule } from './update-schedule.js'
import { startEventLoopProbe } from './event-loop-probe.js'
import { parseServerArgs, parseArgv, HELP, type CliArgs } from './cli/args.js'
import { runCliCommand, topLevelHelp, GROUPS } from './cli/index.js'
import type { CliContext } from './cli/types.js'

const log = createLogger('cli')

async function main() {
  const argv = process.argv.slice(2)
  // Hidden confinement-runner entry. Intercepted before parseArgv so it is not
  // a user-visible command and never boots the server. The bundled
  // sandbox-runner.mjs entry is the primary path; this one exists for dev /
  // direct CLI invocations.
  if (argv[0] === '__sandbox-run') {
    const { runWindowsAclRunner } = await import('./sandbox/windows-acl/runner.js')
    process.exitCode = await runWindowsAclRunner(argv.slice(1))
    return
  }
  const { stateDir: sd, config: configPath, command, commandArgv } = parseArgv(argv)
  // Apply --config before any loadConfig() so every reader/writer of the
  // config file (server boot, management subcommands) uses the same path.
  if (configPath) setConfigPath(configPath)

  // Subcommand mode: run one management command headless and exit.
  if (command !== undefined) {
    if (!GROUPS.some((g) => g.name === command)) {
      console.error(`unknown command: ${command}`)
      process.exit(2)
    }
    const stateDir = sd ?? defaultStateDir()
    // Logger diagnostics go to stderr so stdout carries only the command's
    // result (critical for --json). Set BEFORE loadConfig so even boot logs
    // stay off the result stream.
    setLogToStderr(true)
    await loadConfig(stateDir)
    try {
      const code = await runCliCommand({ stateDir } satisfies CliContext, command, commandArgv)
      process.exit(code)
    } catch (err) {
      const e = err as { exitCode?: number; message?: string }
      console.error(e.message ?? String(err))
      process.exit(typeof e.exitCode === 'number' ? e.exitCode : 1)
    }
  }

  // Server mode (default).
  const args = parseServerArgs(argv)
  if (args.version) {
    console.log(pkg.version)
    return
  }
  if (args.help) {
    console.log(HELP)
    console.log()
    console.log(topLevelHelp())
    return
  }
  await runServer(args)
}

async function runServer(args: CliArgs): Promise<void> {
  const stateDir = args.stateDir ?? defaultStateDir()
  // Deaths must leave a durable trace (see fatal-report.ts). Armed before
  // loadConfig so even a config-load crash is recorded.
  installFatalReporting(stateDir)
  // The real shutdown handlers land at the END of runServer, after the slow
  // context build + listen. A signal in that boot window would otherwise die
  // by default disposition — no 'exit' event, no record, indistinguishable
  // from an external kill. Record-and-exit until the graceful path is ready,
  // tearing down plugin subprocesses once the manager exists (initialize()
  // spawns them mid-context-build). A signal DURING initialize() can still
  // orphan the children spawned so far; on a Windows console Ctrl+C they die
  // with the host's console signal regardless.
  let bootPlugins: AppPluginManager | null = null
  const bootSignals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP']
  const bootSignalHandler = (signal: NodeJS.Signals): void => {
    recordShutdown(signal)
    if (!bootPlugins) process.exit(0)
    bootPlugins.prepareForShutdown()
    void bootPlugins.shutdown().finally(() => process.exit(0))
  }
  for (const s of bootSignals) process.on(s, bootSignalHandler)
  await loadConfig(stateDir)
  if (!config.authToken) {
    console.warn(
      '[cli] WARNING: authToken is not configured.\n' +
      '       Open the web UI to set it, or edit config.json and set authToken on the\n' +
      `       ACTIVE profile (id: ${config.activeProfileId || 'default'}). A top-level\n` +
      '       "authToken" is no longer read once a "profiles" key exists.',
    )
  }

  // --- Web access auth gating -----------------------------------------
  // Resolve the shared web-access token and whether auth is enforced.
  //  1) Explicit token (--token or config.accessToken) → always enforce.
  //  2) Else non-loopback host → auto-generate a token and enforce
  //     (safe-by-default when exposed to a LAN).
  //  3) Else (loopback + no token) → no auth (preserves local behavior).
  const explicitToken = args.token || config.accessToken
  const isPublic = !isLoopbackHost(args.host)
  let accessToken = explicitToken
  let authEnabled = false
  let tokenAutoGenerated = false
  if (explicitToken) {
    authEnabled = true
  } else if (isPublic) {
    accessToken = randomBytes(24).toString('base64url')
    authEnabled = true
    tokenAutoGenerated = true
  }
  setWebAuth(accessToken, authEnabled)

  const ctx = await createServerContext({
    stateDir,
    cwd: args.cwd,
    model: args.model,
    appPlugins: !args.disableAppPlugins,
    safeMode: args.safeMode,
    dev: args.dev,
    bind: { host: args.host, port: args.port },
  })
  const { app, sessionManager, appPluginManager } = ctx
  bootPlugins = appPluginManager

  const { getLogConfig } = await import('./log.js')
  const initial = getLogConfig()
  log.info(
    `log: level=${initial.level}` +
      (initial.scopes ? ` scopes=${initial.scopes.join(',')}` : ' scopes=*') +
      ' (override via LOG_LEVEL / LOG_SCOPES, or PUT /api/log at runtime)',
  )
  const logFilePath = getLogFilePath()
  if (logFilePath) {
    log.info(`file logging: ${logFilePath}`)
  }

  const url = `http://${args.host}:${args.port}`
  const tokenQuery = `/?token=${accessToken}`
  const localOpenUrl = authEnabled
    ? `http://127.0.0.1:${args.port}${tokenQuery}`
    : url

  // Print the web-access summary. When auth is enabled this is the ONLY
  // place the token is logged. For LAN-reachable hosts (isPublic) each LAN
  // URL is followed by a scannable terminal QR code so a phone can open the
  // already-authenticated UI without typing the token by hand. Async because
  // QR rendering is async; a render failure degrades to the plain-text link.
  async function printAccessSummary(): Promise<void> {
    if (!authEnabled) return
    console.log('[cli] ──────────────────────────────────────────────')
    console.log('[cli] 🔒 WEB ACCESS TOKEN REQUIRED')
    if (tokenAutoGenerated) {
      console.log('[cli]    (auto-generated because the host is non-loopback)')
    }
    console.log('[cli]    Open ONE of these links to sign in:')
    console.log(`[cli]      http://127.0.0.1:${args.port}${tokenQuery}`)
    for (const ip of lanIPv4Addresses()) {
      const lanUrl = `http://${ip}:${args.port}${tokenQuery}`
      console.log(`[cli]      ${lanUrl}`)
      if (isPublic) {
        try {
          const qr = await QRCode.toString(lanUrl, { type: 'terminal', small: true })
          // QRCode emits its own multi-line block; print as-is so the
          // module quiet-zone renders correctly (no [cli] prefix).
          console.log(qr)
        } catch {
          /* QR render failed — the plain-text link above still works */
        }
      }
    }
    if (isPublic) {
      console.log('[cli]    📱 Scan a QR code above to open it on your phone.')
    }
    console.log('[cli]    WARNING: anyone on your network with this link gets')
    console.log('[cli]    FULL access (shell, files, git, API key). Keep it private.')
    if (tokenAutoGenerated) {
      console.log('[cli]    To keep a stable token across restarts, set "accessToken"')
      console.log('[cli]    in config.json or pass --token <value>.')
    }
    console.log('[cli] ──────────────────────────────────────────────')
  }

  const server = serve(
    {
      fetch: app.fetch,
      hostname: args.host,
      port: args.port,
    },
    (info) => {
      console.log(`[cli] listening on http://${info.address}:${info.port}`)
      console.log(`[cli] session idle GC active (30 min)`)

      // Fire-and-forget: prints the auth summary + QR codes. Ordered after
      // the listen log because it's awaited inside; failures are swallowed.
      void printAccessSummary()

      if (args.open) {
        open(localOpenUrl).catch(() => {
          log.info(`could not auto-open browser — visit ${localOpenUrl} manually`)
        })
      }
      // Fire-and-forget update probe. Failures are swallowed — the
      // checker writes the error to its cached snapshot, which the UI
      // can surface in the About view; we don't want to spam stdout
      // when the registry is unreachable behind a firewall. Skipped
      // entirely when no registry is configured (info.disabled).
      void checkForUpdates().then((upd) => {
        // The periodic schedule takes over from the startup probe's
        // completion (completion-based). It exists even while the registry
        // is unconfigured — ticks read live config, so the first-run wizard
        // case heals without a restart. Web-only by construction: the
        // desktop host never runs cli.ts.
        startUpdateSchedule()?.arm()
        if (upd.disabled) return
        if (upd.hasUpdate && upd.latest) {
          log.info(`update available: ${upd.current} → ${upd.latest}`)
          log.info(`  run: npx claude-react-web@latest`)
        }
      }).catch(() => {})
    },
  )

  // Abrupt client deaths (process kill, network drop, proxy timeout) RST the
  // TCP socket mid-connection. Neither @hono/node-server nor — for sockets
  // erroring outside its write path — Node attach a catch-all 'error'
  // listener, and an 'error' event with NO listener crashes the whole process
  // ("Unhandled 'error' event … read ECONNRESET"; reproduced by hard-exiting
  // a single WS client). Swallow it here: every real consumer (hono, ws) has
  // its own error/close handling — this only stops the fatal unhandled-event
  // path. 'connection' fires for every TCP socket the server accepts,
  // including the ones later upgraded to WebSocket.
  server.on('connection', (socket) => {
    socket.on('error', () => {})
  })

  // Node's default `requestTimeout` (~300s) covers receiving the ENTIRE request,
  // so a large file over a slow link (phone on LAN) can be killed mid-upload.
  // Raise it well past a 500 MB upload at ~1 MB/s; a finite value keeps some
  // slowloris protection rather than disabling the timeout outright.
  ;(server as unknown as Server).requestTimeout = 30 * 60 * 1000

  // Attach the WebSocket multiplexer to the same HTTP server. The
  // returned shutdown fn closes every live socket during SIGINT.
  // @hono/node-server returns a Node http.Server (same shape), so cast
  // is safe.
  // Native is the only provider, so its transcript source IS the transport's
  // source — no per-provider routing table. The factory keeps the
  // subscribe-time resolve (404 unknown session, 501 provider without
  // subagent transcripts) the old router enforced.
  const subagentTranscriptHub = createSubagentTranscriptHub({
    resolve: (id) => sessionManager.resolveSubagentTranscriptProvider(id),
    source: new NativeSubagentTranscriptSource({
      stateDir: ctx.stateDir,
      subscribeLive: (id, emit, onTermination) => sessionManager.subscribeLiveSubagentFrames(id, emit, onTermination),
      transcriptPort: createNativeHostPorts({ stateDir: ctx.stateDir }).transcript,
    }),
  })
  const wsShutdown = attachWebSocket(
    server as unknown as Server,
    sessionManager,
    ctx.appPluginEnabled ? appPluginManager : undefined,
    subagentTranscriptHub,
    // Same bind buildApp got, so the WS upgrade enforces the same Host/Origin policy.
    { bind: { host: args.host, port: args.port }, trustDevOrigins: ctx.trustDevOrigins, settingsChangeHub: ctx.settingsChangeHub, connectorAccounts: ctx.connectorAccounts },
  )

  // Diagnostic: sample event-loop delay so a synchronous stall (which makes
  // unrelated sessions appear to hang) shows up in the logs as a max spike.
  // Default-on; disable with EVENT_LOOP_PROBE=0.
  const elProbe = startEventLoopProbe()

  // One death, one record: a second signal during teardown (double Ctrl+C,
  // daemon-stop racing SIGTERM) must not re-run shutdown or duplicate the record.
  let shutdownStarted = false
  const shutdown = async (signal: string) => {
    if (shutdownStarted) return
    shutdownStarted = true
    console.log(`\n[cli] received ${signal}, shutting down...`)
    // The console line above scrolls away with the terminal; this synchronous
    // record survives it, so a signal-driven death is distinguishable from a
    // crash or an external kill after the fact.
    recordShutdown(signal)
    elProbe.stop()
    subagentTranscriptHub.close()
    // BEFORE any await: the same console signal that reaches us also kills
    // plugin children (no SIGINT handler) — mark their exits as expected
    // teardown, not crashes (see PluginProcessManager.shuttingDown).
    appPluginManager.prepareForShutdown()
    try {
      await wsShutdown()
    } catch (err) {
      log.error('ws shutdown error:', err)
    }
    disableFileLogging()
    // Flush every debounced store + tear down plugins/sessions. The manager
    // teardown inside ctx.shutdown stays AFTER the flushes so a plugin mid-
    // Host-call can't race the session pool teardown (Stage B2).
    try {
      await ctx.shutdown()
    } catch (err) {
      log.error('shutdown error:', err)
    } finally {
      server.close(() => process.exit(0))
      // Hard exit after 3s in case sockets are hung
      setTimeout(() => process.exit(0), 3000).unref()
    }
  }
  // The graceful path is ready — retire the boot-window record-and-exit handlers.
  for (const s of bootSignals) process.off(s, bootSignalHandler)
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  // Terminal close delivers SIGHUP to the foreground group only. The CLI
  // subprocesses are spawned detached (their own process groups), so unlike
  // the pre-detached world they will NOT die with this group — without this
  // handler a closed terminal would orphan every live CLI tree (default
  // signal death runs no 'exit' handlers, so the process-exit sweep never
  // fires). Route it through the same graceful path.
  process.on('SIGHUP', () => void shutdown('SIGHUP'))
  // POST /api/daemon/stop rides this seam: it writes the daemon stop marker
  // (server-bridge) and then reuses the exact same graceful path as SIGTERM.
  registerShutdownRequest(() => shutdown('daemon-stop'))
}

main().catch((err) => {
  reportFatal('fatal', err)
  process.exit(1)
})
