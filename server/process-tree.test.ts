// server/process-tree.test.ts
// Real-process pins for the shared spawn/teardown helper's POSIX side (the
// Windows job-object side is covered by win32-job.test.ts and the bash tool's
// win32 regression in bash.test.ts).
import { describe, expect, it } from 'vitest'
import type { ChildProcess } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnTracked } from './process-tree.js'

async function expectGone(pid: number, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
      await new Promise((r) => setTimeout(r, 20))
    } catch {
      return
    }
  }
  throw new Error(`pid ${pid} still alive after ${ms}ms`)
}

/** Accumulate stdout/stderr until the child's close event. */
function collect(child: ChildProcess): Promise<string> {
  return new Promise((resolve) => {
    let output = ''
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => { output += chunk })
    child.stderr?.on('data', (chunk: string) => { output += chunk })
    child.on('close', () => resolve(output))
  })
}

/** Resolve the first pid line printed by the command. */
function firstPid(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    const stdout = child.stdout!
    stdout.setEncoding('utf8')
    let buffer = ''
    const timer = setTimeout(() => reject(new Error('no pid printed within 5s')), 5000)
    const onData = (chunk: string) => {
      buffer += chunk
      const match = /^(\d+)\r?$/m.exec(buffer)
      if (match === null) return
      clearTimeout(timer)
      stdout.off('data', onData)
      resolve(Number(match[1]))
    }
    stdout.on('data', onData)
  })
}

function firstPidFrom(output: string): number {
  const match = /^(\d+)\r?$/m.exec(output)
  if (match === null) throw new Error(`no pid in output: ${JSON.stringify(output)}`)
  return Number(match[1])
}

describe.runIf(process.platform !== 'win32')('spawnTracked POSIX process group', () => {
  it('kill() reaches a backgrounded grandchild in the process group', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ptree-'))
    let pid = 0
    try {
      await writeFile(join(dir, 'sleeper.js'), 'console.log(process.pid); setInterval(() => {}, 1000)', 'utf8')
      const tracked = spawnTracked('/bin/bash', ['-c', 'node sleeper.js & wait'], {
        cwd: dir,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      pid = await firstPid(tracked.child)
      expect(() => process.kill(pid, 0)).not.toThrow()
      tracked.kill()
      await expectGone(pid)
      tracked.dispose()
    } finally {
      if (pid > 0) {
        try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
      }
      await rm(dir, { recursive: true, force: true })
    }
  }, 15_000)

  it('kills detached leftovers when the command exits normally', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ptree-'))
    let pid = 0
    try {
      await writeFile(join(dir, 'sleeper.js'), 'console.log(process.pid); setInterval(() => {}, 1000)', 'utf8')
      const tracked = spawnTracked('/bin/bash', ['-c', '(node sleeper.js &) ; sleep 0.5; echo started'], {
        cwd: dir,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const output = await collect(tracked.child)
      expect(output).toContain('started')
      pid = firstPidFrom(output)
      await expectGone(pid)
      tracked.dispose()
    } finally {
      if (pid > 0) {
        try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
      }
      await rm(dir, { recursive: true, force: true })
    }
  }, 15_000)
})
