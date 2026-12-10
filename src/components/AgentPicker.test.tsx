import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { AgentPicker } from './AgentPicker'
import type { StoredAgentDefinition } from '../types'

Element.prototype.scrollIntoView = vi.fn()

afterEach(() => cleanup())

function agent(name: string, description: string): StoredAgentDefinition {
  return {
    name,
    description,
    prompt: '',
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
  } as StoredAgentDefinition
}

function makeProps(overrides: Partial<Parameters<typeof AgentPicker>[0]> = {}) {
  return {
    anchor: { x: 0, y: 0, source: null },
    current: null,
    agents: [agent('reviewer', 'Reviews code changes'), agent('tester', 'Runs the test suite')],
    onSelect: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  }
}

describe('AgentPicker', () => {
  it('searches agent names and descriptions while keeping the Default row', () => {
    render(<AgentPicker {...makeProps()} />)

    fireEvent.change(screen.getByRole('textbox', { name: 'Search agents' }), {
      target: { value: 'rev' },
    })

    expect(screen.getByRole('option', { name: /reviewer/ })).toBeTruthy()
    expect(screen.queryByRole('option', { name: /tester/ })).toBeNull()
    expect(screen.getByRole('option', { name: /Default/ })).toBeTruthy()
  })

  it('shows no matches without removing the Default row', () => {
    render(<AgentPicker {...makeProps()} />)

    fireEvent.change(screen.getByRole('textbox', { name: 'Search agents' }), {
      target: { value: 'zzz' },
    })

    expect(screen.queryByRole('option', { name: /reviewer/ })).toBeNull()
    expect(screen.getByText('No matching agents')).toBeTruthy()
    expect(screen.getByRole('option', { name: /Default/ })).toBeTruthy()
  })

  it('opens the Agents settings from the empty state', () => {
    const onCreateAgent = vi.fn()
    const props = makeProps({ agents: [], onCreateAgent })
    render(<AgentPicker {...props} />)

    fireEvent.click(screen.getByText('Create one in Global Settings → Agents'))

    expect(props.onClose).toHaveBeenCalledOnce()
    expect(onCreateAgent).toHaveBeenCalledOnce()
  })

  it('selects the Default row and an agent row', () => {
    const props = makeProps()
    render(<AgentPicker {...props} />)

    fireEvent.click(screen.getByRole('option', { name: /Default/ }))
    expect(props.onSelect).toHaveBeenCalledWith(null)

    cleanup()
    const next = makeProps()
    render(<AgentPicker {...next} />)
    fireEvent.click(screen.getByRole('option', { name: /reviewer/ }))
    expect(next.onSelect).toHaveBeenCalledWith('reviewer')
  })
})