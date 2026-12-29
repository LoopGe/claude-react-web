import { describe, expect, it } from 'vitest'
import { DEFAULTS, normalizeConfigFile } from './config-normalize.js'

describe('normalizeConfigFile', () => {
  it('returns frozen defaults for an empty config', () => {
    const result = normalizeConfigFile({}, { logLevelFromEnv: true, logScopesFromEnv: true })
    expect(result.config).toMatchObject({
      historyCap: DEFAULTS.historyCap,
      sandbox: { mode: 'workspace-write' },
      automations: { enabled: true, maxConcurrentRuns: 4 },
      mentionsPayloadEnabled: true,
      appToolsGit: true,
    })
    expect(Object.isFrozen(result.config)).toBe(true)
    expect(result.notices.filter((n) => n.level === 'warn')).toEqual([])
  })

  it('normalizes valid fields and emits notices without touching global state', () => {
    const result = normalizeConfigFile({
      maxUploadBytes: 1234.6,
      historyCap: 900,
      sandbox: { mode: 'off' },
      automations: { enabled: false, maxConcurrentRuns: 8 },
      updateCheckRegistry: '  https://example.test/npm  ',
      fileSnapshots: false,
      mentions: { payload: { enabled: false } },
      appToolsGit: false,
      logLevel: 'debug',
      logScopes: ['http', 'config'],
    }, { logLevelFromEnv: false, logScopesFromEnv: false })
    expect(result.config).toMatchObject({
      maxUploadBytes: 1235,
      historyCap: 900,
      sandbox: { mode: 'off' },
      automations: { enabled: false, maxConcurrentRuns: 8 },
      updateCheckRegistry: 'https://example.test/npm',
      fileSnapshots: false,
      mentionsPayloadEnabled: false,
      appToolsGit: false,
    })
    expect(result.config.firstPartyTools['git-tools']).toEqual({ enabled: false })
    expect(result.logUpdate).toEqual({ level: 'debug', scopes: ['http', 'config'] })
    expect(result.notices.some((n) => n.message.includes('sandbox.mode: off'))).toBe(true)
  })

  it('warns and falls back on invalid enum/shape/numeric values', () => {
    const result = normalizeConfigFile({
      sandbox: { mode: 'unsafe' },
      automations: { enabled: 'yes', maxConcurrentRuns: 99 },
      skillCatalogDescriptionMaxLength: 2,
      rowGap: 'nonsense',
      nativeAutoCompactRatio: 5,
    } as never, { logLevelFromEnv: true, logScopesFromEnv: true })
    expect(result.config.sandbox).toEqual({ mode: 'workspace-write' })
    expect(result.config.automations).toEqual({ enabled: true, maxConcurrentRuns: 4 })
    expect(result.config.skillCatalogDescriptionMaxLength).toBe(DEFAULTS.skillCatalogDescriptionMaxLength)
    expect(result.config.rowGap).toBe(DEFAULTS.rowGap)
    expect(result.config.nativeAutoCompactRatio).toBe(1)
    expect(result.notices.filter((n) => n.level === 'warn')).toEqual(expect.arrayContaining([
      expect.objectContaining({ message: expect.stringContaining('ignoring invalid sandbox.mode') }),
      expect.objectContaining({ message: expect.stringContaining('ignoring invalid automations.enabled') }),
      expect.objectContaining({ message: expect.stringContaining('ignoring invalid automations.maxConcurrentRuns') }),
      expect.objectContaining({ message: expect.stringContaining('ignoring invalid skillCatalogDescriptionMaxLength') }),
    ]))
    expect(result.logUpdate).toEqual({})
  })

  it('keeps structured firstPartyTools authoritative over the legacy appToolsGit flag', () => {
    const structured = normalizeConfigFile({
      firstPartyTools: { 'git-tools': { enabled: false } },
      appToolsGit: true,
    })
    expect(structured.config.firstPartyTools['git-tools']).toEqual({ enabled: false })
    expect(structured.config.appToolsGit).toBe(false)

    const flatOnly = normalizeConfigFile({ appToolsGit: false })
    expect(flatOnly.config.appToolsGit).toBe(false)
    expect(flatOnly.config.firstPartyTools['git-tools']).toEqual({ enabled: false })
  })
})
