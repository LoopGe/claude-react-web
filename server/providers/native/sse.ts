// server/providers/native/sse.ts
/** Minimal SSE parser: yields `{ event, data }` pairs from a byte stream.
 *  Handles CRLF, comment lines, and events split across chunks. */
import { SliceBudget } from '../../cooperative-yield.js'

export interface SseEvent {
  event: string
  data: unknown
}

export interface SseStreamOptions {
  /** Literal data payloads that are stream sentinels rather than JSON —
   *  OpenAI's `[DONE]`. Returned as the raw string; any other non-JSON data
   *  still throws 'invalid sse data'. */
  rawSentinels?: readonly string[]
}

export async function* parseSseStream(body: ReadableStream<Uint8Array>, opts?: SseStreamOptions): AsyncIterable<SseEvent> {
  const decoder = new TextDecoder()
  const sliceBudget = new SliceBudget()
  // Read via getReader()/read() rather than `for await (… of body)`: the DOM-lib
  // ReadableStream (this module is pulled into the browser tsconfig through a
  // src test's transitive import) has no [Symbol.asyncIterator], so the async
  // iterator form fails TS2504 there. The reader loop is portable across the
  // DOM and Node libs and behavior-identical.
  const reader = body.getReader()
  let buffer = ''
  let eventName = ''
  let dataLines: string[] = []
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done || value === undefined) break
      buffer += decoder.decode(value, { stream: true })
      let idx: number
      while ((idx = buffer.search(/\r?\n/)) >= 0) {
        const line = buffer.slice(0, idx)
        buffer = buffer.slice(idx + (buffer[idx] === '\r' ? 2 : 1))
        if (line.startsWith(':')) continue
        if (line.startsWith('event:')) eventName = line.slice(6).trim()
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
        else if (line === '') {
          if (dataLines.length > 0) {
            const raw = dataLines.join('\n')
            let data: unknown
            try {
              data = JSON.parse(raw)
            } catch {
              if (opts?.rawSentinels?.includes(raw)) data = raw
              else throw new Error('invalid sse data')
            }
            await sliceBudget.beforeWork()
            yield { event: eventName, data }
          }
          eventName = ''
          dataLines = []
        }
      }
    }
  } finally {
    reader.releaseLock()
  }
}
