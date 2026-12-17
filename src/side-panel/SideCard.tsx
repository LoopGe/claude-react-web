import type { ReactNode } from 'react'

/** Side-panel card shell shared by the Overview and Team pages: a title row
 *  with an optional aside, or a count chip that replays its tick when the
 *  value changes (keyed by value so a changed count remounts). */
export function SideCard({
  title,
  aside,
  count,
  children,
}: {
  title: string
  aside?: string
  /** Render the aside as the same count chip the docked TaskList header uses. */
  count?: boolean
  children: ReactNode
}) {
  return (
    <section className="side-card">
      <header className="side-card-head">
        <h3>{title}</h3>
        {aside &&
          (count ? (
            <span key={aside} className="side-card-count">{aside}</span>
          ) : (
            <span className="side-card-aside">{aside}</span>
          ))}
      </header>
      <div className="side-card-body">{children}</div>
    </section>
  )
}