import type { ReactNode } from 'react'

/** Side-panel card shell shared by the Overview and Team pages: a title row
 *  with an optional aside, a count chip that replays its tick when the value
 *  changes (keyed by value so a changed count remounts), and an optional
 *  header action (e.g. the Team task board's New task button). */
export function SideCard({
  title,
  aside,
  count,
  action,
  children,
}: {
  title: string
  aside?: string
  /** Render the aside as the same count chip the docked TaskList header uses. */
  count?: boolean
  /** Optional trailing header control (rendered after the aside). */
  action?: ReactNode
  children: ReactNode
}) {
  const hasMeta = Boolean(aside || action)
  return (
    <section className="side-card">
      <header className="side-card-head">
        <h3>{title}</h3>
        {hasMeta && (
          <div className="side-card-head-actions">
            {aside &&
              (count ? (
                <span key={aside} className="side-card-count">{aside}</span>
              ) : (
                <span className="side-card-aside">{aside}</span>
              ))}
            {action}
          </div>
        )}
      </header>
      <div className="side-card-body">{children}</div>
    </section>
  )
}
