// Behavior pin for the first-party in-process MCP server builder — the local
// replacement for the SDK's createSdkMcpServer/tool pair (native-only plan
// Phase 1). The contract both providers consume: a `{ type: 'sdk', name,
// instance }` config whose instance is a real McpServer speaking standard MCP
// (the claude SDK calls instance.connect(transport); native's connection
// manager does the same). These tests drive the instance through a REAL MCP
// client over InMemoryTransport — no SDK anywhere in the path.

import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createInProcessMcpServer, tool } from './inprocess-server.js'
import { ok } from './call-result.js'

async function connect(config: ReturnType<typeof createInProcessMcpServer>): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await config.instance.connect(serverTransport)
  const client = new Client({ name: 'test-client', version: '1.0.0' })
  await client.connect(clientTransport)
  return client
}

describe('tool()', () => {
  it('builds a definition carrying name, description, schema, handler and annotations', async () => {
    const handler = vi.fn(async () => ok('done'))
    const schema = { paths: z.array(z.string()) }
    const def = tool('t', 'a tool', schema, handler, { annotations: { readOnlyHint: true } })
    expect(def.name).toBe('t')
    expect(def.description).toBe('a tool')
    expect(def.inputSchema).toBe(schema)
    expect(def.handler).toBe(handler)
    expect(def.annotations).toEqual({ readOnlyHint: true })
  })
})

describe('createInProcessMcpServer()', () => {
  it('returns the sdk-discriminated config both providers consume', () => {
    const config = createInProcessMcpServer({ name: 'srv', tools: [] })
    expect(config.type).toBe('sdk')
    expect(config.name).toBe('srv')
    expect(config.instance).toBeDefined()
  })

  it('lists tools with description, annotations and a JSON input schema over real MCP', async () => {
    const config = createInProcessMcpServer({
      name: 'srv',
      tools: [
        tool('echo', 'Echo a tag', { tag: z.string() }, async (a) => ok(a.tag), {
          annotations: { readOnlyHint: true },
        }),
      ],
    })
    const client = await connect(config)
    const { tools } = await client.listTools()
    expect(tools).toHaveLength(1)
    expect(tools[0].name).toBe('echo')
    expect(tools[0].description).toBe('Echo a tag')
    expect(tools[0].annotations?.readOnlyHint).toBe(true)
    expect(tools[0].inputSchema).toMatchObject({
      type: 'object',
      properties: { tag: { type: 'string' } },
    })
    await client.close()
  })

  it('parses arguments through the zod schema — defaults apply before the handler runs', async () => {
    const handler = vi.fn(async (a: { limit: number }) => ok(String(a.limit)))
    const config = createInProcessMcpServer({
      name: 'srv',
      tools: [tool('paged', 'Paged', { limit: z.number().int().default(20) }, handler)],
    })
    const client = await connect(config)
    const omitted = await client.callTool({ name: 'paged', arguments: {} })
    expect(omitted.content).toEqual([{ type: 'text', text: '20' }])
    const explicit = await client.callTool({ name: 'paged', arguments: { limit: 5 } })
    expect(explicit.content).toEqual([{ type: 'text', text: '5' }])
    expect(handler).toHaveBeenCalledTimes(2)
    await client.close()
  })

  it('rejects invalid arguments as an isError result without invoking the handler', async () => {
    const handler = vi.fn(async () => ok('never'))
    const config = createInProcessMcpServer({
      name: 'srv',
      tools: [tool('strict', 'Strict', { n: z.number() }, handler)],
    })
    const client = await connect(config)
    const result = await client.callTool({ name: 'strict', arguments: { n: 'not-a-number' } })
    expect(result.isError).toBe(true)
    expect(handler).not.toHaveBeenCalled()
    await client.close()
  })

  it('propagates a duplicate tool name as a loud build failure', () => {
    expect(() => createInProcessMcpServer({
      name: 'srv',
      tools: [
        tool('dup', 'one', {}, async () => ok('a')),
        tool('dup', 'two', {}, async () => ok('b')),
      ],
    })).toThrow(/already registered/i)
  })
})
