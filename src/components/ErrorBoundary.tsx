// React error boundary — catches render-time exceptions in the subtree
// and shows a recoverable "something went wrong" screen instead of
// blanking the entire app. Resets automatically when `children` identity
// changes (e.g. session switch).

import { Component, type ErrorInfo, type ReactNode } from 'react'
import { useT } from '../i18n/useT'

interface Props {
  children: ReactNode
  /** Optional fallback rendered on error. When omitted, a default
   *  "Something went wrong" screen is shown. */
  fallback?: ReactNode
  /** Called after a render error is caught — useful for logging. */
  onError?: (error: Error, info: ErrorInfo) => void
  /** Explicit reset signal: when provided, error state clears only when
   *  this value changes (e.g. session id, active tab). Use it at mount
   *  points whose parent re-renders frequently — without it, this
   *  component falls back to the legacy "children identity changed"
   *  heuristic, which would retry a crashed subtree on EVERY parent
   *  render (a 12.5 Hz chat panel would crash-loop instead of showing
   *  the recoverable screen). */
  resetKey?: unknown
}

interface State {
  error: Error | null
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    this.props.onError?.(error, info)
  }

  componentDidUpdate(prevProps: Props) {
    // resetKey mode: deterministic reset (session switch, tab switch).
    if (this.props.resetKey !== undefined) {
      if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
        this.setState({ error: null })
      }
      return
    }
    // Legacy reset on children identity change — same key-change-on-error
    // heuristic React uses for <Suspense>.
    if (prevProps.children !== this.props.children && this.state.error) {
      this.setState({ error: null })
    }
  }

  render() {
    if (this.state.error) {
      if (this.props.fallback) return this.props.fallback
      return (
        <DefaultErrorFallback
          error={this.state.error}
          onRetry={() => this.setState({ error: null })}
        />
      )
    }
    return this.props.children
  }
}

/** Class components cannot call hooks; this child is always rendered inside
 *  LocaleProvider (App's subtree), so the fallback follows a live switch. */
function DefaultErrorFallback({ error, onRetry }: { error: Error; onRetry: () => void }) {
  const t = useT('common')
  return (
    <div className="error-fallback">
      <h2 className="u-m-0">{t('crash.title')}</h2>
      <p className="error-fallback-body">
        {t('errorBoundary.body')}
      </p>
      <pre className="error-fallback-message os-hidden">
        {error.message}
      </pre>
      <button
        className="btn btn-primary"
        onClick={onRetry}
      >
        {t('errorBoundary.retry')}
      </button>
    </div>
  )
}
