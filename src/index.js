/**
 * sketch-mcp — DSH plugin that registers Sketch's own MCP tools on ctx.tools
 * by talking to http://localhost:31126/mcp with plain stateless JSON-RPC.
 *
 * Why not reuse the shipped bridge: @deepseek-ai/dsh-mcp-client builds an
 * SDK Client with `versionNegotiation: {mode:'auto'}`, which probes
 * `server/discover` before anything works; Sketch's own MCP server does not
 * implement that method and answers HTTP 501, which the SDK classifies as a
 * hard "Version negotiation failed" — so the connection can never settle.
 * This plugin skips the SDK Client entirely: `call` POSTs JSON-RPC
 * (initialize is not required; tools/list + tools/call answer right away),
 * while createMcpToolDefinition still adapts results to canonical values so
 * images from get_screenshot project as Inspect-able attachments.
 *
 * Registered tools (public names `mcp__<serverName>__<rawName>`):
 *   get_guide, get_document_info, get_layer_tree_summary, get_screenshot,
 *   get_symbol_overrides, get_design_assets, get_libraries, run_code,
 *   list_comments, save_comment, delete_comment, list_notifications,
 *   report_feedback — plus resource providers for the three generic
 *   list_mcp_resources / list_mcp_resource_templates / read_mcp_resource
 *   tools, answered from the same stateless rpc().
 *
 * @module @local/sketch-mcp
 */

import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * The three packages above are NOT on disk — they live inside the asar
 * archive this DSH installation runs from (/…/Resources/app.asar).
 *
 * A plugin file OUTSIDE the archive cannot import them by bare specifier:
 * Node's resolver walks real directories only and dies with
 * "Cannot find package '@deepseek-ai/…'" before anything runs — that is
 * exactly why enabling bundle `@local/sketch-mcp` used to fail.
 *
 * So import the very copies the host itself runs, by archive path:
 * `createMcpToolDefinition`'s schemas and error classes then share
 * identity with the host runtime (one module instance, not two).
 * `process.resourcesPath` is set in the Electron host; the /Applications
 * fallback keeps this working under a bare node run of the entry file.
 */
const hostModules = join(
  process.resourcesPath ?? '/Applications/DeepSeek Harness.app/Contents/Resources',
  'app.asar',
  'dsh',
  'node_modules',
)
const hostPkg = (...parts) => pathToFileURL(join(hostModules, ...parts)).href

const { default: z } = await import(hostPkg('@deepseek-ai', 'schemastery', 'lib', 'index.mjs'))
const { MAX_TIMER_DELAY_MS } = await import(hostPkg('@deepseek-ai', 'dsh-timeout', 'lib', 'index.js'))
const { createMcpToolDefinition, McpToolError } = await import(hostPkg('@deepseek-ai', 'dsh-mcp-client', 'lib', 'index.js'))

/** Plugin package name (unique among installed bundles). */
export const name = 'sketch-mcp'

/** Services this plugin needs: tool registry + attachment store (images) + resource runtime. */
export const inject = ['tools', 'attachments', 'mcpResources']

/**
 * One managed server row. The record in cordis.patch.yml declares exactly
 * one of these; keep the single `Sketch` serverName so re-composition
 * restarts that one connection in place instead of colliding with itself.
 */
export const Config = z.object({
  serverName: z.string().required().pattern(/^[A-Za-z0-9_-]{1,32}$/),
  transport: z.const('streamable-http'),
  url: z.string().required(),
  headers: z.dict(String).default({}),
  toolCallTimeoutMs: z.number().default(120_000),
  startupTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS),
  closeTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(5_000),
  expandTemplates: z.boolean().default(false),
  failOnStartupError: z.boolean().default(true),
  maxInstructionBytes: z.number().step(1).min(1).default(32_768),
  reconnect: z.object({
    enabled: z.boolean().default(true),
    initialDelayMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(500),
    maxDelayMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(30_000),
    maxAttempts: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(10),
  }),
  toolLoading: z.union(['eager', 'on-demand']).default('eager'),
  catalogDescriptionMaxLength: z.natural().min(4).default(160),
})

let rpcSeq = 0

/**
 * One stateless JSON-RPC exchange with the Sketch MCP server.
 * @param config - resolved row config.
 * @param method - JSON-RPC method ('tools/list' | 'tools/call' | resources/*).
 * @param params - method params.
 * @returns the protocol result as lossless JSON ({content:[...]} etc.).
 */
async function rpc(config, method, params) {
  const id = `sketch-${++rpcSeq}`
  const res = await fetch(config.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...config.headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    signal: AbortSignal.timeout(config.toolCallTimeoutMs ?? 120_000),
  })
  const ct = res.headers.get('content-type') ?? ''
  const text = await res.text()
  let payload = text
  if (ct.includes('text/event-stream')) {
    // Keep the last data: frame — the SDK would write a console.debug line otherwise.
    let last = null
    for (const chunk of text.split(/\r?\n\r?\n/)) {
      const c = chunk.trim()
      if (c.startsWith('data:')) last = c.slice(5).trim()
    }
    if (last === null) throw new McpToolError(`sketch-mcp: empty SSE response for ${method}`, 'MCP_REQUEST_FAILED')
    payload = last
  }
  // Sketch's server answers anything outside {initialize, tools/list,
  // tools/call, ping} — including server/discover and all resources/* —
  // with HTTP 501 and an empty body. JSON.parse('') would crash with a
  // useless "Unexpected end of JSON input"; surface the transport failure
  // as a normal tool/ resource result instead so the host shows the reason.
  let parsed
  try {
    parsed = JSON.parse(payload)
  } catch {
    return {
      content: [{ type: 'text', text: `MCP ${method} failed: Sketch server returned HTTP ${res.status} ${res.statusText || '(no reason)'}; this method is not implemented by this server.` }],
      isError: true,
    }
  }
  if (parsed.error !== undefined) {
    return { content: [{ type: 'text', text: `MCP error ${parsed.error.code}: ${parsed.error.message}` }], isError: true }
  }
  return parsed.result
}

// Tool metadata mirrored from the live tools/list (verified in this workspace;
// the server pins these names — do not add or rename tools without checking
// `GET http://localhost:31126/mcp` first).
const TOOLS = {
  get_guide: {
    description: 'Returns editable Markdown guidance for using Sketch MCP tools. Call this before using any other tool; topics: mcp (required default guide), use (document operations), plus on-demand subtopics: troubleshooting, layout, organization, styling, symbols, assets, prototyping.',
    inputSchema: { type: 'object', properties: { topic: { type: 'string' } }, required: ['topic'] },
  },
  get_document_info: {
    description: 'Returns basic information about an open Sketch document: file name, page names, layer counts, and the document id needed by other tools.',
    inputSchema: { type: 'object', properties: { targetDocumentID: { type: 'string' } }, required: ['targetDocumentID'] },
  },
  get_layer_tree_summary: {
    description: 'Returns a compact indented text summary of a layer subtree (names, ids, types, geometry). Use after get_document_info to explore a page/frame/layer.',
    inputSchema: { type: 'object', properties: { targetDocumentID: { type: 'string' }, layerID: { type: 'string' }, depth: { type: 'number' } }, required: ['targetDocumentID'] },
  },
  get_screenshot: {
    description: 'Generates a PNG screenshot of the requested Sketch layer, page or document. Use it to visually verify design work.',
    inputSchema: { type: 'object', properties: { targetDocumentID: { type: 'string' }, layerID: { type: 'string' } }, required: ['targetDocumentID'] },
  },
  get_symbol_overrides: {
    description: 'Returns the available Overrides on the given SymbolInstance, including nested-symbol overrides and image overrides.',
    inputSchema: { type: 'object', properties: { targetDocumentID: { type: 'string' }, layerID: { type: 'string' } }, required: ['targetDocumentID', 'layerID'] },
  },
  get_design_assets: {
    description: 'Returns design assets of the given kind grouped by their source library (symbols, text/layer styles, swatches, frame/graphic templates).',
    inputSchema: {
      type: 'object',
      properties: {
        targetDocumentID: { type: 'string' },
        kind: { type: 'string', description: 'One of: symbol, textStyle, layerStyle, swatch, frameTemplate, graphicTemplate.' },
        nameContains: { type: 'string', description: '(Optional) Only return assets that include this substring in their name (ignoring case).' },
        sourceLibraryID: { type: 'string', description: '(Optional) An identifier of a library to search design assets in. Use together with get_libraries when asked to use assets from a specific library.' },
      },
      required: ['targetDocumentID', 'kind'],
    },
  },
  get_libraries: {
    description: 'Returns libraries available for the given target Sketch document (id, name, hasSymbols/hasSwatches flags).',
    inputSchema: { type: 'object', properties: { targetDocumentID: { type: 'string' } }, required: ['targetDocumentID'] },
  },
  run_code: {
    description: 'Runs ECMAScript 2020 Sketch plugin scripts against the open document (console.log to report results). Call get_guide with topic "mcp" first.',
    inputSchema: { type: 'object', properties: { script: { type: 'string' } }, required: ['script'] },
  },
  list_comments: {
    description: 'Returns annotations in a Workspace document, sorted per filter. Only works for documents saved to a Sketch Workspace.',
    inputSchema: { type: 'object', properties: { targetDocumentID: { type: 'string' }, filter: { type: 'string' } }, required: ['targetDocumentID'] },
  },
  save_comment: {
    description: 'Starts, replies to, resolves, or reopens an annotation, or edits a comment, in a Workspace document.',
    inputSchema: { type: 'object', properties: { targetDocumentID: { type: 'string' }, comment: { type: 'object' } }, required: ['targetDocumentID'] },
  },
  delete_comment: {
    description: 'Deletes a reply, or a whole annotation with all its comments, in a Workspace document.',
    inputSchema: { type: 'object', properties: { targetDocumentID: { type: 'string' }, annotationId: { type: 'string' } }, required: ['targetDocumentID', 'annotationId'] },
  },
  list_notifications: {
    description: 'Returns the signed-in user Workspace notifications (comments, mentions, …).',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  report_feedback: {
    description: 'Sends feedback about the Sketch MCP tools, guides, or JavaScript API to the Sketch team.',
    inputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
  },
}

/**
 * Register the Sketch tools and the resource providers in one effect, so
 * unloading the row (or re-composing the profile) drops exactly this set.
 * @param ctx - plugin context (tool registry + attachment store come from it).
 * @param config - the row's config ({serverName, transport, url, headers, …}).
 */
export function apply(ctx, config) {
  const rpcConfig = { ...Config(config), ...config }
  return ctx.effect(() => {
    const disposers = []
    for (const [rawName, meta] of Object.entries(TOOLS)) {
      disposers.push(ctx.tools.register(createMcpToolDefinition(ctx, {
        name: `mcp__${rpcConfig.serverName}__${rawName}`,
        rawName,
        description: meta.description,
        inputSchema: meta.inputSchema,
        ...(meta.outputSchema === undefined ? {} : { outputSchema: meta.outputSchema }),
        taskRequired: false,
        call: async (args, exec) => {
          exec.signal.throwIfAborted()
          return rpc(rpcConfig, 'tools/call', { name: rawName, arguments: args })
        },
      })))
    }
    // Resource tools: answer them with the same stateless rpc() so the
    // configured server never sits in a half-open SDK connection.
    disposers.push(ctx.mcpResources.register(rpcConfig.serverName, {
      request: (request, exec) => {
        exec.signal.throwIfAborted()
        if (request.method === 'resources/read') return rpc(rpcConfig, 'resources/read', { uri: request.uri })
        if (request.method === 'resources/templates/list') return rpc(rpcConfig, 'resources/templates/list', {})
        return rpc(rpcConfig, 'resources/list', request.cursor === undefined ? {} : { cursor: request.cursor })
      },
    }))
    return () => {
      for (const dispose of disposers) {
        try { dispose() } catch { /* one failed teardown must not block the rest */ }
      }
    }
  }, 'sketch-mcp.tools')
}
