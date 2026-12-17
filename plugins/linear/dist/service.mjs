export function activate(ctx) {
  ctx.mcpServers.register({
    server: 'linear',
    transport: { type: 'http', url: 'https://mcp.linear.app/mcp' },
    oauth: { credentialKey: 'mcp-client/linear' },
    title: { en: 'Linear', zh: 'Linear' },
  })
}
