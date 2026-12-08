import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { turnDiffResource } from '../../shared/resource-address'

vi.mock('../components/TurnChangesPanel', () => ({
  TurnChangesPanel: (props: { sessionId: string; resultUuid: string; initialIndex: number }) => (
    <div data-testid="turn-review">{`${props.sessionId}|${props.resultUuid}|${props.initialIndex}`}</div>
  ),
}))

import { ResourceTurnDiffBody } from './ResourceTurnDiffBody'

const address = turnDiffResource('s1', 'r1')

describe('ResourceTurnDiffBody', () => {
  it('maps the address and navigation index to the review panel', async () => {
    render(<ResourceTurnDiffBody address={address} params={{ index: '2' }} revision={3} />)
    expect((await screen.findByTestId('turn-review')).textContent).toBe('s1|r1|2')
  })

  it('falls back to the first file when the index is missing or invalid', async () => {
    render(<ResourceTurnDiffBody address={address} params={{ index: 'oops' }} revision={0} />)
    expect((await screen.findByTestId('turn-review')).textContent).toBe('s1|r1|0')
  })

  it('rejects an address that is not a turn review', () => {
    render(<ResourceTurnDiffBody address="crw-resource://file/s1/a.ts" revision={0} />)
    expect(screen.getByText(/does not name a turn review/)).toBeTruthy()
  })
})