// Fake system-stats helper used by transport/adapter tests on every platform.
// Modes via FAKE_STATS_MODE:
//   normal (default) | hang-once | hang | exit-once | exit-always | invalid-json
// One-shot modes use FAKE_STATS_MARKER: the first process creates the marker
// and misbehaves, later processes behave normally (proving restart works).
import { existsSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const mode = process.env.FAKE_STATS_MODE ?? 'normal'
const marker = process.env.FAKE_STATS_MARKER

function consumeOnce() {
  if (!marker) return false
  if (existsSync(marker)) return false
  writeFileSync(marker, '1')
  return true
}

if (mode === 'exit-start') process.exit(3)

let sampleCount = 0
const rl = createInterface({ input: process.stdin })

function send(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

rl.on('line', (line) => {
  let request
  try {
    request = JSON.parse(line)
  } catch {
    return
  }
  const id = request.id
  if (request.cmd === 'hello') {
    send({ id, ok: true, result: { protocol: 1, name: 'fake-helper', version: '0.1.0', pid: process.pid } })
    return
  }
  if (request.cmd === 'quit') {
    send({ id, ok: true })
    process.exit(0)
  }
  if (request.cmd !== 'sample') {
    send({ id, ok: false, error: 'unknown cmd' })
    return
  }
  if ((mode === 'hang-once' || mode === 'hang') && (mode === 'hang' || consumeOnce())) return
  if (mode === 'invalid-json') {
    process.stdout.write('not json\n')
    return
  }
  if (mode === 'exit-always' || (mode === 'exit-once' && consumeOnce())) {
    process.exit(2)
  }
  sampleCount += 1
  send({
    id,
    ok: true,
    snapshot: {
      cpu: { currentLoad: 12.5, brand: `Fake CPU ${process.pid}` },
      mem: { total: 1000, used: 250 + sampleCount },
      disks: [{ fs: 'C:', mount: 'C:', size: 500, used: 100 }],
      gpus: [{ model: 'Fake GPU', utilizationGpu: 37.5 }],
    },
  })
})
