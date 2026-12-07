// Ambient translation for React surfaces that render ABOVE LocaleProvider.
//
// The root crash boundary is deliberately above every provider, so it cannot
// call `useT` — the context it would read is the default English. LocaleProvider
// keeps the shared runtime's ambient locale in sync for exactly this kind of
// consumer; components import `tt` here instead of reaching into the shared
// runtime. Everything inside the tree uses `useT`.
//
// `verify-i18n-copy` allowlists this import for `error-capture-boundary.tsx`
// only, so the seam cannot quietly become a way around the locale context.

export { tt } from '../../shared/i18n/runtime'