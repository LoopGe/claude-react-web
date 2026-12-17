export function activate(ctx) {
  ctx.mcpServers.register({
    server: 'tencent-docs',
    transport: { type: 'http', url: 'https://docs.qq.com/openapi/mcp' },
    oauth: { credentialKey: 'mcp-client/tencent-docs' },
    title: { en: 'Tencent Docs', zh: '腾讯文档' },
  })
}
