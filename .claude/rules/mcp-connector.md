---
globs: ["services/mcp/**", "routes/mcp.js", "routes/oauth.js"]
---

# Claude Connector (MCP)

PlateStack has no built-in AI. Claude (claude.ai, the desktop app, or any MCP client) is the assistant, using the connector at `POST /mcp`.

## Files
- `services/mcp/tools.js` — `TOOL_REGISTRY` (name, description, input_schema, `readOnly`) and the `handlers` object.
- `services/mcp/mcpServer.js` — turns the registry into MCP tools (annotations, `HIDDEN` stubs, `OVERRIDES`, `undo_change`) and serves `PROMPTS`: ready-made jobs (enter a chef sheet, invoice prices, stock check, plan prep, cost a menu, allergen check) that Claude offers as commands.
- `services/dishSave.js` — saves a dish's ingredients, tags and directions; shared with `routes/dishes.js` so `create_dish` (which takes a whole recipe in one call) stores dishes exactly as the dish form does.
- `services/today.js` — the Today view (tasks by day phase) and day phases; shared with `routes/today.js`.
- `services/mcp/history.js` — undo snapshots in `ai_history` (24 h, purged daily from `server.js`). Entity types: dish (fields, directions, ingredient list), menu, task, service_note, `ingredients` (price/stock of many), `ingredient_fields` (supplier/pack/on-hand of many), `ingredient_allergens`, `ingredient_allergens_many`, `prep_list`, `purchase_order`.
- `services/mcp/oauthStore.js` + `routes/oauth.js` — OAuth 2.1 sign-in for the connector.

## Adding a tool
1. Add the definition to `TOOL_REGISTRY` in `services/mcp/tools.js`.
2. Add a handler in `handlers` (same file). It is called with `{ preview: false, broadcast }`; return `{ success, message, ...data }`. Return `undoId` from `saveSnapshot()` for changes that can be undone.
3. Mark it `readOnly: true` **only** if it never writes. That becomes `readOnlyHint`, which lets Claude run it without asking. `tests/mcpTools.test.js` checks the flag against the tool name.
4. `delete_*` / `remove_*` / `merge_*`, `cleanup_recipe`, `set_dish_ingredients`, `clear_ingredient_stock` and `save_prep_list` are flagged destructive (`isDestructive` in `mcpServer.js`).
5. Broadcast mutations with `opts.broadcast(type, payload)` so open tabs refresh.

## Rules
- Resolve records with `resolveDish` / `resolveMenu` / `resolveIngredient`: null for ids that match no live record, and for names that match nothing exactly and several records partially (never guess which one to change).
- Ingredients are matched by exact name (citext `=`), never substring: "salt" must not become "Salted butter". When there is no exact match, list `findSimilarIngredients()` and let Claude pick an `ingredient_id` or create a new one.
- A "not found" is `success: false`, so Claude sees an error, not a success.
- Removing an auto-detected allergen from an ingredient lasts only until detection re-runs; the keyword is the real cause (`set_ingredient_allergens` says which).
- **Claude assigns allergens.** Tools that can create an ingredient (`create_dish`, `set_dish_ingredients`, `add_ingredient_to_dish`, `create_ingredient`, `update_ingredient_costs` with `create_missing`) refuse, saving nothing, until Claude gives `allergens` for every new one (`need_allergens_for`). `setClaudeAllergens` runs keyword detection first, then stores what Claude adds as source `ai` (keeps `auto` / `manual` rows) and sets `allergens_checked_at`. Audit existing ones with `list_ingredient_allergens` / `update_ingredient_allergens`.
- **Claude writes prep lists and orders.** The `get_*_context` tools return the raw material (scaled recipes, methods, day phases; aggregated needs, stock counts, suppliers, packs); Claude does the thinking and saves with `save_prep_list` (replaces only unfinished `source='auto'` prep tasks for that menu and day) or `save_order`. Results that point the chef somewhere include an `appLink()` URL.
- "Today" comes from the `kitchen_timezone` setting (`runWithClock` in `services/clock.js`); no browser headers arrive on connector calls.
- `query_database` runs in a READ ONLY transaction and refuses `settings`, `passkey_credentials`, `oauth_*` and Postgres internals.
