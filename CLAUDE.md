# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

# PlateStack — Project Reference

Chef-focused menu planning app: dishes with costed ingredients → menus → EU 14 allergen tracking → shopping lists → purchase orders → daily service notes. Single-user, password-gated.

## Tech Stack

| Layer | Technology | Key constraint |
|-------|-----------|----------------|
| Backend | Node.js + Express 4 | **CommonJS only** (`require`/`module.exports`) |
| Frontend | Vanilla JS | **ES modules only** (`import`/`export`), no bundler |
| Database | PostgreSQL via pg (node-postgres) | Self-hosted on the app VM, async queries via Pool |
| Real-time | WebSocket (ws) | Broadcasts on every CRUD mutation |
| Auth | bcrypt + @simplewebauthn (server/browser) v13 | Password + passkey (WebAuthn) login |
| Claude connector | MCP server (@modelcontextprotocol/sdk) at `/mcp` + built-in OAuth 2.1 | Use PlateStack from Claude chat / any MCP client |
| CSS | Single stylesheet | `public/css/style.css`, CSS custom properties |
| PWA | service-worker.js | Cache-first static, network-only `/api/` |

## Commands

```
npm start              # Run server at http://localhost:3000
npm test               # Jest: unit + integration tests
npm run lint           # ESLint flat config (separate backend/frontend/test rules)
npm run init-db        # Initialize database
npm run seed-sample    # Insert 5 sample dishes
npm run test:e2e       # Playwright: browser smoke tests (Chromium)
```

## Project Structure

```
server.js                    — Express entry point, WebSocket, route mounting
db/database.js               — pg Pool wrapper, async DbWrapper/StmtWrapper/TxWrapper
db/schema-pg.sql             — PostgreSQL schema (all tables + indexes, citext)
db/seed-pg.sql               — Allergen keyword seed data
middleware/                   — auth.js, asyncHandler.js, rateLimit.js
services/                    — Business logic (allergens, costs, importers, exporters)
services/mcp/                — tools.js (tool registry + handlers), mcpServer.js (tools over MCP), history.js (undo snapshots), oauthStore.js (connector OAuth)
routes/                      — auth, dishes, ingredients, menus, todos, today, serviceNotes, notifications, settings, calendar, orders, oauth (root: /.well-known, /oauth/*), mcp (root: /mcp)
public/index.html            — SPA shell with sidebar + mobile bottom tab bar
public/js/app.js             — Hash router, auth, theme, sidebar state
public/js/api.js             — SOLE HTTP layer (never call fetch() elsewhere)
public/js/sync.js            — WebSocket client, dispatches sync:TYPE events
public/js/pages/             — One file per page, each exports renderXxx(container)
public/js/components/        — Reusable UI: modal, toast, actionMenu, collapsible
public/js/utils/             — escapeHtml, notifications, printSheet
public/css/style.css         — All styles (~8000 lines)
tests/                       — Unit tests (pure functions)
tests/integration/           — Supertest + PostgreSQL (isolated schema per suite)
tests/e2e/                   — Playwright smoke tests (Chromium)
tests/helpers/               — setupTestApp.js, auth.js
```

## Critical Rules

### Security
- **`escapeHtml()` is mandatory** on every user-supplied string in frontend template literals. No exceptions.
- Validate all inputs server-side before DB operations.

### Database
- `getDb()` is async — `const db = await getDb()` in every route/service.
- All DB calls (`db.prepare().get/all/run()`) return promises — always `await`.
- Use `db.transaction(async (tx) => { ... })` for multi-statement transactions.
- SQL uses `$1, $2, ...` placeholders (auto-converted from `?` by `convertPlaceholders()`).
- All `dishes` and `menus` queries must include `WHERE deleted_at IS NULL`.
- A dish may list the same ingredient more than once (`dish_ingredients` has no unique constraint since schema v2) — never dedupe rows on save.
- Schema in `db/schema-pg.sql` (always the latest version). To change an existing database, add an entry to `MIGRATIONS` in `db/database.js` **and** bump the version inserted by `schema-pg.sql`.

### Dates ("today" is kitchen-local, never UTC)
- Calendar days are `YYYY-MM-DD` strings in the kitchen's local time. **Never** derive one from `new Date().toISOString()` or SQL `CURRENT_DATE` — that is the UTC day, which is already tomorrow during evening service.
- Frontend: `todayStr()`, `toLocalDateStr()`, `addDays()`, `parseLocalDate()` from `public/js/utils/dates.js`.
- Backend: `today()`, `nowHHMM()`, `addDays()` from `services/clock.js` (reads the `X-Client-Date` / `X-Client-Time` headers that `api.js` sends on every request).
- Date columns (`due_date`, `event_date`, `service_notes.date`, `week_start`) are `TEXT` — compare them to string params, not SQL date values.

### PostgreSQL gotchas (SQLite-era habits that break)
- Inside `db.transaction()`, every query must go through `tx` — including service helpers (`updateDishAllergens(id, tx)`). The pool is a different connection and cannot see uncommitted rows.
- Send `res.json` / `req.broadcast` **after** the transaction resolves, not inside it.
- Use `ILIKE` for user-facing search (`LIKE` is case-sensitive). Detect duplicates with `err.code === '23505'`, not by message text.
- Tables without an `id` column are listed in `TABLES_WITHOUT_ID` in `db/database.js` — add new ones there.

### WebSocket
- The upgrade request must carry an authenticated session (checked in `server.js`).
- Server: `req.broadcast('event_type', payload, req.headers['x-client-id'])` on every mutation.
- Client: `window.addEventListener('sync:event_type', handler)` — clean up on `hashchange`.
- Event types: `dish_created/updated/deleted`, `menu_created/updated/deleted`, `task_created/updated/deleted`, `tasks_generated`, `tasks_batch_updated`, `ingredient_created/updated`, `ingredients_stock_cleared`, `service_note_created/updated/deleted`, `special_created/updated/deleted`, `order_created/updated/deleted`

### Architecture Patterns
- **Tasks vs Shopping**: Separate systems. Tasks (`tasks` table, `#/todos`) = prep + custom. Shopping (`#/shopping`) = computed on-the-fly from menu ingredients.
- **Claude writes the lists**: prep lists (`get_prep_context` → `save_prep_list`, saved as `source='auto'` prep tasks) and orders (`get_order_context` → `save_order` into `purchase_orders`, shown at `#/orders/:id`) are worked out by Claude through the connector; the app shows, ticks off and prints them.
- **Allergen sources**: `ingredient_allergens.source` is `auto` (keyword in the name), `ai` (suggested by Claude, shown as an outlined "?" badge until the chef confirms it, which makes it `manual`) or `manual`. Connector tools that create an ingredient require Claude's allergens for it.
- **Task promotion**: Editing content fields of `source='auto'` tasks promotes to `source='manual'`. Toggling `completed` does not.
- **Directions vs chefs_notes**: Structured steps in `dish_directions` table. Legacy `chefs_notes` is fallback. Adding steps clears `chefs_notes` on save.
- **Ingredient rows**: `GET /api/dishes/:id` returns mixed `row_type: 'ingredient'` and `row_type: 'section'` — filter before cost calcs.
- **Batch yield**: `dishes.batch_yield` (REAL, default 1) = portions per batch. `cost_per_portion = total_cost / batch_yield`.
- **Menu price is per cover**: `menus.sell_price` is the price per cover. Menu food cost % = `total_food_cost / (sell_price × expected_covers)` (covers default to 1) — see `menuRevenue()` in `routes/menus.js`.
- **Ingredient costs**: stored per base unit (`unit_cost` per g / ml / each). The Ingredients page shows and accepts them per kg / per L and converts on save.
- **Ingredient categories**: `INGREDIENT_CATEGORIES` in `public/js/data/units.js` must match the CHECK constraint in `schema-pg.sql` and `VALID_CATEGORIES` in `routes/ingredients.js`.
- **Soft deletes**: Records with `deleted_at` older than 7 days are hard-deleted on startup.

### Claude connector (MCP)
- `POST /mcp` (stateless Streamable HTTP) exposes the `services/mcp/tools.js` handlers as MCP tools (`services/mcp/mcpServer.js`). Tools marked `readOnly: true` are `readOnlyHint` (never mark a tool that writes); `delete_*` / `remove_*` / `merge_*` / `cleanup_recipe` / `set_dish_ingredients` / `clear_ingredient_stock` / `save_prep_list` / `undo_change` are `destructiveHint`. Stubs the old in-app model used to finish are hidden (`HIDDEN`). It also serves MCP prompts (ready-made jobs such as entering a chef sheet or updating prices from an invoice). There is no in-app AI any more: Claude, through the connector, is the assistant.
- Auth is our own OAuth 2.1 server (`routes/oauth.js`): discovery at `/.well-known/oauth-*`, dynamic client registration, PKCE S256 required, 1 h access / 60-day rotating refresh tokens. Approval needs a signed-in session; signed-out users go through `/app#/login` and `afterLogin()` returns them (only to `/oauth/authorize?`).
- No browser sends `X-Client-Date` on connector calls: "today" comes from the `kitchen_timezone` setting saved at approval (`clockInTimeZone()` / `runWithClock()` in `services/clock.js`).
- These routes are mounted at the root, outside `/api`, so `authMiddleware` does not cover them — each checks auth itself.

### Session & Auth
- Login route must call `req.session.save(cb)` before `res.json()` — do not remove.
- Public endpoints: add to `PUBLIC_PATHS` in `middleware/auth.js`.

### UI Patterns
- Primary CTA as visible button; secondary actions in `createActionMenu()` overflow.
- Responsive: ≥481px sidebar, ≤480px bottom tab bar. No other breakpoints.
- Sidebar states: `expanded` (240px), `collapsed` (64px), `hidden` (0px). Use `setSidebarState()`.
- Food cost colours: green ≤30%, yellow 30–35%, red >35%.

### Notifications
- Client-side scheduling via `setTimeout`. Preferences in `settings` table as JSON.
- Deduplication tracked in `localStorage` with daily keys.

## Database Tables

| Table | Purpose |
|-------|---------|
| `dishes` | id, name, category, photo_path, chefs_notes, suggested_price, is_favorite, batch_yield, manual_costs (JSON), deleted_at |
| `ingredients` | id, name, unit_cost, base_unit, category, in_stock, supplier, pack_size, pack_unit, on_hand_qty/unit/at (last stock count), allergens_checked_at (Claude) |
| `dish_ingredients` | dish_id, ingredient_id, quantity, unit, prep_note, sort_order |
| `dish_section_headers` | Visual dividers in ingredient list |
| `dish_directions` | type (step/section), text, sort_order |
| `dish_allergens` | dish_id, allergen, source (auto/manual) |
| `dish_substitutions` | Allergen substitution mappings |
| `dish_tags` / `tags` | Tagging system |
| `allergen_keywords` | keyword→allergen detection mappings |
| `ingredient_allergens` | ingredient_id, allergen, source (auto/ai/manual) |
| `purchase_orders` / `purchase_order_items` | Orders Claude builds: name, for_date, status (open/done); lines with quantity, packs, supplier, est_cost, status (to_buy/ordered/have) |
| `menus` | id, name, sell_price, expected_covers, guest_allergies, allergen_covers, deleted_at |
| `menu_dishes` | menu_id, dish_id, sort_order, servings |
| `weekly_specials` | dish_id, week_start/end, notes, is_active |
| `tasks` | type (prep/custom), source (auto/manual), priority, timing_bucket, menu_id, source_dish_id |
| `service_notes` | date, shift (all/am/lunch/pm/prep), title, content |
| `settings` | key/value store (password, email, kitchen_timezone, etc.) |
| `ai_history` | Undo snapshots for connector changes (`undo_change`), 24h auto-purge |
| `passkey_credentials` | WebAuthn credentials (id, public_key, counter, transports) |
| `oauth_clients` / `oauth_tokens` | Claude connector: registered clients, SHA-256 of access/refresh tokens |

## EU 14 Allergens
celery, gluten, crustaceans, eggs, fish, lupin, milk, molluscs, mustard, nuts, peanuts, sesame, soy, sulphites

## Shift Values
`all` · `am` · `lunch` · `pm` · `prep`

## Deployment
- **Domain**: platestack.app (GCE VM `platestack-vm` us-east1-b, **e2-micro free tier** + 1 GB swap, PM2, nginx + HTTPS)
- **Database**: PostgreSQL 16 on the same VM (localhost only, tuned in `/etc/postgresql/16/main/conf.d/platestack.conf`). Moved off Cloud SQL on 2026-12-07.
- **Backups**: `/usr/local/bin/platestack-backup` runs nightly at 04:15 UTC (cron, user `dylan`): `pg_dump` → `~/db-backups` (14 days) + `gs://platestack-prod-db-backups` (60-day lifecycle). Restore: `pg_restore --no-owner --role=platestack_app -d platestack < file.dump` as `postgres`.
- **DNS**: Google Cloud DNS (`platestack-zone`)
- **Deploy**: `git push` → SSH → `cd /opt/menu-planner && git pull && npm install && pm2 restart menu-planner`
- **PM2**: Config in `ecosystem.config.js` (gitignored, contains secrets). Must start with `NODE_ENV=production`.
- **Env vars**: DATABASE_URL, SESSION_SECRET, GMAIL_USER, GMAIL_APP_PASSWORD, APP_URL, UPLOADS_PATH, SESSIONS_PATH, NODE_ENV, RP_ID, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET
- **WebAuthn config**: `IS_PROD` detected from `NODE_ENV=production` OR `APP_URL=https://platestack.app`. RP_ID defaults to `platestack.app` (prod) or `localhost` (dev)
- **SSL**: Let's Encrypt cert at `/etc/letsencrypt/live/platestack.app/` (manual renewal needed before expiry)

## Linting
ESLint 9 flat config (`eslint.config.js`). Three blocks: backend (`commonjs`, Node globals), frontend (`module`, browser globals), tests (`commonjs`, Node + Jest globals). Key rules: `no-var` (error), `prefer-const` (warn), `eqeqeq` (warn), `no-throw-literal` (error), `no-unused-vars` with `argsIgnorePattern: '^_'`.

## CI
GitHub Actions on push/PR to main: Node 20/22 matrix + PostgreSQL 16 service container → `npm ci` → `npm run lint` → `npm test`

@.claude/rules/backend.md
@.claude/rules/frontend.md
@.claude/rules/css.md
@.claude/rules/tests.md
@.claude/rules/print-system.md
@.claude/rules/mcp-connector.md
