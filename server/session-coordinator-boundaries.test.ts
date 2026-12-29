import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

function sourceOf(file: string): string {
  return readFileSync(new URL(`./${file}`, import.meta.url), 'utf8')
}

describe('session coordinator module boundaries', () => {
  const coordinators = ['session-transcript.ts', 'session-usage-compaction.ts', 'session-turn.ts']

  it('never imports SessionManager back into a coordinator', () => {
    for (const file of [...coordinators, 'session-terminal.ts']) {
      expect(sourceOf(file), file).not.toMatch(/from\s+['"]\.\/session-manager(?:\.[jt]s)?['"]/)
    }
  })

  it('keeps the transcript coordinator off the pump and the seed helpers pure of coordinator/pump/manager', () => {
    expect(sourceOf('session-transcript.ts')).not.toMatch(/from\s+['"]\.\/session-pump(?:\.[jt]s)?['"]/)
    const seed = sourceOf('session-transcript-seed.ts')
    expect(seed).not.toMatch(/from\s+['"]\.\/session-transcript(?:\.[jt]s)?['"]/)
    expect(seed).not.toMatch(/from\s+['"]\.\/session-pump(?:\.[jt]s)?['"]/)
    expect(seed).not.toMatch(/from\s+['"]\.\/session-manager(?:\.[jt]s)?['"]/)
  })

  it('keeps usage/compaction independent of turn and of the pump module', () => {
    const usage = sourceOf('session-usage-compaction.ts')
    expect(usage).not.toMatch(/from\s+['"]\.\/session-turn(?:\.[jt]s)?['"]/)
    expect(usage).not.toMatch(/from\s+['"]\.\/session-pump(?:\.[jt]s)?['"]/)
  })

  it('keeps the terminal service independent of the pump and turn modules', () => {
    const terminal = sourceOf('session-terminal.ts')
    expect(terminal).not.toMatch(/from\s+['"]\.\/session-pump(?:\.[jt]s)?['"]/)
    expect(terminal).not.toMatch(/from\s+['"]\.\/session-turn(?:\.[jt]s)?['"]/)
  })

  it('keeps task-event folding independent of the manager and pump loop', () => {
    const taskEvents = sourceOf('session-task-events.ts')
    expect(taskEvents).not.toMatch(/from\s+['"]\.\/session-pump(?:\.[jt]s)?['"]/)
    expect(taskEvents).not.toMatch(/from\s+['"]\.\/session-manager(?:\.[jt]s)?['"]/)
  })

  it('keeps the spawn option builders independent of the manager and pump loop', () => {
    const spawnOptions = sourceOf('session-spawn-options.ts')
    expect(spawnOptions).not.toMatch(/from\s+['"]\.\/session-pump(?:\.[jt]s)?['"]/)
    expect(spawnOptions).not.toMatch(/from\s+['"]\.\/session-manager(?:\.[jt]s)?['"]/)
  })

  it('keeps the control service independent of the manager and pump loop', () => {
    const control = sourceOf('session-control.ts')
    expect(control).not.toMatch(/from\s+['"]\.\/session-pump(?:\.[jt]s)?['"]/)
    expect(control).not.toMatch(/from\s+['"]\.\/session-manager(?:\.[jt]s)?['"]/)
  })

  it('keeps the deletion registry pure of manager and pump imports', () => {
    const registry = sourceOf('session-deletion-registry.ts')
    expect(registry).not.toMatch(/from\s+['"]\.\/session-pump(?:\.[jt]s)?['"]/)
    expect(registry).not.toMatch(/from\s+['"]\.\/session-manager(?:\.[jt]s)?['"]/)
    expect(registry).not.toMatch(/from\s+['"]/); // registry is dependency-free
  })

  it('keeps the deletion coordinator independent of the manager and pump loop', () => {
    const coordinator = sourceOf('session-deletion-coordinator.ts')
    expect(coordinator).not.toMatch(/from\s+['"]\.\/session-pump(?:\.[jt]s)?['"]/)
    expect(coordinator).not.toMatch(/from\s+['"]\.\/session-manager(?:\.[jt]s)?['"]/)
  })

  it('keeps the task-work service independent of the manager and pump loop', () => {
    const taskWork = sourceOf('session-task-work.ts')
    expect(taskWork).not.toMatch(/from\s+['"]\.\/session-pump(?:\.[jt]s)?['"]/)
    expect(taskWork).not.toMatch(/from\s+['"]\.\/session-manager(?:\.[jt]s)?['"]/)
  })

  it('keeps the exec controller independent of the manager and pump loop', () => {
    const exec = sourceOf('session-exec.ts')
    expect(exec).not.toMatch(/from\s+['"]\.\/session-pump(?:\.[jt]s)?['"]/)
    expect(exec).not.toMatch(/from\s+['"]\.\/session-manager(?:\.[jt]s)?['"]/)
  })

  it('keeps cut/fork-discard services independent of the manager and pump loop', () => {
    for (const file of ['session-cut.ts', 'session-fork-discard.ts']) {
      const source = sourceOf(file)
      expect(source, file).not.toMatch(/from\s+['"]\.\/session-pump(?:\.[jt]s)?['"]/)
      expect(source, file).not.toMatch(/from\s+['"]\.\/session-manager(?:\.[jt]s)?['"]/)
    }
  })

  it('keeps the catalog service independent of the manager and pump loop', () => {
    const catalog = sourceOf('session-catalog.ts')
    expect(catalog).not.toMatch(/from\s+['"]\.\/session-pump(?:\.[jt]s)?['"]/)
    expect(catalog).not.toMatch(/from\s+['"]\.\/session-manager(?:\.[jt]s)?['"]/)
  })

  it('keeps the lifecycle coordinator and phase services independent of the manager and pump loop', () => {
    for (const file of [
      'session-lifecycle.ts',
      'session-lifecycle-shared.ts',
      'session-lifecycle-spawn.ts',
      'session-lifecycle-resume.ts',
      'session-lifecycle-teardown.ts',
    ]) {
      const source = sourceOf(file)
      expect(source, file).not.toMatch(/from\s+['"]\.\/session-pump(?:\.[jt]s)?['"]/)
      expect(source, file).not.toMatch(/from\s+['"]\.\/session-manager(?:\.[jt]s)?['"]/)
    }
  })

  it('keeps the recovery coordinator independent of the manager and pump loop', () => {
    const recovery = sourceOf('session-recovery.ts')
    expect(recovery).not.toMatch(/from\s+['"]\.\/session-pump(?:\.[jt]s)?['"]/)
    expect(recovery).not.toMatch(/from\s+['"]\.\/session-manager(?:\.[jt]s)?['"]/)
  })

  it('keeps team collaborators and the host adapter independent of the manager and pump loop', () => {
    const teamFiles = [
      'team-core.ts',
      'team-snapshot-service.ts',
      'team-board-service.ts',
      'team-delivery-service.ts',
      'team-membership-service.ts',
      'team-permission-service.ts',
      'team-worktree-service.ts',
      'session-team-host.ts',
    ]
    for (const file of teamFiles) {
      const source = sourceOf(file)
      expect(source, file).not.toMatch(/from\s+['"]\.\/session-pump(?:\.[jt]s)?['"]/)
      expect(source, file).not.toMatch(/from\s+['"]\.\/session-manager(?:\.[jt]s)?['"]/)
    }
    // The host adapter is the composition boundary over TeamService; team
    // collaborators below it must never import the facade back.
    for (const file of teamFiles.filter((name) => name !== 'session-team-host.ts')) {
      expect(sourceOf(file), file).not.toMatch(/from\s+['"]\.\/team-service(?:\.[jt]s)?['"]/)
    }
  })
})
