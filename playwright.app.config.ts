import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './tests/browser',
  // These specs drive the real App against the same fixture server (real Hono
  // REST/WS + SessionManager; only the provider process boundary is faked).
  // The terminal spec's PTY, the file-reference spec's search/preview, the
  // preview-polish spec's file-viewer rendering, the pdf-preview spec's
  // viewer, and the select-to-quote spec's selection/composer are
  // provider-independent, so they share the harness.
  testMatch: [
    'app-panel-reshow.spec.ts',
    'terminal.spec.ts',
    'file-reference.spec.ts',
    'preview-polish.spec.ts',
    'html-preview.spec.ts',
    'pdf-preview.spec.ts',
    'select-to-quote.spec.ts',
  ],
  timeout: 90_000,
  workers: 1,
  use: {
    baseURL: 'http://127.0.0.1:5186',
    headless: true,
    viewport: { width: 1440, height: 900 },
    trace: 'retain-on-failure',
  },
  webServer: [
    {
      command: 'npx tsx tests/browser/fixtures/app-panel-state-server.mjs',
      url: 'http://127.0.0.1:3467/api/sessions',
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command: 'npm run dev:client -- --host 127.0.0.1 --port 5186 --strictPort',
      url: 'http://127.0.0.1:5186',
      reuseExistingServer: false,
      timeout: 120_000,
      env: { CRW_PORT: '3467' },
    },
  ],
})
