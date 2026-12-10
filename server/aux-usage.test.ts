import { describe, expect, it } from 'vitest'
import { AuxUsageTracker } from './aux-usage.js'

describe('AuxUsageTracker', () => {
  it('aggregates reads, calls and models per caller', () => {
    const t = new AuxUsageTracker()
    t.record('s1', 'recap', { inputTokens: 100, outputTokens: 20 }, 'model-a')
    t.record('s1', 'recap', {
      inputTokens: 50,
      outputTokens: 10,
      cacheReadInputTokens: 4000,
      cacheCreationInputTokens: 300,
    }, 'model-b')
    t.record('s1', 'promptSuggestion', { inputTokens: 5, outputTokens: 2 }, 'model-a', 3)

    expect(t.snapshot('s1')).toEqual({
      recap: {
        calls: 2,
        inputTokens: 150,
        outputTokens: 30,
        cacheReadInputTokens: 4000,
        cacheCreationInputTokens: 300,
        models: ['model-a', 'model-b'],
      },
      promptSuggestion: {
        calls: 3,
        inputTokens: 5,
        outputTokens: 2,
        models: ['model-a'],
      },
    })
  })

  it('keeps cache fields absent until a reading carried them', () => {
    const t = new AuxUsageTracker()
    t.record('s1', 'webFetch', { inputTokens: 1, outputTokens: 2 })
    const entry = t.snapshot('s1').webFetch!
    expect(entry).not.toHaveProperty('cacheReadInputTokens')
    expect(entry).not.toHaveProperty('cacheCreationInputTokens')

    t.record('s1', 'webFetch', { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0 })
    expect(t.snapshot('s1').webFetch).toMatchObject({ cacheReadInputTokens: 0 })
  })

  it('isolates sessions and forgets a cleared one', () => {
    const t = new AuxUsageTracker()
    t.record('a', 'recap', { inputTokens: 1, outputTokens: 1 })
    t.record('b', 'recap', { inputTokens: 2, outputTokens: 2 })
    expect(t.snapshot('a').recap?.inputTokens).toBe(1)
    expect(t.snapshot('b').recap?.inputTokens).toBe(2)
    t.clear('a')
    expect(t.snapshot('a')).toEqual({})
    expect(t.snapshot('b').recap?.inputTokens).toBe(2)
  })

  it('ignores zero-call records and caps the model list', () => {
    const t = new AuxUsageTracker()
    t.record('s1', 'agentHook', { inputTokens: 1, outputTokens: 1 }, 'm0', 0)
    expect(t.snapshot('s1')).toEqual({})

    for (let i = 0; i < 20; i++) {
      t.record('s1', 'dream', { inputTokens: 1, outputTokens: 1 }, `m${i}`)
    }
    const models = t.snapshot('s1').dream!.models!
    expect(models).toHaveLength(8)
    expect(models[0]).toBe('m0')
  })
})