// PluginSurfaceBoundary — per-plugin render error boundary.
//
// A client runtime's UI can throw during render; without a boundary React
// unmounts the whole tree. Wrapping every plugin surface with this component
// keeps the failure local: the rest of the app (and every other plugin) keeps
// working, and the user sees which plugin broke. It catches RENDER errors
// only — async deactivate()/command failures are surfaced by their own
// callers.

import { Component, type ErrorInfo, type ReactNode } from 'react'
import { useT, type TFunction } from '../i18n/useT'

interface Props {
  pluginId: string
  /** Optional hook for the settings page to mark this plugin's surface as
   *  crashed for the session. */
  onCrash?: (pluginId: string, error: Error) => void
  children: ReactNode
}

interface State {
  error: Error | null
}

interface BoundaryProps extends Props {
  t: TFunction<'pluginCenter'>
}

class PluginSurfaceBoundaryImpl extends Component<BoundaryProps, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[plugin:${this.props.pluginId}] UI crashed`, error, info.componentStack)
    this.props.onCrash?.(this.props.pluginId, error)
  }

  render(): ReactNode {
    if (this.state.error) {
      return (
        <div className="plugin-surface-error" role="alert" data-plugin-id={this.props.pluginId}>
          <span>
            {this.props.t('runtime.crashed', {
              pluginId: this.props.pluginId,
              message: this.state.error.message,
            })}
          </span>
          <button className="btn" onClick={() => this.setState({ error: null })}>
            {this.props.t('action.retry')}
          </button>
        </div>
      )
    }
    return this.props.children
  }
}

/** Class boundaries cannot call hooks; the functional shell binds the locale
 *  and forwards it to the implementation. */
export function PluginSurfaceBoundary(props: Props) {
  const t = useT('pluginCenter')
  return <PluginSurfaceBoundaryImpl {...props} t={t} />
}
