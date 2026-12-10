import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import type { PresentedFile } from '../../../shared/present'
import { fileResource } from '../../../shared/resource-address'
import { resolveAbsolutePath } from '../../utils/paths'
import { TurnDeliveriesCard } from './TurnDeliveriesCard'
import { TurnDeliveriesProvider } from './turn-deliveries-context'

const state = vi.hoisted(() => ({
  open: vi.fn(),
}))

vi.mock('../../resources/ResourceLinkContext', () => ({
  useResourceLinkContext: () => ({ sessionId: 's1', baseDir: '/repo', openResource: state.open }),
}))

function renderCard(files: readonly PresentedFile[]) {
  return render(
    <TurnDeliveriesProvider value={new Map([['r1', files]])}>
      <TurnDeliveriesCard resultUuid="r1" />
    </TurnDeliveriesProvider>,
  )
}

beforeEach(() => {
  state.open.mockClear()
})

describe('TurnDeliveriesCard', () => {
  it('renders a single delivery as one preview card', () => {
    const { container } = renderCard([
      { path: '/repo/report.pdf', description: 'M0 trace analysis' },
    ])
    expect(container.querySelector('.turn-deliveries-grid-single')).toBeTruthy()
    expect(container.querySelectorAll('.delivery-card')).toHaveLength(1)
    expect(screen.getByText('report.pdf')).toBeTruthy()
    expect(screen.getByText('M0 trace analysis')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Preview report.pdf' }))
    expect(state.open).toHaveBeenCalledWith(
      's1',
      fileResource('s1', resolveAbsolutePath('/repo', '/repo/report.pdf')),
    )
  })

  it('falls back to the file type when no description is supplied', () => {
    renderCard([{ path: '/repo/chart.png' }])
    expect(screen.getByText('chart.png')).toBeTruthy()
    expect(screen.getByText('PNG')).toBeTruthy()
  })

  it('folds deliveries after four cards', () => {
    const files: PresentedFile[] = Array.from({ length: 5 }, (_, index) => ({
      path: `/repo/file-${index + 1}.pdf`,
    }))
    const { container } = renderCard(files)
    expect(container.querySelectorAll('.delivery-card')).toHaveLength(4)
    fireEvent.click(screen.getByRole('button', { name: 'Show 1 more' }))
    expect(container.querySelectorAll('.delivery-card')).toHaveLength(5)
    expect(screen.getByText('file-5.pdf')).toBeTruthy()
  })

  it('renders nothing without deliveries for this result', () => {
    const { container } = renderCard([])
    expect(container.firstChild).toBeNull()
  })
})
