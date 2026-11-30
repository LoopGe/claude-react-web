/// <reference lib="dom" />
/// <reference types="vite/client" />

// Real-browser fixture for the compact file card's type glyph: common
// formats render the drawn document silhouette (family-tinted), unknown
// extensions keep the letter tile. Renders the REAL WriteToolView cards
// under the app stylesheet in both themes.

import { createRoot } from 'react-dom/client'
import { WriteToolView } from '../../../src/components/tool-views/EditWriteViews'
import { SessionCwdProvider } from '../../../src/hooks/useSessionCwd'
import '../../../src/styles/index.css'

const paths = [
  'README.md', 'notes.txt', 'app.tsx', 'cli.py', 'chat.css', 'deploy.sh',
  'tsconfig.json', 'config.yml', 'data.csv', '.gitignore', 'package-lock.json', '.env.local',
  'spec.pdf', 'report.docx', 'sheet.xlsx', 'deck.pptx', 'page.html',
  'shot.png', 'clip.mp4', 'song.mp3', 'bundle.zip',
  'font.woff2', 'Makefile',
]

function Gallery() {
  return (
    <div className="chat" style={{ width: 560, margin: '16px auto', display: 'flex', flexDirection: 'column', gap: 8 }}>
      {paths.map((p) => (
        <WriteToolView key={p} input={{ file_path: p, content: 'x\ny' }} />
      ))}
    </div>
  )
}

createRoot(document.getElementById('root')!).render(
  <SessionCwdProvider value="/repo">
    <Gallery />
  </SessionCwdProvider>,
)
