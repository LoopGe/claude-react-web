// Locale-correct number / date / relative-time formatting.
//
// Why a module instead of `Intl.*` at the call site: every `toLocaleString()` /
// `Intl.DateTimeFormat` instantiation in the app currently hardcodes the
// browser's own locale, so a UI set to 中文 on an English-OS machine still
// renders `Apr 3, 2026`. Routing through here means the locale the user picked
// controls the numbers too.
//
// Nothing here is migrated to in P0 — the call sites still use their own
// formatting. These functions exist so the migration has one destination and a
// tested contract, and so new code has no reason to introduce another
// `toLocaleString`.

import { activeLocaleId } from './runtime'

/** `1 234,5` in a locale that uses a space group separator and a comma as the
 *  decimal mark; `1,234.5` in English. */
export function formatNumber(value: number, options?: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(activeLocaleId(), options).format(value)
}

/** A compact count for badges and headers ("1.2万" / "12K"). */
export function formatCompactNumber(value: number, options?: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(activeLocaleId(), {
    notation: 'compact',
    maximumFractionDigits: 1,
    ...options,
  }).format(value)
}

/** A point in time, formatted for the active locale. Pass `value` as a `Date`
 *  or an epoch-milliseconds number. */
export function formatDate(value: Date | number, options?: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat(activeLocaleId(), options).format(value)
}

/** "3 minutes ago" in the active locale. `value` is the signed offset in
 *  `unit`s, matching `Intl.RelativeTimeFormat`'s own convention: -3 with
 *  unit 'minute' renders as a past time. */
export function formatRelativeTime(
  value: number,
  unit: Intl.RelativeTimeFormatUnit,
  options?: Intl.RelativeTimeFormatOptions,
): string {
  return new Intl.RelativeTimeFormat(activeLocaleId(), { numeric: 'auto', ...options }).format(value, unit)
}

/** The CLDR plural category for a count. The dictionary text is then selected
 *  by key suffix (`item.one` / `item.other`) rather than by ICU syntax, which
 *  keeps the no-third-party-router constraint intact. */
export function pluralCategory(value: number, options?: Intl.PluralRulesOptions): Intl.LDMLPluralRule {
  return new Intl.PluralRules(activeLocaleId(), options).select(value)
}
