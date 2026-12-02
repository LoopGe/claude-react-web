import { describe, expect, it } from 'vitest'
import {
  ACTION_MENTION_LIMIT,
  findActionMentions,
  formatActionMention,
  isActionMentionWord,
  rewriteActionMentions,
  stripActionMentions,
} from '../shared/mention-actions'
import { formatSessionMention } from '../shared/session-mention'

const catalogs = {
  agents: ['reviewer', 'code reviewer', 'explorer'],
  skills: ['pdf', 'frontend', 'frontend:component'],
  plugins: ['quota-monitor', 'system-stats'],
}

describe('formatActionMention', () => {
  it('writes plain names unquoted and quotes names with spaces', () => {
    expect(formatActionMention('agent', 'reviewer')).toBe('@agent:reviewer')
    expect(formatActionMention('agent', 'code reviewer')).toBe('@agent:"code reviewer"')
    expect(formatActionMention('plugin', 'quota-monitor')).toBe('@plugin:quota-monitor')
    expect(formatActionMention('skill', 'frontend:component')).toBe('$frontend:component')
  })

  it('round-trips through the scanner', () => {
    for (const [kind, name] of [
      ['agent', 'reviewer'],
      ['agent', 'code reviewer'],
      ['agent', 'say "hi"'],
      ['agent', 'say "hi" twice'],
      ['skill', 'pdf'],
      ['plugin', 'quota-monitor'],
    ] as const) {
      const token = formatActionMention(kind, name)
      expect(findActionMentions(token, {
        agents: ['reviewer', 'code reviewer', 'say "hi"', 'say "hi" twice'],
        skills: ['pdf'],
        plugins: ['quota-monitor'],
      })[0]).toMatchObject({ kind, name })
    }
  })
})

describe('isActionMentionWord', () => {
  it('recognizes the two @ prefixes and nothing else', () => {
    expect(isActionMentionWord('@agent:reviewer')).toBe(true)
    expect(isActionMentionWord('@plugin:quota-monitor')).toBe(true)
    expect(isActionMentionWord('@url:https://x')).toBe(false)
    expect(isActionMentionWord('@src/a.ts')).toBe(false)
    expect(isActionMentionWord('$pdf')).toBe(false)
  })
})

describe('findActionMentions — boundaries', () => {
  it('matches an agent token at a whitespace boundary', () => {
    const [hit] = findActionMentions('ask @agent:reviewer now', catalogs)
    expect(hit).toMatchObject({ kind: 'agent', name: 'reviewer' })
    expect(hit!.text).toBe('@agent:reviewer')
  })

  it('does not match across a non-whitespace boundary', () => {
    expect(findActionMentions('mail@agent:reviewer', catalogs)).toEqual([])
  })

  it('leaves an unknown agent name literal', () => {
    expect(findActionMentions('@agent:nobody', catalogs)).toEqual([])
  })

  it('does not split a longer catalog name', () => {
    // `code` alone is not a catalog name; the whole `code reviewer` is.
    expect(findActionMentions('@agent:code here', catalogs)).toEqual([])
    const [unquoted] = findActionMentions('@agent:code reviewer here', catalogs)
    expect(unquoted).toMatchObject({ kind: 'agent', name: 'code reviewer' })
    const [quoted] = findActionMentions('@agent:"code reviewer" here', catalogs)
    expect(quoted).toMatchObject({ kind: 'agent', name: 'code reviewer' })
  })

  it('matches a skill at $, and rejects money and shell variables', () => {
    expect(findActionMentions('use $pdf please', catalogs)[0]).toMatchObject({ kind: 'skill', name: 'pdf' })
    expect(findActionMentions('costs US$100', catalogs)).toEqual([])
    expect(findActionMentions('echo $HOME', catalogs)).toEqual([])
    expect(findActionMentions('a$pdf', catalogs)).toEqual([])
  })

  it('prefers the longest skill name', () => {
    const [hit] = findActionMentions('$frontend:component', catalogs)
    expect(hit!.name).toBe('frontend:component')
    expect(hit!.text).toBe('$frontend:component')
  })

  it('treats a Han character as a boundary (CJK has no spaces)', () => {
    expect(findActionMentions('用$pdf处理一下', catalogs)[0]).toMatchObject({ kind: 'skill', name: 'pdf' })
    expect(findActionMentions('请用@agent:reviewer', catalogs)[0]).toMatchObject({ kind: 'agent', name: 'reviewer' })
    // Latin letters still bind: `a$pdf` / `US$100` stay prose.
    expect(findActionMentions('a$pdf', catalogs)).toEqual([])
    expect(findActionMentions('价格US$100', catalogs)).toEqual([])
  })

  it('matches a plugin by manifest name', () => {
    expect(findActionMentions('@plugin:quota-monitor', catalogs)[0]).toMatchObject({
      kind: 'plugin',
      name: 'quota-monitor',
    })
  })

  it('drops a name that runs into a continuation character', () => {
    // `reviewer` exists, but the token is `reviewers` — a different word.
    expect(findActionMentions('@agent:reviewers', catalogs)).toEqual([])
  })

  it('never rewrites inside a structured session token or a quoted path', () => {
    // A session titled "Talking $pdf with @agent:reviewer" must not be
    // corrupted by the action rewrite.
    const token = formatSessionMention({ id: 'abc', label: 'Talking $pdf with @agent:reviewer' })
    expect(findActionMentions(`see ${token}`, catalogs)).toEqual([])
    expect(rewriteActionMentions(`see ${token} $pdf`, catalogs).text).toBe(`see ${token}`)
    // A quoted file path may contain a $ too.
    expect(findActionMentions('look @"see $pdf/" now', catalogs)).toEqual([])
  })

  it('leaves an action token inside a quote run literal', () => {
    // The user QUOTED a passage that happens to mention a skill; the quote is
    // inert material, so nothing is applied and the text is byte-identical.
    expect(findActionMentions('> first run $pdf then ship', catalogs)).toEqual([])
    const text = '> first run $pdf then ship\nfine, go on'
    expect(rewriteActionMentions(text, catalogs)).toEqual({ text, applied: [] })
    // A run stops at the first non-quoted line: the action after it applies.
    const mixed = rewriteActionMentions('> note $pdf\n$pdf', catalogs)
    expect(mixed.applied).toHaveLength(1)
    expect(mixed.text).toBe('> note $pdf\n')
  })

  it('leaves an action token inside a fenced code block literal (phase 7.5)', () => {
    // A pasted snippet is material to talk about: rewriting it would corrupt the
    // user's code, so the fence protects its tokens the same way a quote does.
    const text = 'run this:\n```\nclaude $pdf --now\n> @agent:reviewer\n```\nthen ship'
    expect(findActionMentions(text, catalogs)).toEqual([])
    expect(rewriteActionMentions(text, catalogs)).toEqual({ text, applied: [] })
    // The line after the closing fence is ordinary text again.
    expect(rewriteActionMentions('```\n$pdf\n```\n$pdf', catalogs).applied).toHaveLength(1)
  })
})

describe('findActionMentions — dedupe and cap', () => {
  it('keeps the first occurrence of each kind+name', () => {
    const hits = findActionMentions('$pdf then $pdf again', catalogs)
    expect(hits).toHaveLength(1)
    expect(hits[0]!.index).toBe(0)
  })

  it('caps at the limit across kinds, first mention wins', () => {
    const four = {
      agents: ['a1', 'a2'],
      skills: ['s1'],
      plugins: ['p1'],
    }
    const hits = findActionMentions('@agent:a1 @agent:a2 $s1 @plugin:p1', four)
    expect(hits).toHaveLength(ACTION_MENTION_LIMIT)
    expect(hits.map((h) => h.name)).toEqual(['a1', 'a2', 's1'])
  })

  it('honors exclude so a content array applies each action once', () => {
    const exclude = new Set(['skill:pdf'])
    expect(findActionMentions('$pdf $frontend', catalogs, { exclude })).toEqual([
      expect.objectContaining({ kind: 'skill', name: 'frontend' }),
    ])
  })
})

describe('rewriteActionMentions', () => {
  it('removes the token and closes the gap', () => {
    const out = rewriteActionMentions('ask @agent:reviewer now', catalogs)
    expect(out.text).toBe('ask now')
    expect(out.applied).toHaveLength(1)
  })

  it('handles a token-only message', () => {
    const out = rewriteActionMentions('@agent:reviewer', catalogs)
    expect(out.text).toBe('')
  })

  it('strips several tokens in one pass', () => {
    const out = rewriteActionMentions('@agent:reviewer please $pdf this @plugin:system-stats', catalogs)
    expect(out.text).toBe('please this')
    expect(out.applied.map((a) => `${a.kind}:${a.name}`)).toEqual([
      'agent:reviewer',
      'skill:pdf',
      'plugin:system-stats',
    ])
  })

  it('is byte-identical when nothing matches', () => {
    const text = '  @agent:nobody  '
    expect(rewriteActionMentions(text, catalogs)).toEqual({ text, applied: [] })
  })

  it('stripActionMentions is a no-op for an empty list', () => {
    expect(stripActionMentions('hello', [])).toBe('hello')
  })
})
