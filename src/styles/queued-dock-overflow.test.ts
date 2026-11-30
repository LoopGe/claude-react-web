// The queued dock replaces scrollable transcript bubbles with a column of
// cards inside the never-shrinking .chat-dock. Without its own height cap +
// scroll, a deep queue spills past the bottom stack's 45% cap and the oldest
// cards clip above the panel top, unreachable. Pin the overflow contract.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const css = readFileSync(new URL('./chat.css', import.meta.url), 'utf8')

function block(sel: string): string {
  const m = css.match(new RegExp(`\\${sel}\\s*\\{([^}]*)\\}`))
  expect(m, `${sel} rule exists`).not.toBeNull()
  return m![1]!
}

describe('queued dock overflow', () => {
  it('.queued-messages caps its height and scrolls', () => {
    const body = block('.queued-messages')
    expect(body).toMatch(/max-height:/)
    expect(body).toMatch(/overflow-y:\s*auto/)
  })
})
