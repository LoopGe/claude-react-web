// PluginSurfaceBoundary — per-plugin render error boundary.
//
// A client runtime's UI can throw during render; without a boundary React
// unmounts the whole tree. Wrapping every plugin surface with this component
// keeps the failure local: the rest of the app (and every other plugin) keeps
// working, and the user sees which plugin broke. It catches RENDER errors
// only — async deactivate()/command failures are surfaced by their own
// callers.

import { Component, type ErrorInfo, type ReactNode } from 'react'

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

export class PluginSurfaceBoundary extends Component<Props, State> {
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
          <span>Plugin “{this.props.pluginId}” UI crashed: {this.state.error.message}</span>
          <button className="btn" onClick={() => this.setState({ error: null })}>
            Retry
          </button>
        </div>
      )
    }
    return this.props.children
  }
}
