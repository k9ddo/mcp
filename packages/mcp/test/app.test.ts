import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  MCP_APP_MIME_TYPE,
  appResource,
  createContext,
  createContextKey,
  createServer,
  tool
} from '../src/index.js'
import type { AppResource, Source } from '../src/index.js'
import { connect } from './helpers.js'

const ratioHtml = '<!doctype html><html><body>1 : 16</body></html>'

describe('MCP Apps (appResource & tool.ui)', () => {
  it('automatically registers tool.ui, advertises resources capability, and sets _meta.ui.resourceUri', async () => {
    const ratio = appResource({
      name: 'Ratio',
      uri: 'ui://coffee/ratio.html',
      html: ratioHtml
    })
    const coffeeRatio = tool({
      name: 'coffee_ratio',
      description: 'Show the pour-over ratio',
      ui: ratio,
      handle: () => ({
        content: [{ type: 'text', text: 'Use 1 g coffee per 16 g water.' }]
      })
    })
    const server = createServer({
      name: 'coffee',
      version: '1.0.0',
      tools: [coffeeRatio]
    })

    const client = await connect(server)
    const capabilities = client.getServerCapabilities()
    expect(capabilities?.tools).toBeDefined()
    expect(capabilities?.resources).toBeDefined()

    const { tools } = await client.listTools()
    expect(tools).toHaveLength(1)
    expect(tools[0]?._meta).toEqual({
      ui: { resourceUri: 'ui://coffee/ratio.html' }
    })

    const { resources } = await client.listResources()
    expect(resources).toEqual([
      {
        name: 'Ratio',
        uri: 'ui://coffee/ratio.html',
        mimeType: MCP_APP_MIME_TYPE
      }
    ])

    const read = await client.readResource({ uri: 'ui://coffee/ratio.html' })
    expect(read).toEqual({
      contents: [
        {
          uri: 'ui://coffee/ratio.html',
          mimeType: MCP_APP_MIME_TYPE,
          text: ratioHtml
        }
      ]
    })

    const call = await client.callTool({ name: 'coffee_ratio', arguments: {} })
    expect(call).toEqual({
      content: [{ type: 'text', text: 'Use 1 g coffee per 16 g water.' }]
    })
  })

  it('supports dynamic per-request HTML via HandleContext', async () => {
    const kAssets = createContextKey<Record<string, string>>({})
    const method = appResource({
      name: 'Method',
      uri: 'ui://coffee/method.html',
      html: (context) => {
        const html = context.get(kAssets)['/method.html']
        if (!html) {
          throw new Error('Asset not found')
        }
        return html
      }
    })
    const coffeeMethod = tool({
      name: 'coffee_method',
      ui: method,
      handle: () => ({
        content: [{ type: 'text', text: 'Rinse filter, bloom, pour.' }]
      })
    })
    const inner = createServer({
      name: 'coffee',
      version: '1.0.0',
      tools: [coffeeMethod]
    })
    const methodHtml = '<!doctype html><html><body><ol><li>Bloom</li></ol></body></html>'
    const client = await connect({
      fetch: (request) =>
        inner.fetch(request, {
          context: createContext().set(kAssets, { '/method.html': methodHtml })
        })
    })

    const read = await client.readResource({ uri: 'ui://coffee/method.html' })
    expect(read.contents[0]).toEqual({
      uri: 'ui://coffee/method.html',
      mimeType: MCP_APP_MIME_TYPE,
      text: methodHtml
    })
  })

  it('deduplicates shared resource references across tools, explicit resources, and sources while preserving per-tool _meta', async () => {
    const shared = appResource({
      name: 'calculator',
      uri: 'ui://apps/calculator/index.html',
      html: '<!doctype html><html><body>calc</body></html>'
    })
    const small = tool({
      name: 'small',
      ui: shared,
      _meta: { size: 'small', ui: { visibility: ['model', 'app'] } },
      inputSchema: z.object({ grams: z.number().default(10) }),
      handle: ({ grams }) => ({
        content: [{ type: 'text', text: `${grams * 16} g water` }],
        structuredContent: { grams }
      })
    })
    const large = tool({
      name: 'large',
      ui: shared,
      _meta: { size: 'large' },
      handle: () => ({
        content: [{ type: 'text', text: '480 g water' }],
        structuredContent: { grams: 30 }
      })
    })
    const extraSource: Source = {
      tools: [large]
    }
    const server = createServer({
      name: 'shared',
      version: '1.0.0',
      resources: [shared],
      tools: [small],
      sources: [extraSource]
    })

    const client = await connect(server)
    const { resources } = await client.listResources()
    expect(resources).toHaveLength(1)
    expect(resources[0]?.uri).toBe('ui://apps/calculator/index.html')

    const { tools } = await client.listTools()
    const smallTool = tools.find((t) => t.name === 'small')
    const largeTool = tools.find((t) => t.name === 'large')
    expect(smallTool?._meta).toEqual({
      size: 'small',
      ui: {
        visibility: ['model', 'app'],
        resourceUri: 'ui://apps/calculator/index.html'
      }
    })
    expect(largeTool?._meta).toEqual({
      size: 'large',
      ui: {
        resourceUri: 'ui://apps/calculator/index.html'
      }
    })
  })

  it('throws when different objects claim the same resource URI', () => {
    const first = appResource({
      name: 'one',
      uri: 'ui://apps/calc/index.html',
      html: '<!doctype html><html><body>one</body></html>'
    })
    const second: AppResource = {
      ...first,
      name: 'two'
    }
    expect(() =>
      createServer({
        name: 'conflict-explicit',
        version: '1.0.0',
        resources: [first],
        tools: [tool({ name: 'other', ui: second, handle: () => ({ content: [] }) })]
      })
    ).toThrow('Duplicate resource URI: ui://apps/calc/index.html')

    expect(() =>
      createServer({
        name: 'conflict-tools',
        version: '1.0.0',
        tools: [
          tool({ name: 'a', ui: first, handle: () => ({ content: [] }) }),
          tool({ name: 'b', ui: second, handle: () => ({ content: [] }) })
        ]
      })
    ).toThrow('Duplicate resource URI: ui://apps/calc/index.html')
  })

  it('supports spreading an AppResource to override name, uri, and _meta.ui', async () => {
    const base = appResource({
      name: 'calculator',
      uri: 'ui://apps/calculator/index.html',
      html: '<!doctype html><html><body>calc</body></html>'
    })
    const custom = {
      ...base,
      name: `Custom ${base.name}`,
      uri: 'ui://coffee/custom.html',
      _meta: { ui: { prefersBorder: true } }
    } satisfies AppResource

    const server = createServer({
      name: 'override',
      version: '1.0.0',
      tools: [
        tool({
          name: 'custom',
          ui: custom,
          handle: () => ({ content: [{ type: 'text', text: '320 g water' }] })
        })
      ]
    })

    const client = await connect(server)
    const { tools } = await client.listTools()
    expect(tools[0]?._meta).toEqual({ ui: { resourceUri: 'ui://coffee/custom.html' } })

    const { resources } = await client.listResources()
    expect(resources).toEqual([
      {
        name: 'Custom calculator',
        uri: 'ui://coffee/custom.html',
        mimeType: MCP_APP_MIME_TYPE,
        _meta: { ui: { prefersBorder: true } }
      }
    ])

    const read = await client.readResource({ uri: 'ui://coffee/custom.html' })
    expect(read).toEqual({
      contents: [
        {
          uri: 'ui://coffee/custom.html',
          mimeType: MCP_APP_MIME_TYPE,
          text: '<!doctype html><html><body>calc</body></html>',
          _meta: { ui: { prefersBorder: true } }
        }
      ]
    })
  })
})
