import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const name = process.argv[2]?.trim()
if (!name || !/^[a-z0-9][a-z0-9._-]*$/.test(name)) {
  console.error('usage: node packages/create-plugin/index.mjs <plugin-id>')
  process.exit(1)
}

const dir = process.cwd()
const files = {
  'crw-plugin.json': `${JSON.stringify({
    $schema: 'https://claude-react-web.dev/schemas/app-plugin-v2.json',
    manifestVersion: 2,
    id: name,
    name: name,
    description: 'A Claude React Web App Plugin.',
    version: '0.1.0',
    publisher: '',
    license: 'MIT',
    engines: { claudeReactWeb: '^0.8.0', pluginApi: '^2.0.0', node: '>=20' },
    runtime: { service: 'dist/service.mjs' },
    permissions: [],
    contributes: {
      toolServers: [
        { id: `${name.split('.')[0]}-tools`, title: 'Tools', defaultEnabled: true, requiresCwd: true },
      ],
    },
  }, null, 2)}\n`,
  'src/service.ts': `import { definePlugin, defineTool, defineToolServer, ok, z } from '@claude-react-web/plugin-api'

export default definePlugin({
  activate(ctx) {
    ctx.tools.register('${name.split('.')[0]}-tools', defineToolServer({
      tools: [
        defineTool({
          name: 'ping',
          description: 'Return the bound session id.',
          input: { message: z.string().optional() },
          annotations: { readOnlyHint: true },
          handler: async ({ message }, call) => ok({ sessionId: call.sessionId, message: message ?? 'ping' }),
        }),
      ],
    }))
  },
})
`,
  'build.mjs': `import { build } from 'esbuild'

await build({
  entryPoints: ['src/service.ts'],
  outfile: 'dist/service.mjs',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
})
`,
  'README.md': `# ${name}

Claude React Web App Plugin (manifest v2).

\`\`\`bash
npm install --save-dev esbuild typescript @types/node
npm run build
\`\`\`

Install from Plugin Center with **Add plugin** → local directory, then enable
the \`${name.split('.')[0]}-tools\` Tool Provider in the plugin's page.
`,
}

for (const [file, body] of Object.entries(files)) {
  const target = join(dir, file)
  try {
    writeFileSync(target, body, { flag: 'wx' })
    console.log(`created ${file}`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      console.error(`refusing to overwrite existing ${file}; no files were changed`)
      process.exit(1)
    }
    throw error
  }
}

// Sanity: the manifest must parse.
JSON.parse(readFileSync(join(dir, 'crw-plugin.json'), 'utf8'))
console.log(`\n✔ ${name} scaffolded in ${dir}`)
