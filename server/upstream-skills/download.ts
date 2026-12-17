// Bounded HTTPS download for pinned upstream skill archives. Mirrors the
// network broker's SSRF defenses: HTTPS only, verified-IP lookup (no DNS
// rebinding), bounded redirects, response size cap and timeout.

import { request as httpsRequest, Agent } from 'node:https'
import { isPrivateIP } from '../ssrf.js'
import { createSafeLookup } from '../safe-dns.js'

const safeLookup = createSafeLookup(isPrivateIP)
const MAX_REDIRECTS = 3

export interface DownloadOptions {
  timeoutMs: number
  maxBytes: number
  signal?: AbortSignal
}

export function fetchHttpsBuffer(rawUrl: string, opts: DownloadOptions): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    let settled = false
    const finish = (err: Error | null, data?: Buffer): void => {
      if (settled) return
      settled = true
      opts.signal?.removeEventListener('abort', onAbort)
      if (err) reject(err)
      else resolve(data ?? Buffer.alloc(0))
    }
    const onAbort = (): void => { finish(new Error('download aborted')) }
    if (opts.signal?.aborted) {
      finish(new Error('download aborted'))
      return
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true })

    const requestOnce = (urlText: string, redirects: number): void => {
      let url: URL
      try {
        url = new URL(urlText)
      } catch {
        finish(new Error(`invalid download url: ${urlText}`))
        return
      }
      if (url.protocol !== 'https:' || url.username || url.password) {
        finish(new Error('only credentialed-free HTTPS downloads are allowed'))
        return
      }
      const agent = new Agent({ lookup: safeLookup as never })
      const req = httpsRequest(url, { method: 'GET', agent, headers: { 'user-agent': 'claude-react-web' } }, (res) => {
        const status = res.statusCode ?? 0
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume()
          if (redirects >= MAX_REDIRECTS) {
            finish(new Error('too many redirects'))
            return
          }
          const next = new URL(res.headers.location, url).toString()
          requestOnce(next, redirects + 1)
          return
        }
        if (status < 200 || status >= 300) {
          res.resume()
          finish(new Error(`download failed with HTTP ${status}`))
          return
        }
        const chunks: Buffer[] = []
        let total = 0
        res.on('data', (chunk: Buffer) => {
          total += chunk.length
          if (total > opts.maxBytes) {
            res.destroy()
            finish(new Error('download exceeded the size limit'))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => finish(null, Buffer.concat(chunks)))
        res.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err))))
      })
      const timer = setTimeout(() => {
        req.destroy(new Error(`download timed out after ${opts.timeoutMs}ms`))
      }, opts.timeoutMs)
      timer.unref?.()
      req.on('close', () => clearTimeout(timer))
      req.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err))))
      req.end()
    }
    requestOnce(rawUrl, 0)
  })
}
