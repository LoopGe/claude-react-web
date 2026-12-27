// Browser benchmark entry (bundled by scripts/bench-image-normalize.ts):
// generates a large source image in canvas, then times preparePastedImage
// (decode → downscale → alpha scan → quality ladder → verify).

import { preparePastedImage } from '../../src/utils/image-normalize.js'

declare global {
  interface Window {
    __benchImageNormalize?: (opts?: { width?: number; height?: number; alpha?: boolean; rounds?: number }) => Promise<{
      sourceBytes: number
      outBytes: number
      width: number
      height: number
      mediaType: string
      medianMs: number
      bestMs: number
    }>
  }
}

function makeSource(width: number, height: number, alpha: boolean): Promise<Blob> {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('2d context unavailable')
  const image = ctx.createImageData(width, height)
  const data = image.data
  let seed = 123456789
  for (let i = 0; i < data.length; i += 4) {
    seed = (seed * 1664525 + 1013904223) >>> 0
    data[i] = (seed >>> 24) & 0xff
    data[i + 1] = (seed >>> 16) & 0xff
    data[i + 2] = (seed >>> 8) & 0xff
    data[i + 3] = alpha ? ((seed >>> 0) & 0xff) : 255
  }
  ctx.putImageData(image, 0, 0)
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('source encode failed')), alpha ? 'image/png' : 'image/jpeg', 0.95)
  })
}

window.__benchImageNormalize = async (opts = {}) => {
  const width = opts.width ?? 3000
  const height = opts.height ?? 2000
  const alpha = opts.alpha ?? false
  const rounds = opts.rounds ?? 3
  const source = await makeSource(width, height, alpha)
  const file = new File([source], alpha ? 'bench.png' : 'bench.jpg', { type: source.type })
  const t = ((key: string) => key) as never
  const samples: number[] = []
  let result
  for (let i = 0; i < rounds + 1; i++) {
    const t0 = performance.now()
    result = await preparePastedImage(file, { t })
    const ms = performance.now() - t0
    if (i > 0) samples.push(ms)
  }
  samples.sort((a, b) => a - b)
  return {
    sourceBytes: source.size,
    outBytes: result!.size,
    width: result!.width,
    height: result!.height,
    mediaType: result!.mediaType,
    medianMs: samples[Math.floor(samples.length / 2)]!,
    bestMs: samples[0]!,
  }
}
