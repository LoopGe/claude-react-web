#!/usr/bin/env node
// Scaffold a dependency-free Claude React Web App Plugin (manifest v2).
//
// The generated plugin needs no npm install or build: the host runtime accepts
// a plain ESM service module exporting activate(ctx), and supplies ctx.tools.z
// / ctx.tools.defineTool. Keep the engine ranges below in sync with the host
// (server/create-plugin-scaffold.test.ts pins them against the host package
// version and HOST_PLUGIN_API_VERSION).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const HOST_VERSION = '0.8.0'
const PLUGIN_API_VERSION = '2.13.0'

const rawName = process.argv[2]?.trim()
if (!rawName || !/^[a-z0-9][a-z0-9._-]*$/.test(rawName)) {
  console.error('usage: node packages/create-plugin/index.mjs <plugin-id-or-name>')
  process.exit(1)
}

const id = rawName.includes('.') ? rawName : `com.example.${rawName}`
const serverId = id.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')

const dir = process.cwd()
const files = {
  'crw-plugin.json': `${JSON.stringify(
    {
      $schema: 'https://claude-react-web.dev/schemas/app-plugin-v2.json',
      manifestVersion: 2,
      id,
      name: rawName,
      description: 'A dependency-free Claude React Web App Plugin.',
      version: '0.1.0',
      license: 'MIT',
      engines: {
        claudeReactWeb: `^${HOST_VERSION}`,
        pluginApi: `^${PLUGIN_API_VERSION}`,
        node: '>=20',
      },
      runtime: { service: 'dist/service.mjs' },
      permissions: [],
      contributes: {
        toolServers: [
          { id: serverId, title: `${rawName} tools`, defaultEnabled: true, requiresCwd: true },
        ],
      },
    },
    null,
    2,
  )}\n`,
  'dist/service.mjs': `// Dependency-free Claude React Web App Plugin service module.
//
// The host supplies ctx.tools.z (zod) and ctx.tools.defineTool at runtime, so
// this plugin needs no npm install and no build step. Edit this file directly.

export default {
  activate(ctx) {
    ctx.tools.register('${serverId}', {
      tools: [
        {
          name: 'ping',
          description: 'Return the bound session id.',
          input: { message: ctx.tools.z.string().optional() },
          annotations: { readOnlyHint: true },
          handler: async (args, call) => ({
            content: [
              {
                type: 'text',
                text: JSON.stringify({ sessionId: call.sessionId, message: args.message ?? 'ping' }, null, 2),
              },
            ],
          }),
        },
      ],
    })
  },
}
`,
  'README.md': `# ${rawName}

Claude React Web App Plugin (manifest v2), dependency-free ESM service module.

- \`crw-plugin.json\` — manifest
- \`dist/service.mjs\` — plain ESM service module loaded by the host

No \`npm install\` or build step is required: edit \`dist/service.mjs\` directly.

Install from Extensions → **Add plugin** → **Local directory** and pick this
folder, then enable the \`${serverId}\` tool server in the plugin page.
`,
}

// Refuse before writing anything, so a refusal really leaves the directory
// untouched (the old write-as-you-go loop could half-create a plugin).
for (const file of Object.keys(files)) {
  if (existsSync(join(dir, file))) {
    console.error(`refusing to overwrite existing ${file}; no files were changed`)
    process.exit(1)
  }
}

for (const [file, body] of Object.entries(files)) {
  const target = join(dir, file)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, body)
  console.log(`created ${file}`)
}

// Sanity: the manifest must parse.
JSON.parse(readFileSync(join(dir, 'crw-plugin.json'), 'utf8'))
console.log(`\n✔ ${id} scaffolded in ${dir}`)
