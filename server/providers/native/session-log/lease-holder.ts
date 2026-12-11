// Test fixture: hold a native session write lease in a child process until
// the parent terminates it. Used by lease.process.test.ts to exercise the real
// cross-process backends (flock / named semaphore / pidfile gate).

import { __setNativeSessionLeaseTestHooks, acquireNativeSessionWriteLease } from './lease.js'

const [stateDir, id, mode] = process.argv.slice(2)
if (!stateDir || !id) {
  process.stderr.write('usage: lease-holder <stateDir> <sessionId> [pidfile]\n')
  process.exit(2)
}
if (mode === 'pidfile') __setNativeSessionLeaseTestHooks({ forcePidfile: true })

try {
  const lease = acquireNativeSessionWriteLease(stateDir, id)
  process.stdout.write('ready\n')
  const keepAlive = setInterval(() => undefined, 1_000)
  const stop = (): void => {
    clearInterval(keepAlive)
    lease.release()
    process.exit(0)
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  process.on('exit', () => lease.release())
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
}