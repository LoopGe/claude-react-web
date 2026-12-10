import { describe, it, expect } from 'vitest'
import { navStripMounted, type NavStripMountInput } from './nav-strip-mount'

// The regressions pinned here: the header nav strip used to unmount when the
// sidebar expanded (its mount condition read sidebarCollapsed), and custom-
// titlebar desktop hosts used to swap it for open-panel tabs. It is a
// permanent header surface on every desktop host now — neither the sidebar's
// collapsed state nor the host chrome may gate it again.
const cases: Array<{ why: string; input: NavStripMountInput; want: boolean }> = [
  {
    why: 'desktop web with the sidebar collapsed → mounted',
    input: { isMobile: false, sidebarCollapsed: true },
    want: true,
  },
  {
    why: 'desktop web with the sidebar expanded → still mounted (the sidebar never gates the strip)',
    input: { isMobile: false, sidebarCollapsed: false },
    want: true,
  },
  {
    why: 'mobile → not mounted (the drawer owns sessions there)',
    input: { isMobile: true, sidebarCollapsed: true },
    want: false,
  },
]

describe('navStripMounted', () => {
  for (const c of cases) {
    it(c.why, () => {
      expect(navStripMounted(c.input)).toBe(c.want)
    })
  }
})
