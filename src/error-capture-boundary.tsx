/**
 * Root error boundary — converts a render crash (the white-screen mechanism)
 * into a visible, copyable diagnostic card and records the component stack
 * that names the culprit. Kept separate from error-capture.ts so this file
 * exports only the component (react-refresh/only-export-components).
 */

import { Component, useState, type ErrorInfo, type ReactNode } from 'react'
import { tt } from './i18n/ambient'
import { writeClipboard } from './hooks/useCopy'
import { crashFrom, recordCrash, type CrashRecord } from './error-capture'

/** Global the crash card tells users to inspect; a code identifier, not copy. */
const LAST_ERROR_GLOBAL = 'window.__crwLastError'

interface RootErrorBoundaryProps {
  children: ReactNode
}

interface RootErrorBoundaryState {
  crash: CrashRecord | null
}

export class RootErrorBoundary extends Component<RootErrorBoundaryProps, RootErrorBoundaryState> {
  state: RootErrorBoundaryState = { crash: null }

  static getDerivedStateFromError(error: unknown): RootErrorBoundaryState {
    return { crash: crashFrom('render', error) }
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    // componentDidCatch commits after the fallback renders; fold in the
    // component stack (which component's render threw) and record once here.
    const crash: CrashRecord = {
      ...(this.state.crash ?? crashFrom('render', error)),
      componentStack: info.componentStack ?? undefined,
    }
    this.setState({ crash })
    recordCrash(crash)
  }

  render(): ReactNode {
    if (this.state.crash) {
      return <CrashScreen crash={this.state.crash} onReload={() => location.reload()} />
    }
    return this.props.children
  }
}

// ── Fallback UI ─────────────────────────────────────────────────────

function CrashScreen({ crash, onReload }: { crash: CrashRecord; onReload: () => void }) {
  // The clipboard layer's plain function, not its hook: this screen is the
  // last thing that renders when the app is already broken, so it stays free of
  // context subscriptions and timers. It also needs no toast host — there is
  // none above ToastProvider, which RootErrorBoundary deliberately sits outside.
  // For the same reason the copy comes from the ambient `tt()`: this boundary
  // sits ABOVE LocaleProvider, so there is no locale context to read.
  const [copyState, setCopyState] = useState<'idle' | 'done' | 'failed'>('idle')
  const copyReport = async () => {
    // Serialise the fields the card renders, plus whatever the thrown value
    // contributes. Not `JSON.stringify(crash)` outright: a render crash
    // routinely throws something non-serialisable (a cyclic DOM node, a React
    // element), which would throw and leave nothing — or, with an error-safe
    // fallback, just "[object Object]". `crash.error` is folded in on its own
    // so a cyclic one degrades to a placeholder instead of taking the whole
    // report down with it; an ApiError's own `status`/`code` survive this way.
    const report: Record<string, unknown> = {
      kind: crash.kind,
      at: crash.at,
      message: crash.message,
      componentStack: crash.componentStack,
      stack: crash.stack,
    }
    try {
      // Round-trips through JSON to strip anything unserialisable in place.
      report.error = JSON.parse(JSON.stringify(crash.error))
    } catch {
      report.error = String(crash.error)
    }
    // Report the outcome on the button itself: with no toast host above this
    // screen, a refused write is otherwise indistinguishable from a successful
    // one, and the user pastes stale clipboard content into their bug report
    // believing it holds the crash dump.
    setCopyState((await writeClipboard(JSON.stringify(report, null, 2))) ? 'done' : 'failed')
  }
  return (
    <div className="crash-screen">
      <div className="crash-card">
        <div className="crash-head">
          <span className="crash-icon" aria-hidden>
            ⚠
          </span>
          <h2 className="crash-title">
            {tt('common', 'crash.title')}
          </h2>
        </div>
        <p className="crash-detail">
          {tt('common', 'crash.detailPrefix')}{' '}
          <code className="u-mono u-fs-xs">{LAST_ERROR_GLOBAL}</code>
          {tt('common', 'crash.detailSuffix')}
        </p>
        <pre className="crash-log">
          {crash.message}
          {crash.componentStack ? `\n\n${tt('common', 'crash.componentStack')}\n${crash.componentStack}` : ''}
          {crash.stack ? `\n\n${tt('common', 'crash.stack')}\n${crash.stack}` : ''}
        </pre>
        <div className="crash-actions">
          <button type="button" className="btn" onClick={onReload}>
            {tt('common', 'crash.reload')}
          </button>
          <button type="button" className="btn" onClick={copyReport}>
            {tt(
              'common',
              copyState === 'done' ? 'crash.copied' : copyState === 'failed' ? 'crash.copyFailed' : 'crash.copyError',
            )}
          </button>
        </div>
      </div>
    </div>
  )
}
