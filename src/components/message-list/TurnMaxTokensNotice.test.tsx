import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { TurnMaxTokensNotice } from './TurnMaxTokensNotice'

describe('TurnMaxTokensNotice', () => {
  it('renders the truncation title and the continuation hint as a status row', () => {
    render(<TurnMaxTokensNotice />)
    expect(screen.getByRole('status')).toBeTruthy()
    expect(screen.getByText('Output token limit reached')).toBeTruthy()
    expect(screen.getByText(/earlier output is preserved/)).toBeTruthy()
  })
})