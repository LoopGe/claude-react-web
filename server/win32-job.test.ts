import { afterEach, describe, expect, it } from 'vitest'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import {
  captureBirthTime,
  createWin32Job,
  killTreeWin32,
  processIdentity,
} from './win32-job.js'

// Real-process pins for the Win32 primitives. Every test spawns a child that
// spawns a sleeping grandchild, and afterEach unconditionally taskkills both
// pids so a failed assertion never leaks sleepers into the process table.
const cleanupPids: number[] = []

/** Spawn a child that waits for one stdin line, then spawns a sleeping
 *  grandchild (stdio:'ignore'), prints the grandchild's pid to stdout, and
 *  stays alive — the grandchild spawn is GATED on stdin so the tree shape is
 *  deterministic before any identity/kill assertion runs. */
function spawnTreeChild(): ChildProcess {
  const script =
    `const {spawn}=require('child_process');` +
    `process.stdin.once('data',()=>{` +
    `const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});` +
    `console.log(c.pid);` +
    `});` +
    `setInterval(()=>{},1000)`
  const child = spawn(process.execPath, ['-e', script], {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  })
  cleanupPids.push(child.pid!)
  return child
}

/** Read the first stdout line of the child (the grandchild's pid). */
function firstStdoutLine(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    const stdout = child.stdout!
    stdout.setEncoding('utf8')
    let buf = ''
    const timer = setTimeout(() => reject(new Error('child printed no pid within 5s')), 5000)
    const onChunk = (chunk: string) => {
      buf += chunk
      const idx = buf.indexOf('\n')
      if (idx >= 0) {
        clearTimeout(timer)
        stdout.off('data', onChunk)
        resolve(Number.parseInt(buf.slice(0, idx).trim(), 10))
      }
    }
    stdout.on('data', onChunk)
  })
}

/** Release the gated grandchild and resolve its pid. */
function releaseGrandchild(child: ChildProcess): Promise<number> {
  const pending = firstStdoutLine(child)
  child.stdin!.write('go\n')
  return pending
}

/** Poll until `process.kill(pid, 0)` throws — the process is gone. */
async function expectGone(pid: number, ms = 3000): Promise<void> {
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

function expectAlive(pid: number): void {
  expect(() => process.kill(pid, 0)).not.toThrow()
}

describe.runIf(process.platform === 'win32')('win32-job primitives', () => {
  afterEach(() => {
    for (const pid of cleanupPids.splice(0)) {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    }
  })

  it('processIdentity is stable per process and differs across processes', async () => {
    const child = spawnTreeChild()
    const grandchildPid = await releaseGrandchild(child)
    cleanupPids.push(grandchildPid)

    const a = processIdentity(child.pid!)
    expect(a).not.toBeNull()
    expect(a).toMatch(/^[0-9]+$/) // decimal 100ns FILETIME ticks
    expect(processIdentity(child.pid!)).toBe(a)
    const g = processIdentity(grandchildPid)
    expect(g).not.toBeNull()
    expect(g).not.toBe(a)

    // An unreadable pid has no identity. 0x7fffffff is odd, and Windows pids
    // are always multiples of 4, so it can never name a live process.
    expect(processIdentity(0x7fffffff)).toBeNull()

    // With the native addon available, captureBirthTime is the native identity.
    expect(captureBirthTime(child.pid!)).toBe(a)
  }, 15_000)

  it('killTreeWin32 with matching birthTime kills the tree', async () => {
    const child = spawnTreeChild()
    const grandchildPid = await releaseGrandchild(child)
    cleanupPids.push(grandchildPid)

    const birth = captureBirthTime(child.pid!)
    expect(birth).not.toBeNull()
    expect(killTreeWin32(child.pid!, birth)).toBe(true)
    await expectGone(child.pid!)
    await expectGone(grandchildPid)
  }, 15_000)

  it('killTreeWin32 with stale birthTime refuses and leaves the tree alive', async () => {
    const child = spawnTreeChild()
    const grandchildPid = await releaseGrandchild(child)
    cleanupPids.push(grandchildPid)

    const birth = captureBirthTime(child.pid!)
    expect(birth).not.toBeNull()
    // A different creation time is the PID-reuse signature: refuse the kill.
    const stale = String(BigInt(birth!) - 1n)
    expect(killTreeWin32(child.pid!, stale)).toBe(false)
    expectAlive(child.pid!)
    expectAlive(grandchildPid)
  }, 15_000)

  it('killTreeWin32 with null birthTime refuses', async () => {
    const child = spawnTreeChild()
    const grandchildPid = await releaseGrandchild(child)
    cleanupPids.push(grandchildPid)

    expect(killTreeWin32(child.pid!, null)).toBe(false)
    expectAlive(child.pid!)
    expectAlive(grandchildPid)
  }, 15_000)

  it('Win32Job: assign + terminate kills the child and a grandchild born after assignment', async () => {
    const job = createWin32Job()
    expect(job).not.toBeNull()
    const child = spawnTreeChild()
    expect(job!.assign(child.pid!)).toBe(true)
    const grandchildPid = await releaseGrandchild(child)
    cleanupPids.push(grandchildPid)

    expectAlive(child.pid!)
    expectAlive(grandchildPid)
    job!.terminate()
    await expectGone(child.pid!)
    await expectGone(grandchildPid)
    job!.close()
  }, 15_000)

  it('Win32Job: closing the handle kills remaining members (kill-on-close)', async () => {
    const job = createWin32Job()
    expect(job).not.toBeNull()
    const child = spawnTreeChild()
    expect(job!.assign(child.pid!)).toBe(true)
    const grandchildPid = await releaseGrandchild(child)
    cleanupPids.push(grandchildPid)

    job!.close()
    await expectGone(child.pid!)
    await expectGone(grandchildPid)
  }, 15_000)

  it('Win32Job: assign rejects an invalid pid without throwing', () => {
    const job = createWin32Job()
    expect(job).not.toBeNull()
    expect(job!.assign(0x7fffffff)).toBe(false)
    job!.close()
  })
})