import { describe, expect, it, vi } from 'vitest'
import {
  composeMentionContext,
  mayContainActionMention,
  payloadFamilies,
  rewriteActionBlocks,
  rewriteActionText,
  type PayloadFamily,
} from './mention-pipeline.js'
import { contextGroupBytes, type ContextGroup, type ContextRefSnapshot } from './mention-context.js'
import { buildActionContextGroup } from './mention-actions.js'
import { ACTION_MENTION_LIMIT, type ActionMention } from '../shared/mention-actions.js'

function group(heading: string, label: string): { group: { heading: string; refs: ContextRefSnapshot[] }; refCount: number; bytes: number; trimmed: boolean } {
  const refs: ContextRefSnapshot[] = [{ label, detail: null, lines: ['line'], note: null, unavailable: null }]
  return { group: { heading, refs }, refCount: 1, bytes: 5, trimmed: false }
}

const fakeSource = { getTranscriptWindow: async () => ({ messages: [], totalCount: 0, degraded: false }) }
const baseContext = { source: fakeSource, targetId: 'self', signal: new AbortController().signal }

function family(
  id: string,
  hits: Array<{ index: number; ref: unknown }>,
  build: PayloadFamily['build'],
): PayloadFamily {
  return { id, mayMatch: () => true, collect: () => hits, build }
}

describe('composeMentionContext — cap and order', () => {
  it('caps refs across families by document order', async () => {
    const a = family('session', [{ index: 0, ref: 'a0' }, { index: 2, ref: 'a2' }], async () => group('A', 'a'))
    const b = family('url', [{ index: 1, ref: 'b1' }], async () => group('B', 'b'))
    const out = await composeMentionContext({ families: [a, b], text: 'x', context: baseContext })
    expect(out).not.toBeNull()
    // index 0 and 1 survive; index 2 is dropped by the global cap.
    expect(out).toContain('refs=2')
    expect(out).toContain('## A')
    expect(out).toContain('## B')
  })

  it('renders groups in registry order, not mention order', async () => {
    const session = family('session', [{ index: 5, ref: 's' }], async () => group('Referenced sessions', 's'))
    const url = family('url', [{ index: 1, ref: 'u' }], async () => group('Referenced links', 'u'))
    const out = await composeMentionContext({ families: [session, url], text: 'x', context: baseContext })
    expect(out!.indexOf('## Referenced sessions')).toBeLessThan(out!.indexOf('## Referenced links'))
  })

  it('returns null when nothing matched and no action', async () => {
    const empty = family('session', [], async () => null)
    expect(await composeMentionContext({ families: [empty], text: 'hi', context: baseContext })).toBeNull()
  })
})

describe('composeMentionContext — fail-open per family', () => {
  it('drops only the throwing family', async () => {
    const bad = family('session', [{ index: 0, ref: 'x' }], async () => {
      throw new Error('resolver bug')
    })
    const good = family('url', [{ index: 1, ref: 'y' }], async () => group('Referenced links', 'y'))
    const out = await composeMentionContext({ families: [bad, good], text: 'x', context: baseContext })
    expect(out).not.toBeNull()
    expect(out).not.toContain('## A')
    expect(out).toContain('## Referenced links')
  })

  it('keeps an action-only envelope when every payload family throws', async () => {
    const bad = family('session', [{ index: 0, ref: 'x' }], async () => {
      throw new Error('boom')
    })
    const out = await composeMentionContext({
      families: [bad],
      text: 'x',
      context: baseContext,
      actions: [{ kind: 'skill', name: 'pdf', text: '$pdf', index: 0, length: 4 }],
    })
    expect(out).toContain('## Requested actions')
    expect(out).toContain('actions=1')
  })
})

describe('composeMentionContext — budget', () => {
  it('hands the remaining ceiling to the next family', async () => {
    const seen: number[] = []
    const a = family('session', [{ index: 0, ref: 'a' }], async () => {
      const built = group('A', 'a')
      return { group: built.group, refCount: 1, bytes: 100, trimmed: false }
    })
    const b = family('url', [{ index: 1, ref: 'b' }], async (_refs, _ctx, budget) => {
      seen.push(budget)
      return { group: group('B', 'b').group, refCount: 1, bytes: 1, trimmed: false }
    })
    await composeMentionContext({ families: [a, b], text: 'x', context: baseContext, maxBytes: 1000 })
    expect(seen).toEqual([900])
  })

  it('reserves a share for a later family when the ceiling is tight', async () => {
    const seen: Record<string, number> = {}
    const greedy: PayloadFamily = {
      ...family('session', [{ index: 0, ref: 'a' }], async (_refs, _ctx, budget) => {
        seen.a = budget
        return { group: group('A', 'a').group, refCount: 1, bytes: budget, trimmed: false }
      }),
      weight: 3,
    }
    const later: PayloadFamily = {
      ...family('file', [{ index: 1, ref: 'b' }], async (_refs, _ctx, budget) => {
        seen.b = budget
        return { group: group('B', 'b').group, refCount: 1, bytes: 1, trimmed: false }
      }),
      weight: 1,
    }
    await composeMentionContext({ families: [greedy, later], text: 'x', context: baseContext, maxBytes: 100 })
    expect(seen).toEqual({ a: 75, b: 25 }) // 3:1 weights, so the file ref is never starved
  })

  it('lets a later family reuse what an earlier one did not spend', async () => {
    const seen: Record<string, number> = {}
    const frugal: PayloadFamily = {
      ...family('session', [{ index: 0, ref: 'a' }], async (_refs, _ctx, budget) => {
        seen.a = budget
        return { group: group('A', 'a').group, refCount: 1, bytes: 10, trimmed: false }
      }),
      weight: 3,
    }
    const later: PayloadFamily = {
      ...family('file', [{ index: 1, ref: 'b' }], async (_refs, _ctx, budget) => {
        seen.b = budget
        return { group: group('B', 'b').group, refCount: 1, bytes: 1, trimmed: false }
      }),
      weight: 1,
    }
    await composeMentionContext({ families: [frugal, later], text: 'x', context: baseContext, maxBytes: 100 })
    expect(seen).toEqual({ a: 75, b: 90 })
  })

  it('keeps first-come at the full ceiling (reservation is for tight budgets only)', async () => {
    const seen: number[] = []
    const a = family('session', [{ index: 0, ref: 'a' }], async (_refs, _ctx, budget) => {
      seen.push(budget)
      return { group: group('A', 'a').group, refCount: 1, bytes: 1, trimmed: false }
    })
    const b = family('file', [{ index: 1, ref: 'b' }], async (_refs, _ctx, budget) => {
      seen.push(budget)
      return { group: group('B', 'b').group, refCount: 1, bytes: 1, trimmed: false }
    })
    await composeMentionContext({ families: [a, b], text: 'x', context: baseContext })
    expect(seen).toEqual([192 * 1024, 192 * 1024 - 1])
  })
})

describe('composeMentionContext — quoted passages are inert', () => {
  /** A family whose collect derives its hit index from the text, like the real
   *  regex collectors do, so the quote-boundary filter is what decides. */
  const at = (id: string, token: string): PayloadFamily => ({
    id,
    mayMatch: () => true,
    collect: (text) => {
      const index = text.indexOf(token)
      return index < 0 ? [] : [{ index, ref: token }]
    },
    build: async () => group(id, token),
  })

  it('drops a payload token that sits inside a quote run', async () => {
    const out = await composeMentionContext({
      families: [at('file', '@a.ts#L1-2'), at('url', '@url:https://example.com')],
      text: '> earlier answer: see @a.ts#L1-2 and @url:https://example.com',
      context: baseContext,
    })
    expect(out).toBeNull()
  })

  it('keeps a token after the run and drops only the quoted one', async () => {
    const built: unknown[] = []
    const tokens = ['@a.ts#L1-2', '@c.ts#L5-5']
    const fileFamily: PayloadFamily = {
      id: 'file',
      mayMatch: () => true,
      collect: (text) =>
        tokens.flatMap((token) => {
          const index = text.indexOf(token)
          return index < 0 ? [] : [{ index, ref: token }]
        }),
      build: async (refs) => {
        built.push(...refs)
        return group('file', 'a')
      },
    }
    const out = await composeMentionContext({
      families: [fileFamily],
      // The blank line is the shape `expandPastedTextRefs` leaves after a
      // spliced quote; prose after it is the user's own text again.
      text: '> quoted @a.ts#L1-2\n\nnow @c.ts#L5-5',
      context: baseContext,
    })
    // The quoted token never reaches the builder; the unquoted one does.
    expect(built).toEqual(['@c.ts#L5-5'])
    expect(out).toContain('refs=1')
  })

  it('does not treat a mid-line > as a quote', async () => {
    const out = await composeMentionContext({
      families: [at('file', '@a.ts#L1-2')],
      text: 'see > @a.ts#L1-2 here',
      context: baseContext,
    })
    expect(out).toContain('refs=1')
  })

  it('drops a payload token inside a fenced code block (phase 7.5)', async () => {
    const out = await composeMentionContext({
      families: [at('file', '@a.ts#L1-2'), at('url', '@url:https://example.com')],
      text: 'this breaks:\n```\n> @a.ts#L1-2\n@url:https://example.com\n```\n',
      context: baseContext,
    })
    expect(out).toBeNull()
  })

  it('keeps a token outside the fence and drops the fenced one', async () => {
    const built: unknown[] = []
    const tokens = ['@a.ts#L1-2', '@c.ts#L5-5']
    const fileFamily: PayloadFamily = {
      id: 'file',
      mayMatch: () => true,
      collect: (text) =>
        tokens.flatMap((token) => {
          const index = text.indexOf(token)
          return index < 0 ? [] : [{ index, ref: token }]
        }),
      build: async (refs) => {
        built.push(...refs)
        return group('file', 'a')
      },
    }
    const out = await composeMentionContext({
      families: [fileFamily],
      text: '```\n@a.ts#L1-2\n```\n\nnow @c.ts#L5-5',
      context: baseContext,
    })
    expect(built).toEqual(['@c.ts#L5-5'])
    expect(out).toContain('refs=1')
  })
})

describe('composeMentionContext — plugin descriptors (7.7)', () => {
  const pluginAction: ActionMention = { kind: 'plugin', name: 'demo', text: '@plugin:demo', index: 0, length: 12 }
  const descriptor = (lines: string[]): ContextGroup => ({
    heading: 'Referenced plugins',
    countsTowardTotals: false,
    refs: [{ marker: '@', label: 'plugin:demo', detail: 'plugin metadata', lines, note: null, unavailable: null }],
  })

  it('renders the block between the directives and the payload sections', async () => {
    const out = await composeMentionContext({
      families: [family('session', [{ index: 5, ref: 's' }], async () => group('Referenced sessions', 's'))],
      text: 'x',
      context: baseContext,
      actions: [pluginAction],
      describePlugins: async () => descriptor(['name: demo']),
    })
    expect(out).not.toBeNull()
    expect(out!.indexOf('## Requested actions')).toBeLessThan(out!.indexOf('## Referenced plugins'))
    expect(out!.indexOf('## Referenced plugins')).toBeLessThan(out!.indexOf('## Referenced sessions'))
  })

  it('does not inflate the kept tally: the actions count already reports it', async () => {
    const out = await composeMentionContext({
      families: [],
      text: 'hi',
      context: baseContext,
      actions: [pluginAction],
      describePlugins: async () => descriptor(['name: demo']),
    })
    expect(out).toContain('refs=0 kept=0')
    expect(out).toContain('actions=1')
  })

  it('prices the block before the payload families', async () => {
    const seen: number[] = []
    const session = family('session', [{ index: 0, ref: 's' }], async (_refs, _ctx, budget) => {
      seen.push(budget)
      return group('Referenced sessions', 's')
    })
    await composeMentionContext({
      families: [session],
      text: 'x',
      context: baseContext,
      actions: [pluginAction],
      describePlugins: async () => descriptor(['x'.repeat(100)]),
      maxBytes: 1000,
    })
    const actionBytes = contextGroupBytes(buildActionContextGroup([pluginAction]))
    // 100 chars + the line's trailing newline byte are spent before the family.
    expect(seen[0]).toBe(1000 - actionBytes - 101)
  })

  it('drops only the block when the resolver throws', async () => {
    const out = await composeMentionContext({
      families: [],
      text: 'hi',
      context: baseContext,
      actions: [pluginAction],
      describePlugins: async () => {
        throw new Error('store bug')
      },
    })
    expect(out).toContain('## Requested actions')
    expect(out).not.toContain('## Referenced plugins')
  })

  it('asks for nothing when the resolved block is empty', async () => {
    const out = await composeMentionContext({
      families: [],
      text: 'hi',
      context: baseContext,
      actions: [pluginAction],
      describePlugins: async () => null,
    })
    expect(out).not.toContain('## Referenced plugins')
  })

  it('never resolves descriptors for non-plugin actions', async () => {
    const describePlugins = vi.fn(async () => descriptor(['name: demo']))
    await composeMentionContext({
      families: [],
      text: 'hi',
      context: baseContext,
      actions: [{ kind: 'skill', name: 'pdf', text: '$pdf', index: 0, length: 4 }],
      describePlugins,
    })
    expect(describePlugins).not.toHaveBeenCalled()
  })
})

describe('action rewrite helpers', () => {
  const catalogs = { agents: ['reviewer'], skills: ['pdf'], plugins: ['quota-monitor'] }

  it('recognizes action tokens in a pre-check', () => {
    expect(mayContainActionMention('hi $pdf')).toBe(true)
    expect(mayContainActionMention('@agent:reviewer')).toBe(true)
    expect(mayContainActionMention('plain text')).toBe(false)
  })

  it('rewrites a text body into one instruction', () => {
    const out = rewriteActionText('please $pdf this', catalogs)
    expect(out.text).toBe('please this')
    expect(out.applied).toHaveLength(1)
  })

  it('applies each action once across blocks and leaves non-text blocks alone', () => {
    const blocks = [
      { type: 'text' as const, text: '@agent:reviewer do it' },
      { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png' as const, data: 'AA==' } },
      { type: 'text' as const, text: 'again @agent:reviewer' },
    ]
    const out = rewriteActionBlocks(blocks, catalogs)
    expect(out.applied).toHaveLength(1)
    expect(out.blocks[0]).toMatchObject({ text: 'do it' })
    expect(out.blocks[1]).toBe(blocks[1])
    // A duplicate in a later block keeps its literal token: the directive
    // already covers it, and stripping it would imply a second application.
    expect(out.blocks[2]).toMatchObject({ text: 'again @agent:reviewer' })
  })

  it('caps at three actions per message', () => {
    const text = '$pdf @agent:reviewer @plugin:quota-monitor $pdf'
    const out = rewriteActionText(text, catalogs)
    expect(out.applied).toHaveLength(ACTION_MENTION_LIMIT)
  })

  it('keeps payload families registry ordered', () => {
    expect(payloadFamilies().map((f) => f.id)).toEqual(['session', 'url', 'file'])
  })
})
