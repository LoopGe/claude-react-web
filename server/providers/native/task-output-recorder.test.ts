// server/providers/native/task-output-recorder.test.ts
import { describe, expect, it } from 'vitest'
import { TaskOutputRecorder } from './task-output-recorder.js'
import type { TaskOutputRunWriter } from '../../task-output-store.js'
import { TASK_OUTPUT_PRE_DETACH_BYTES } from '../../../shared/task-output.js'
import type { TaskOutputChunk } from '../../../shared/task-output.js'

/** Minimal writer double: records batches and the finalize call. */
function fakeWriter() {
  const writer = {
    batches: [] as TaskOutputChunk[][],
    finalized: null as { exitCode?: number; droppedBytes?: number } | null,
    error: null as string | null,
    append(chunks: readonly TaskOutputChunk[]) {
      writer.batches.push(chunks.map((chunk) => ({ ...chunk })))
    },
    finalize(meta: { exitCode?: number; droppedBytes?: number } = {}) {
      writer.finalized = meta
      return Promise.resolve()
    },
    dispose() {
      return Promise.resolve()
    },
  }
  return writer
}

function setup() {
  const writer = fakeWriter()
  let opened = 0
  const recorder = new TaskOutputRecorder(() => {
    opened++
    return writer as unknown as TaskOutputRunWriter
  })
  return { recorder, writer, opened: () => opened }
}

function textOf(writer: ReturnType<typeof fakeWriter>): { text: string; firstAt: number } {
  const chunks = writer.batches.flat()
  return { text: chunks.map((chunk) => chunk.text).join(''), firstAt: chunks[0]?.at ?? -1 }
}

describe('TaskOutputRecorder', () => {
  it('buffers without opening a writer while foreground', () => {
    const { recorder, writer, opened } = setup()
    recorder.push('stdout', Buffer.from('hello\n'))
    recorder.push('stderr', Buffer.from('warn\n'))
    expect(opened()).toBe(0)
    expect(writer.batches).toEqual([])
    expect(recorder.total).toBe(11)
  })

  it('discards the buffer at settle when it never detached', async () => {
    const { recorder, writer, opened } = setup()
    recorder.push('stdout', Buffer.from('hello\n'))
    await recorder.finalize({ exitCode: 0 })
    expect(opened()).toBe(0)
    expect(writer.batches).toEqual([])
    expect(writer.finalized).toBeNull()
  })

  it('writes the buffered tail on detach, then streams', async () => {
    const { recorder, writer } = setup()
    recorder.push('stdout', Buffer.from('early\n'))
    recorder.startDurable()
    recorder.push('stdout', Buffer.from('late\n'))
    // The post-detach chunk is still batched (100 ms timer); settle to see it.
    await recorder.finalize()
    const { text, firstAt } = textOf(writer)
    expect(firstAt).toBe(0)
    expect(text).toBe('early\nlate\n')
  })

  it('head-drops the pre-detach buffer at the cap and keeps the newest span', () => {
    const { recorder, writer } = setup()
    const oneKiB = Buffer.alloc(1024, 'x')
    for (let i = 0; i < 300; i++) recorder.push('stdout', oneKiB)
    recorder.startDurable()
    const chunks = writer.batches.flat()
    const kept = chunks.reduce((sum, chunk) => sum + chunk.bytes, 0)
    expect(kept).toBe(TASK_OUTPUT_PRE_DETACH_BYTES)
    expect(chunks[0].at).toBe(300 * 1024 - TASK_OUTPUT_PRE_DETACH_BYTES)
  })

  it('never mints U+FFFD at the handoff: a split code point decodes whole', async () => {
    const { recorder, writer } = setup()
    const emoji = Buffer.from('x😀y')
    // Split inside the 4-byte emoji: 1 byte of 'x', then 2 bytes of the emoji.
    recorder.push('stdout', emoji.subarray(0, 3))
    recorder.startDurable()
    recorder.push('stdout', emoji.subarray(3))
    await recorder.finalize()
    const { text } = textOf(writer)
    expect(text).toBe('x😀y')
    expect(text).not.toContain('\uFFFD')
  })

  it('drains the decoder as a zero-byte tail record and finalizes with the exit code', async () => {
    const { recorder, writer } = setup()
    recorder.startDurable()
    recorder.push('stdout', Buffer.from('ok'))
    // A lone lead byte: the streaming decoder holds it, so the flush mints its
    // U+FFFD at `at === total` with bytes 0 — the ring's close() rule.
    recorder.push('stderr', new Uint8Array([0xe2]))
    await recorder.finalize({ exitCode: 3 })
    const chunks = writer.batches.flat()
    const tail = chunks[chunks.length - 1]
    expect(tail).toMatchObject({ bytes: 0, at: 3, text: '\uFFFD' })
    expect(writer.finalized).toEqual({ exitCode: 3, droppedBytes: 0 })
  })

  it('counts bytes dropped from the front of an oversized batch', async () => {
    const { recorder, writer } = setup()
    recorder.startDurable()
    // One chunk past the 512 KiB pending ceiling: the queue keeps the newest
    // span and the drop is reported to the run's meta.
    const huge = 'y'.repeat(600 * 1024)
    recorder.push('stdout', Buffer.from(huge))
    recorder.push('stdout', Buffer.from('tail'))
    await recorder.finalize()
    expect(writer.finalized?.droppedBytes).toBe(600 * 1024)
    expect(textOf(writer).text).toBe('tail')
  })
})
