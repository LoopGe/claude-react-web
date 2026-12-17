import { describe, expect, it } from 'vitest'
import { runManagedCommand } from './process-runner.js'

const NODE = process.execPath

function run(script: string, opts: Partial<Parameters<typeof runManagedCommand>[0]> = {}) {
  return runManagedCommand({
    executable: NODE,
    args: ['-e', script],
    signal: new AbortController().signal,
    ...opts,
  })
}

describe('runManagedCommand', () => {
  it('runs an absolute executable with arguments and returns captured output', async () => {
    const result = await run("process.stdout.write('hello'); process.stderr.write('warn'); process.exitCode = 2")
    expect(result).toEqual({ exitCode: 2, stdout: 'hello', stderr: 'warn' })
  })

  it('rejects a non-absolute or missing executable', async () => {
    await expect(runManagedCommand({
      executable: 'node',
      args: [],
      signal: new AbortController().signal,
    })).rejects.toThrow(/absolute path/)
    await expect(runManagedCommand({
      executable: `${NODE}-does-not-exist`,
      args: [],
      signal: new AbortController().signal,
    })).rejects.toThrow(/not available/)
  })

  it('streams lines split on LF, CRLF and lone CR to both stdout and stderr', async () => {
    const lines: string[] = []
    const result = await run(
      "process.stdout.write('a\\r\\nb\\rc\\nlast'); process.stderr.write('err1\\nerr2\\n')",
      { onLine: (line) => lines.push(line) },
    )
    expect(result.exitCode).toBe(0)
    expect(lines).toEqual(expect.arrayContaining(['a', 'b', 'c', 'last', 'err1', 'err2']))
    expect(result.stdout).toBe('a\r\nb\rc\nlast')
  })

  it('kills the process and rejects on timeout', async () => {
    await expect(run('setTimeout(() => {}, 10000)', { timeoutMs: 80 })).rejects.toThrow(/timed out/)
  })

  it('kills the process and rejects when aborted', async () => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 80)
    await expect(run('setTimeout(() => {}, 10000)', { signal: controller.signal })).rejects.toThrow(/cancelled/)
  })

  it('rejects when stdout exceeds 1 MiB', async () => {
    await expect(run(
      "process.stdout.write(Buffer.alloc(1024 * 1024 + 10, 'a'))",
    )).rejects.toThrow(/exceeded 1 MiB/)
  })

  it('keeps only the last 4 KiB of stderr', async () => {
    const result = await run("process.stderr.write('x'.repeat(5000) + 'TAIL')")
    expect(result.exitCode).toBe(0)
    expect(Buffer.byteLength(result.stderr, 'utf8')).toBeLessThanOrEqual(4096)
    expect(result.stderr.endsWith('TAIL')).toBe(true)
  })
})
