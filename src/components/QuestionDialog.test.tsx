// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render } from '@testing-library/react'
import { QuestionDialog } from './QuestionDialog'
import { APPROVAL_ANSWER } from '../../shared/permission-request'
import type { PermissionRequest } from '../types'

function request(): Extract<PermissionRequest, { kind: 'question' }> {
  return {
    kind: 'question',
    id: 'q1',
    toolName: 'AskUserQuestion',
    questions: [{ question: 'Pick one', options: [{ label: 'A' }, { label: 'B' }] }],
    toolUseID: 'tu-q1',
    createdAt: 0,
  }
}

function renderDialog() {
  return render(
    <QuestionDialog
      request={request()}
      onSubmit={vi.fn()}
      onClarify={vi.fn()}
      onSkipAll={vi.fn()}
      onMinimize={vi.fn()}
    />,
  )
}

describe('QuestionDialog Plan-style presentation', () => {
  it('uses an action-oriented dialog title', () => {
    const { getByRole } = renderDialog()
    expect(getByRole('dialog', { name: 'Answer questions' })).toBeTruthy()
  })

  it('puts the primary answer action first in the shared action row', () => {
    const { container } = renderDialog()
    const actions = container.querySelector('.question-actions')!
    expect(actions.classList).toContain('decision-actions')
    expect(actions.querySelector('button')?.textContent).toBe('Send answers')
  })

  it('uses the same icon-button treatment as the plan dialog for Minimize', () => {
    const { getByRole } = renderDialog()
    expect(getByRole('button', { name: 'Minimize' }).classList).toContain('btn-icon')
  })
})

function approvalRequest(
  overrides: Partial<Extract<PermissionRequest, { kind: 'question' }>> = {},
): Extract<PermissionRequest, { kind: 'question' }> {
  return {
    kind: 'question',
    id: 'a1',
    toolName: 'plugin:dev.example.computer-use',
    questions: [],
    approval: {
      title: { en: 'Allow computer use to control Notepad?', zh: '允许电脑操作控制记事本吗？' },
      detail: 'Read, capture, and control this application.',
      warning: 'The assistant can operate this app in the background.',
      subject: { name: 'Notepad', detail: 'C:\\Windows\\notepad.exe' },
      remember: true,
    },
    origin: 'plugin',
    toolUseID: 'call-1',
    createdAt: 0,
    ...overrides,
  }
}

function renderApproval(request = approvalRequest()) {
  const onSubmit = vi.fn()
  const view = render(
    <QuestionDialog
      request={request}
      onSubmit={onSubmit}
      onClarify={vi.fn()}
      onSkipAll={vi.fn()}
      onMinimize={vi.fn()}
    />,
  )
  return { ...view, onSubmit }
}

describe('QuestionDialog approval presentation', () => {
  it('shows the plugin-supplied copy, subject and warning', () => {
    const { getByRole, getByText } = renderApproval()
    expect(getByRole('dialog', { name: 'Approve request' })).toBeTruthy()
    expect(getByText('Allow access')).toBeTruthy()
    expect(getByText('Allow computer use to control Notepad?')).toBeTruthy()
    expect(getByText('Notepad')).toBeTruthy()
    expect(getByText('C:\\Windows\\notepad.exe')).toBeTruthy()
    expect(getByText('Read, capture, and control this application.')).toBeTruthy()
    expect(getByText('The assistant can operate this app in the background.')).toBeTruthy()
  })

  it.each([
    ['Allow for this session', APPROVAL_ANSWER.allowSession],
    ['Deny', APPROVAL_ANSWER.deny],
    ['Always allow', APPROVAL_ANSWER.allowAlways],
    ['Always deny', APPROVAL_ANSWER.denyAlways],
  ])('submits the %s decision token', (label, token) => {
    const { getByRole, onSubmit } = renderApproval()
    fireEvent.click(getByRole('button', { name: label }))
    expect(onSubmit).toHaveBeenCalledWith([token])
  })

  it('omits the always choices and the persistent hint when remember is off', () => {
    const request = approvalRequest({
      approval: { ...approvalRequest().approval!, remember: false },
    })
    const { queryByRole, getByText } = renderApproval(request)
    expect(queryByRole('button', { name: 'Always allow' })).toBeNull()
    expect(queryByRole('button', { name: 'Always deny' })).toBeNull()
    expect(getByText('Applies only to this conversation.')).toBeTruthy()
  })

  it('does not offer minimize, free text, clarification or skip-all', () => {
    const { queryByRole, queryByPlaceholderText } = renderApproval()
    expect(queryByRole('button', { name: 'Minimize' })).toBeNull()
    expect(queryByRole('button', { name: 'Chat about this' })).toBeNull()
    expect(queryByRole('button', { name: 'Skip all' })).toBeNull()
    expect(queryByRole('button', { name: 'Send answers' })).toBeNull()
    expect(queryByPlaceholderText('Type your answer...')).toBeNull()
  })

  it('keeps the minimize control for regular tool questions', () => {
    const { getByRole } = renderDialog()
    expect(getByRole('button', { name: 'Minimize' })).toBeTruthy()
  })

  it('renders the subject icon when provided and a fallback glyph otherwise', () => {
    const withIcon = approvalRequest({
      approval: {
        ...approvalRequest().approval!,
        subject: {
          name: 'Notepad',
          detail: 'C:\\Windows\\notepad.exe',
          icon: 'data:image/png;base64,iVBORw0KGgo=',
        },
      },
    })
    const first = render(
      <QuestionDialog
        request={withIcon}
        onSubmit={vi.fn()}
        onClarify={vi.fn()}
        onSkipAll={vi.fn()}
        onMinimize={vi.fn()}
      />,
    )
    const img = first.container.querySelector<HTMLImageElement>('.approval-subject-icon')
    expect(img?.getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo=')
    expect(first.container.querySelector('.approval-subject-fallback')).toBeNull()
    first.unmount()

    const withoutIcon = approvalRequest({
      approval: {
        ...approvalRequest().approval!,
        subject: { name: 'Notepad', detail: 'C:\\Windows\\notepad.exe' },
      },
    })
    const second = render(
      <QuestionDialog
        request={withoutIcon}
        onSubmit={vi.fn()}
        onClarify={vi.fn()}
        onSkipAll={vi.fn()}
        onMinimize={vi.fn()}
      />,
    )
    expect(second.container.querySelector('.approval-subject-icon')).toBeNull()
    expect(second.container.querySelector('.approval-subject-fallback')).toBeTruthy()
  })

  it('falls back to the generic glyph when the subject icon fails to decode', () => {
    const withIcon = approvalRequest({
      approval: {
        ...approvalRequest().approval!,
        subject: {
          name: 'Notepad',
          detail: 'C:\\Windows\\notepad.exe',
          icon: 'data:image/png;base64,AAAA',
        },
      },
    })
    const { container } = render(
      <QuestionDialog
        request={withIcon}
        onSubmit={vi.fn()}
        onClarify={vi.fn()}
        onSkipAll={vi.fn()}
        onMinimize={vi.fn()}
      />,
    )
    const img = container.querySelector<HTMLImageElement>('.approval-subject-icon')!
    fireEvent.error(img)
    expect(container.querySelector('.approval-subject-icon')).toBeNull()
    expect(container.querySelector('.approval-subject-fallback')).toBeTruthy()
  })
})
