// Shared timing/formatting helpers for scripts/bench-*.ts.

import { performance } from 'node:perf_hooks'

export interface TimingStats {
  median: number
  best: number
  worst: number
  samples: number
}

export function stats(samples: number[]): TimingStats {
  const sorted = [...samples].sort((a, b) => a - b)
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0
  return {
    median,
    best: sorted[0] ?? 0,
    worst: sorted[sorted.length - 1] ?? 0,
    samples: samples.length,
  }
}

export function measureSync(fn: () => void, rounds = 5, warmup = 1): TimingStats {
  for (let i = 0; i < warmup; i++) fn()
  const samples: number[] = []
  for (let i = 0; i < rounds; i++) {
    const t0 = performance.now()
    fn()
    samples.push(performance.now() - t0)
  }
  return stats(samples)
}

export async function measureAsync(fn: () => Promise<void>, rounds = 5, warmup = 1): Promise<TimingStats> {
  for (let i = 0; i < warmup; i++) await fn()
  const samples: number[] = []
  for (let i = 0; i < rounds; i++) {
    const t0 = performance.now()
    await fn()
    samples.push(performance.now() - t0)
  }
  return stats(samples)
}

export function formatMs(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`
  if (ms >= 10) return `${ms.toFixed(1)} ms`
  if (ms >= 1) return `${ms.toFixed(2)} ms`
  return `${(ms * 1000).toFixed(1)} µs`
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

export function row(label: string, width: number, ...cols: string[]): void {
  console.log(`${label.padEnd(width)} ${cols.join('  ')}`)
}
