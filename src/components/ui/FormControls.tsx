// Low-level UI controls. Every form tag in the app composes one of these so
// its chrome (`.input` / `.textarea` / `.select`, checkbox/radio state,
// button variants, link ink) has a single owner instead of inheriting styles
// from whichever panel happens to contain it. Runtime measurements stay in
// `style`; layout glue uses the `u-*` primitives in primitives.css.

import type { ComponentProps, ReactNode } from 'react'
import { cx } from '../../utils/cx'

export function Input({ className, ...rest }: ComponentProps<'input'>) {
  return <input className={cx('input', className)} {...rest} />
}

export function Textarea({ className, ...rest }: ComponentProps<'textarea'>) {
  return <textarea className={cx('textarea', className)} {...rest} />
}

export function Select({ className, ...rest }: ComponentProps<'select'>) {
  return <select className={cx('select', className)} {...rest} />
}

export function Checkbox({ className, ...rest }: Omit<ComponentProps<'input'>, 'type'>) {
  return <input type="checkbox" className={className} {...rest} />
}

export function Radio({ className, ...rest }: Omit<ComponentProps<'input'>, 'type'>) {
  return <input type="radio" className={className} {...rest} />
}

/** Native file picker. Usually hidden behind the caller's label/button. */
export function FileInput({ className, ...rest }: Omit<ComponentProps<'input'>, 'type'>) {
  return <input type="file" className={className} {...rest} />
}

/** Native colour picker laid transparently over the caller's swatch. */
export function ColorInput({ className, ...rest }: Omit<ComponentProps<'input'>, 'type'>) {
  return <input type="color" className={cx('ui-color-input', className)} {...rest} />
}

export type ButtonVariant = 'default' | 'primary' | 'danger' | 'danger-solid' | 'icon' | 'plain'

const BUTTON_VARIANT_CLASS: Record<ButtonVariant, string> = {
  default: 'btn',
  primary: 'btn btn-primary',
  danger: 'btn btn-danger',
  'danger-solid': 'btn btn-danger-solid',
  icon: 'btn-icon',
  plain: '',
}

export function Button({
  variant = 'default',
  type = 'button',
  className,
  ...rest
}: ComponentProps<'button'> & { variant?: ButtonVariant }) {
  return <button type={type} className={cx(BUTTON_VARIANT_CLASS[variant], className)} {...rest} />
}

export function Link({ className, ...rest }: ComponentProps<'a'>) {
  return <a className={cx('ui-link', className)} {...rest} />
}

export function Disclosure({
  summary,
  children,
  ...rest
}: Omit<ComponentProps<'details'>, 'children'> & { summary: ReactNode; children: ReactNode }) {
  return (
    <details {...rest}>
      <summary>{summary}</summary>
      {children}
    </details>
  )
}
