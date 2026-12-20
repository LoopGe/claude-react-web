import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { Button, Checkbox, ColorInput, Disclosure, FileInput, Input, Link, Radio, Select, Textarea } from './FormControls'

describe('FormControls', () => {
  it('Input, Textarea and Select always carry their shared class and keep caller classes', () => {
    render(
      <>
        <Input aria-label="name" className="extra" />
        <Textarea aria-label="notes" />
        <Select aria-label="mode" className="wide" />
      </>,
    )
    expect(screen.getByLabelText('name').className).toBe('input extra')
    expect(screen.getByLabelText('notes').className).toBe('textarea')
    expect(screen.getByLabelText('mode').className).toBe('select wide')
  })

  it('Checkbox and Radio fix their native type', () => {
    render(
      <>
        <Checkbox aria-label="agree" />
        <Radio aria-label="pick" />
      </>,
    )
    expect((screen.getByLabelText('agree') as HTMLInputElement).type).toBe('checkbox')
    expect((screen.getByLabelText('pick') as HTMLInputElement).type).toBe('radio')
  })

  it('FileInput and ColorInput own the hidden native picker types', () => {
    render(
      <>
        <FileInput aria-label="upload" className="u-hidden" />
        <ColorInput aria-label="colour" className="extra" />
      </>,
    )
    const file = screen.getByLabelText('upload') as HTMLInputElement
    expect(file.type).toBe('file')
    expect(file.className).toBe('u-hidden')
    const color = screen.getByLabelText('colour') as HTMLInputElement
    expect(color.type).toBe('color')
    expect(color.className).toBe('ui-color-input extra')
  })

  it('Button defaults to type=button and maps variants onto the shared button classes', () => {
    render(
      <>
        <Button>plain</Button>
        <Button variant="primary">save</Button>
        <Button variant="danger" className="extra">remove</Button>
        <Button variant="icon">icon</Button>
      </>,
    )
    expect(screen.getByRole('button', { name: 'plain' }).getAttribute('type')).toBe('button')
    expect(screen.getByRole('button', { name: 'plain' }).className).toBe('btn')
    expect(screen.getByRole('button', { name: 'save' }).className).toBe('btn btn-primary')
    expect(screen.getByRole('button', { name: 'remove' }).className).toBe('btn btn-danger extra')
    expect(screen.getByRole('button', { name: 'icon' }).className).toBe('btn-icon')
    expect(screen.getByRole('button', { name: 'icon' }).getAttribute('type')).toBe('button')
  })

  it('Link renders accent-styled anchors', () => {
    render(<Link href="https://example.com">docs</Link>)
    expect(screen.getByRole('link', { name: 'docs' }).className).toBe('ui-link')
  })

  it('Disclosure renders details with its summary and children', () => {
    render(
      <Disclosure className="fold" summary="more">
        <span>body</span>
      </Disclosure>,
    )
    const details = document.querySelector('details.fold') as HTMLDetailsElement
    expect(details).toBeTruthy()
    expect(details.querySelector('summary')?.textContent).toBe('more')
    expect(details.textContent).toContain('body')
  })
})
