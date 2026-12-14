# sketch-mcp — DSH bundle

One DSH plugin row (`sketch-mcp`) that exposes Sketch's own local MCP tools to
the agent. Install this folder as a bundle, enable the row, and the 13 tools
plus the 3 resource providers work directly against `http://localhost:31126/mcp`.

## What's in here
```
package.json         bundle manifest: main = ./src/index.js, dsh.bundle.patch = ./cordis.patch.yml
cordis.patch.yml     the SINGLE row to insert (id/name @local/sketch-mcp, serverName 'Sketch')
src/index.js       plugin code: raw stateless JSON-RPC + createMcpToolDefinition
docs/DETAIL.md     details & verification
icon.svg            plugin icon
locale/en.json     display name/description/detail
```

## Install
```
plugin_manager: action=install_bundle, target=<absolute path to this folder>
# then:
plugin_manager: action=set_plugin, target='@local/sketch-mcp', enabled=true
```
This folder already contains the correct single `cordis.patch.yml` row, so
installing it does NOT create a duplicate `Sketch` serverName (that duplicate
was the original bug: two rows with the same id → `already in use` and the
connection budget blew up, tools never settled).

## Why this works (root cause of the old failure)
`dsh-mcp-client`'s `createConnection` builds an SDK `Client` with
`versionNegotiation {mode:'auto'|'pin'}`, which probes `server/discover`.
Sketch's server answers **HTTP 501** to anything except `initialize`,
`tools/list`, `tools/call`, `ping`. Any 5xx makes the SDK classifier mark the
connection permanently failed (`MCP_SERVER_UNAVAILABLE`), so tools never
registered. This bundle's plugin code does NOT use that `createConnection`: its
`rpc()` speaks raw JSON-RPC straight to the server, while still importing
`createMcpToolDefinition` / `MCP_TOOL_ERROR` **from inside the running DSH
asar** so result shapes match the host.

Host deps are loaded from the asar archive, not vendored on disk:
`src/index.js` does
`pathToFileURL(join(process.resourcesPath ?? '/Applications/DeepSeek Harness.app/Contents/Resources','app.asar','dsh','node_modules', …))`.
Node's normal on-disk resolution can't reach those packages (they live only in
the archive), which is why an earlier copy of this bundle under
`…/Agentic-memory/**/node_modules/` was dead weight and was removed.

## Verified (2026-12-14, this workspace)
Running `src/index.js` under Electron host runtime loads
`createMcpToolDefinition`, registers all 13 tools, and:
- `get_document_info` → real JSON for document `AgenticMemory-UI-v3`
  (Page 1, 222 layers, screens 00·Дизайн-токены / 01·Первый запуск / …).
- `get_screenshot` → real PNG (~109 KB base64) — the old truncated right-edge
  text («…Кноп», «…по все», «…nfig K») was proof the design was built blind.
- `list_mcp_resources` / `read_mcp_resource` → HTTP 501 handled as a clean
  `isError` result (Sketch has no resources), NOT a `Unexpected end of JSON
  input` crash.
