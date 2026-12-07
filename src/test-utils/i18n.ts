// English-bound translators for pure-helper tests. The app default locale is
// already 'en'; these pin the binding explicitly so a helper that now takes a
// `t` keeps the same English assertions without mounting a provider.

import { bindT, bindTPlural } from '../../shared/i18n/runtime'
import type { TFunction } from '../i18n/useT'

export const statusT = Object.assign(bindT('en', 'status'), {
  plural: bindTPlural('en', 'status'),
}) as TFunction<'status'>

export const runtimeT = Object.assign(bindT('en', 'runtime'), {
  plural: bindTPlural('en', 'runtime'),
}) as TFunction<'runtime'>

export const commonT = Object.assign(bindT('en', 'common'), {
  plural: bindTPlural('en', 'common'),
}) as TFunction<'common'>

export const settingsT = Object.assign(bindT('en', 'settings'), {
  plural: bindTPlural('en', 'settings'),
}) as TFunction<'settings'>

export const navT = Object.assign(bindT('en', 'nav'), {
  plural: bindTPlural('en', 'nav'),
}) as TFunction<'nav'>
