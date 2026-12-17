export function activate(ctx) {
  ctx.mcpServers.register({
    server: 'notion',
    transport: { type: 'http', url: 'https://mcp.notion.com/mcp' },
    oauth: { credentialKey: 'mcp-client/notion' },
    title: { en: 'Notion', zh: 'Notion' },
  })
}
