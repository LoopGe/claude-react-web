// Shared plugin artwork renderer for Plugin Center surfaces.
//
// Every plugin-surface icon (installed cards, detail headers, marketplace
// catalog rows, connectors, tool-server rows) goes through PluginAssetIcon so
// a missing or failed image falls back to the surface's generic glyph instead
// of a broken image. Asset paths are URL-encoded segment by segment; installed
// plugins read from `/api/app-plugins/:id/assets`, catalog entries from the
// marketplace catalog asset route.
import { useState, type ReactNode } from 'react'

export function PluginAssetIcon({ src, fallback }: { src?: string; fallback: ReactNode }) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  if (!src || failedSrc === src) return <>{fallback}</>
  return (
    <img
      className="app-plugins-card-icon-img"
      src={src}
      alt=""
      onError={() => setFailedSrc(src)}
    />
  )
}
