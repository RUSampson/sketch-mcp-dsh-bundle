# Sketch MCP bridge

This bundle installs **one** plugin row, `sketch-mcp`. Its code does **not**
reuse `dsh-mcp-client`'s `createConnection` (that builds an SDK `Client` with
`versionNegotiation`, which probes `server/discover`; Sketch's server answers
HTTP 501 and the SDK marks the connection permanently failed → every tool
stays `disconnected`). Instead the plugin speaks raw stateless JSON-RPC itself
and only imports `createMcpToolDefinition` / `MCP_TOOL_ERROR` **from inside
the running DSH asar** so result shapes match the host runtime.

## Install

1. `plugin_manager` → `install_bundle`, `target` = this folder's absolute path.
   Then `set_plugin` → `target: '@local/sketch-mcp'`, `enabled: true`.
2. This folder's `cordis.patch.yml` contains exactly **one** `sketch-mcp` row
   pointing at `@deepseek-ai/dsh-mcp-client`. Do not add a second `Sketch` row
   to the profile — that duplicate was the original bug: two rows share the
   `sketch-mcp` id / `Sketch` serverName → install/set fail with `already in
   use` and the reconnect budget (10 tries) blows up, tools never settle.

## What you get once Sketch runs

Tools served under the row's `serverName: Sketch`: `get_guide` (`mcp`/`use`),
`get_document_info`, `get_layer_tree_summary`, `get_screenshot`,
`get_symbol_overrides`, `get_design_assets`, `run_code`, `list_comments`,
`save_comment`, `delete_comment`, `list_notifications`, `report_feedback`
(13 total), plus resource providers `list_mcp_resources` /
`list_mcp_resource_templates` / `read_mcp_resource` over the same connection.

## Requirements

1. Sketch running with the document open **and** its MCP server started
   (`MCP ▸ Start MCP Server`, or Settings → General → *Allow AI tools to
   interact with open documents*). URL must stay `http://localhost:31126/mcp`.
2. `failOnStartupError: true` — a failed first connect is surfaced, not hidden.
   `toolLoading` stays `eager`; `reconnect` stays default (500 ms → 30 s, 10 tries).

## Verification status

An `install_bundle` result + one real tool call (`get_document_info` returns
document JSON; `get_screenshot` returns a PNG; resources/* return HTTP 501 as
a clean `isError`) is the only proof the bundle works. A row shown
`enabled`/`active` in `list_bundles`/`list_plugins` is **not** proof — the
host resolves host deps from the asar, so a stale on-disk copy under
`node_modules/` was dead weight and has been removed.
