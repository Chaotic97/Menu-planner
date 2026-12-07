---
globs: ["services/mcp/**", "routes/mcp.js", "routes/oauth.js"]
---

# Claude Connector (MCP)

PlateStack has no built-in AI. Claude (claude.ai, the desktop app, or any MCP client) is the assistant, using the connector at `POST /mcp`.

## Files
- `services/mcp/tools.js` — `TOOL_REGISTRY` (name, description, input_schema, `readOnly`) and the `handlers` object.
- `services/mcp/mcpServer.js` — turns the registry into MCP tools: annotations, `HIDDEN` stubs, `OVERRIDES`, `undo_change`.
- `services/dishSave.js` — saves a dish's ingredients, tags and directions; shared with `routes/dishes.js` so `create_dish` (which takes a whole recipe in one call) stores dishes exactly as the dish form does.
- `services/mcp/history.js` — undo snapshots in `ai_history` (24 h, purged daily from `server.js`).
- `services/mcp/oauthStore.js` + `routes/oauth.js` — OAuth 2.1 sign-in for the connector.

## Adding a tool
1. Add the definition to `TOOL_REGISTRY` in `services/mcp/tools.js`.
2. Add a handler in `handlers` (same file). It is called with `{ preview: false, broadcast }`; return `{ success, message, ...data }`. Return `undoId` from `saveSnapshot()` for changes that can be undone.
3. Mark it `readOnly: true` **only** if it never writes. That becomes `readOnlyHint`, which lets Claude run it without asking. `tests/mcpTools.test.js` checks the flag against the tool name.
4. `delete_*` / `remove_*` / `merge_*` / `cleanup_recipe` are flagged destructive automatically (`isDestructive` in `mcpServer.js`).
5. Broadcast mutations with `opts.broadcast(type, payload)` so open tabs refresh.

## Rules
- Resolve ids with `resolveDish` / `resolveMenu` / `resolveIngredient`: they return null for ids that match no live record.
- "Today" comes from the `kitchen_timezone` setting (`runWithClock` in `services/clock.js`); no browser headers arrive on connector calls.
- `query_database` runs in a READ ONLY transaction and refuses `settings`, `passkey_credentials`, `oauth_*` and Postgres internals.
