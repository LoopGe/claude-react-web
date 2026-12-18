// Session badge state shared by the host registry, the WS frames and the
// browser store: one (plugin, declared badge, session) triple. The badge's
// presentation (title/icon/order) travels in the owning plugin's resolved
// `contributions.sessionBadges`; this is only the runtime state.

export interface SessionBadgeRef {
  pluginId: string
  /** Qualified badge id `<pluginId>.<local>`. */
  badgeId: string
  sessionId: string
}
