// Fixture: Service — framework verification only.
// - fixture.service.store: round-trips a value through the storage Host API.
// - fixture.service.crash: exits the subprocess (exercises crash quarantine).
// - mentions.candidates / mentions.resolve: one declared mention source
//   (`@ticket:`), echoing the query so the host's sanitising is observable.

import { setup } from '../../_lib/runtime.mjs'

const TICKETS = [
  { id: 'T-1', label: 'Login test is flaky', description: 'suite: auth' },
  { id: 'T-2', label: 'Build is slow', description: 'suite: ci' },
]

setup({
  activate: async () => ({ ok: true }),
  deactivate: async () => ({ ok: true }),
  'mentions.candidates': async ({ query, limit }) => {
    const q = String(query ?? '').toLowerCase()
    return {
      items: [
        ...TICKETS.filter((t) => t.label.toLowerCase().includes(q) || t.id.toLowerCase().includes(q)),
        // Deliberately invalid: the host must drop it, not the plugin's job.
        { id: 'has space', label: 'invalid id' },
      ].slice(0, limit ?? 12),
    }
  },
  'mentions.resolve': async ({ id }) => {
    if (id === 'T-2') return { text: '' } // empty text → host marks it unavailable
    return { title: `${id} · ticket`, text: `Ticket ${id}: login test is flaky.` }
  },
  executeCommand: async ({ invocationId, commandId, context }) => {
    if (commandId === 'fixture.service.crash') {
      process.exit(1)
    }
    // store: set then get, echo the value back.
    await globalThis.__callHost('storage.set', { scope: 'global', key: 'fixture', value: 'roundtripped' })
    const got = await globalThis.__callHost('storage.get', { scope: 'global', key: 'fixture' })
    return {
      type: 'notification',
      invocationId,
      level: 'success',
      content: { kind: 'text', text: `storage round-trip: ${got?.value ?? '(missing)'}` },
    }
  },
})
