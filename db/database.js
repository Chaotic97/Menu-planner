const { Pool, types } = require('pg');

// node-postgres returns BIGINT (COUNT/SUM results) and NUMERIC as strings by
// default. Every count in this app fits comfortably in a JS number, and the
// routes/frontend expect numbers (the SQLite-era behaviour), so parse them.
types.setTypeParser(types.builtins.INT8, (v) => (v === null ? null : parseInt(v, 10)));
types.setTypeParser(types.builtins.NUMERIC, (v) => (v === null ? null : parseFloat(v)));
const path = require('path');
const fs = require('fs');

const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://localhost:5432/platestack';

let wrapper = null;
let initPromise = null;

/**
 * Convert ? placeholders to $1, $2, ... for PostgreSQL
 */
function convertPlaceholders(sql) {
  let idx = 0;
  return sql.replace(/\?/g, () => `$${++idx}`);
}

/**
 * Statement wrapper — provides .get(), .all(), .run() with async pg queries.
 * Mirrors the old sql.js StmtWrapper API but returns promises.
 */
// Tables with composite/natural primary keys — there is no `id` to return, so
// auto-appending `RETURNING id` to an INSERT would fail with
// 'column "id" does not exist'.
const TABLES_WITHOUT_ID = new Set([
  'schema_version', 'settings', 'dish_allergens', 'ingredient_allergens', 'dish_tags',
]);

class StmtWrapper {
  constructor(queryFn, sql) {
    this._query = queryFn;
    this._sql = convertPlaceholders(sql);
    const insert = /^\s*INSERT\s+INTO\s+"?(\w+)"?/i.exec(sql);
    this._isInsert = !!insert && !TABLES_WITHOUT_ID.has(insert[1].toLowerCase());
  }

  async get(...params) {
    const result = await this._query(this._sql, params);
    return result.rows[0] || undefined;
  }

  async all(...params) {
    const result = await this._query(this._sql, params);
    return result.rows;
  }

  async run(...params) {
    let sql = this._sql;
    // For INSERT statements without ON CONFLICT and without RETURNING,
    // append RETURNING id to get the auto-generated id
    const needsReturning = this._isInsert &&
      !/RETURNING/i.test(sql) &&
      !/ON\s+CONFLICT/i.test(sql);

    if (needsReturning) {
      sql = sql.replace(/;?\s*$/, '') + ' RETURNING id';
    }

    const result = await this._query(sql, params);
    return {
      lastInsertRowid: needsReturning && result.rows.length ? result.rows[0].id : 0,
      changes: result.rowCount,
    };
  }
}

/**
 * Transaction wrapper — same API as DbWrapper but uses a dedicated client
 * so BEGIN/COMMIT share a connection.
 */
class TxWrapper {
  constructor(client) {
    this._client = client;
  }

  prepare(sql) {
    return new StmtWrapper((s, p) => this._client.query(s, p), sql);
  }

  async exec(sql) {
    await this._client.query(sql);
  }
}

/**
 * Main database wrapper — pool-based, async API.
 * API shape matches the old sync sql.js wrapper but all methods return promises.
 */
class DbWrapper {
  constructor(pool) {
    this._pool = pool;
  }

  prepare(sql) {
    return new StmtWrapper((s, p) => this._pool.query(s, p), sql);
  }

  async exec(sql) {
    await this._pool.query(sql);
  }

  /**
   * Run a function inside a transaction using a dedicated client.
   * The callback receives a TxWrapper with the same prepare()/exec() API.
   * Usage:
   *   await db.transaction(async (tx) => {
   *     await tx.prepare('INSERT ...').run(...);
   *     await tx.prepare('UPDATE ...').run(...);
   *   });
   */
  async transaction(fn) {
    const client = await this._pool.connect();
    try {
      await client.query('BEGIN');
      const tx = new TxWrapper(client);
      const result = await fn(tx);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  // No-op — no disk saves with PostgreSQL
  cancelPendingSave() {}

  async close() {
    await this._pool.end();
  }
}

/**
 * Schema migrations, applied in order to databases created before the change.
 * schema-pg.sql always describes the latest version, so a fresh database
 * starts at the highest number here and runs none of them.
 */
const MIGRATIONS = [
  {
    // A dish may list the same ingredient more than once (butter in the sauce,
    // butter to finish). The old UNIQUE(dish_id, ingredient_id) made the save
    // route merge or silently drop the repeats.
    version: 2,
    sql: `
      DO $$
      DECLARE c record;
      BEGIN
        FOR c IN
          SELECT conname FROM pg_constraint
          WHERE conrelid = 'dish_ingredients'::regclass AND contype = 'u'
        LOOP
          EXECUTE format('ALTER TABLE dish_ingredients DROP CONSTRAINT %I', c.conname);
        END LOOP;
      END $$;
    `,
  },
  {
    // "Have it" tick on the shopping list. The column existed in the SQLite
    // schema and was lost in the move to PostgreSQL.
    version: 3,
    sql: 'ALTER TABLE ingredients ADD COLUMN IF NOT EXISTS in_stock INTEGER NOT NULL DEFAULT 0',
  },
  {
    // Claude connector: OAuth clients and tokens for the /mcp endpoint.
    version: 4,
    sql: `
      CREATE TABLE IF NOT EXISTS oauth_clients (
        id                 SERIAL PRIMARY KEY,
        client_id          TEXT NOT NULL UNIQUE,
        client_secret_hash TEXT DEFAULT NULL,
        client_name        TEXT NOT NULL DEFAULT '',
        redirect_uris      TEXT NOT NULL DEFAULT '[]',
        created_at         TIMESTAMP DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS oauth_tokens (
        id         SERIAL PRIMARY KEY,
        client_id  TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        kind       TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
        expires_at TIMESTAMP NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_oauth_tokens_expires ON oauth_tokens(expires_at);
    `,
  },
  {
    // The in-app assistant, voice input and ChefSheet scanning were replaced by
    // the Claude connector. ai_history stays: the connector's undo uses it.
    version: 5,
    sql: `
      DROP TABLE IF EXISTS ai_messages;
      DROP TABLE IF EXISTS ai_conversations;
      DROP TABLE IF EXISTS ai_usage;
      DROP TABLE IF EXISTS chefsheets;
      DELETE FROM settings WHERE key IN ('ai_features', 'ai_daily_limit', 'ai_monthly_limit', 'ai_api_key',
        'voice_mode', 'voice_transcription', 'stt_model_downloaded');
    `,
  },
  {
    // Claude-suggested allergens (source 'ai', for the chef to confirm),
    // supplier / pack / on-hand stock on ingredients, and saved purchase orders.
    version: 6,
    sql: `
      DO $$
      DECLARE c TEXT;
      BEGIN
        FOR c IN SELECT conname FROM pg_constraint
                 WHERE conrelid = 'ingredient_allergens'::regclass AND contype = 'c'
                   AND pg_get_constraintdef(oid) LIKE '%source%'
        LOOP
          EXECUTE format('ALTER TABLE ingredient_allergens DROP CONSTRAINT %I', c);
        END LOOP;
      END $$;
      ALTER TABLE ingredient_allergens ADD CONSTRAINT ingredient_allergens_source_check
        CHECK (source IN ('auto','manual','ai'));
      ALTER TABLE ingredients ADD COLUMN IF NOT EXISTS allergens_checked_at TIMESTAMP DEFAULT NULL;
      ALTER TABLE ingredients ADD COLUMN IF NOT EXISTS supplier TEXT DEFAULT '';
      ALTER TABLE ingredients ADD COLUMN IF NOT EXISTS pack_size REAL DEFAULT NULL;
      ALTER TABLE ingredients ADD COLUMN IF NOT EXISTS pack_unit TEXT DEFAULT '';
      ALTER TABLE ingredients ADD COLUMN IF NOT EXISTS on_hand_qty REAL DEFAULT NULL;
      ALTER TABLE ingredients ADD COLUMN IF NOT EXISTS on_hand_unit TEXT DEFAULT '';
      ALTER TABLE ingredients ADD COLUMN IF NOT EXISTS on_hand_at TIMESTAMP DEFAULT NULL;
      CREATE TABLE IF NOT EXISTS purchase_orders (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        for_date TEXT DEFAULT NULL,
        notes TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','done')),
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS purchase_order_items (
        id SERIAL PRIMARY KEY,
        order_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
        ingredient_id INTEGER DEFAULT NULL REFERENCES ingredients(id) ON DELETE SET NULL,
        name TEXT NOT NULL,
        quantity REAL DEFAULT NULL,
        unit TEXT DEFAULT '',
        packs REAL DEFAULT NULL,
        pack_label TEXT DEFAULT '',
        supplier TEXT DEFAULT '',
        category TEXT DEFAULT 'other',
        est_cost REAL DEFAULT NULL,
        note TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'to_buy' CHECK(status IN ('to_buy','ordered','have')),
        sort_order INTEGER DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_purchase_order_items_order_id ON purchase_order_items(order_id);
    `,
  },
];

async function runMigrations(pool) {
  const { rows } = await pool.query('SELECT version FROM schema_version LIMIT 1');
  let current = rows.length ? Number(rows[0].version) : 1;

  for (const migration of MIGRATIONS) {
    if (current >= migration.version) continue;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(migration.sql);
      await client.query('UPDATE schema_version SET version = $1', [migration.version]);
      await client.query('COMMIT');
      current = migration.version;
      console.log(`Applied schema migration ${migration.version}.`);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      // Keep serving on the old schema rather than refusing to start.
      console.error(`Schema migration ${migration.version} failed:`, err.message);
      break;
    } finally {
      client.release();
    }
  }
}

async function initialize() {
  const pool = new Pool({
    connectionString: DATABASE_URL,
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
  });

  // Test connection
  const client = await pool.connect();
  client.release();

  // Check if schema exists by looking for the schema_version table
  let schemaExists = false;
  try {
    const result = await pool.query("SELECT version FROM schema_version LIMIT 1");
    schemaExists = result.rows.length > 0;
  } catch {
    // Table doesn't exist — need to create schema
  }

  if (!schemaExists) {
    console.log('Creating database schema...');
    const schema = fs.readFileSync(path.join(__dirname, 'schema-pg.sql'), 'utf-8');
    await pool.query(schema);

    // Run seed data (allergen keywords)
    const seedPath = path.join(__dirname, 'seed-pg.sql');
    if (fs.existsSync(seedPath)) {
      const seed = fs.readFileSync(seedPath, 'utf-8');
      await pool.query(seed);
    }

    console.log('Database initialized with schema and seed data.');
  } else {
    console.log('Loaded existing database.');
  }

  await runMigrations(pool);

  // Auto-purge soft-deleted records older than 7 days
  try { await pool.query("DELETE FROM dishes WHERE deleted_at IS NOT NULL AND deleted_at < NOW() - INTERVAL '7 days'"); } catch {}
  try { await pool.query("DELETE FROM menus WHERE deleted_at IS NOT NULL AND deleted_at < NOW() - INTERVAL '7 days'"); } catch {}
  // Purge stale OAuth credentials
  try { await pool.query("DELETE FROM settings WHERE key IN ('gcal_client_id', 'gcal_client_secret')"); } catch {}

  wrapper = new DbWrapper(pool);

  console.log('Migrations applied.');
  return wrapper;
}

/**
 * Returns the cached wrapper directly if initialized,
 * otherwise returns the init promise.
 */
function getDb() {
  if (wrapper) return wrapper;
  if (!initPromise) initPromise = initialize();
  return initPromise;
}

module.exports = { getDb, DbWrapper, TxWrapper, StmtWrapper };
