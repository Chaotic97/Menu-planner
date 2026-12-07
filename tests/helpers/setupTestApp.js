'use strict';

const express = require('express');
const session = require('express-session');
const { Pool } = require('pg');

// Use the real wrapper classes so tests exercise the same query layer as production.
const { DbWrapper } = require('../../db/database');

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgresql://localhost:5432/platestack_test';
const fs = require('fs');
const path = require('path');

async function createTestApp() {
  // Create a unique schema for this test suite to isolate parallel runs
  const schemaName = 'test_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);

  // Create the isolated schema (and citext, in public) on a throwaway pool.
  const bootstrap = new Pool({ connectionString: TEST_DATABASE_URL, max: 1 });
  try { await bootstrap.query('CREATE EXTENSION IF NOT EXISTS citext'); } catch {}
  await bootstrap.query(`CREATE SCHEMA ${schemaName}`);
  await bootstrap.end();

  // search_path is a per-connection setting, so it must be applied to EVERY
  // pooled connection (via startup options) — a one-off `SET` only affects
  // whichever client happened to run it.
  const pool = new Pool({
    connectionString: TEST_DATABASE_URL,
    options: `-c search_path=${schemaName},public`,
  });

  // Run the PostgreSQL schema
  const schemaPath = path.join(__dirname, '..', '..', 'db', 'schema-pg.sql');
  let schemaSql = fs.readFileSync(schemaPath, 'utf-8');
  // Remove CREATE EXTENSION since it might fail without superuser, and we try to do it above safely
  schemaSql = schemaSql.replace(/CREATE EXTENSION IF NOT EXISTS citext;/gi, '');
  await pool.query(schemaSql);

  // Run seed data
  const seedPath = path.join(__dirname, '..', '..', 'db', 'seed-pg.sql');
  if (fs.existsSync(seedPath)) {
    const seedSql = fs.readFileSync(seedPath, 'utf-8');
    await pool.query(seedSql);
  }

  const wrapper = new DbWrapper(pool);

  // Monkey-patch getDb
  const modulesToClear = [
    '../../routes/auth', '../../routes/dishes', '../../routes/ingredients',
    '../../routes/menus', '../../routes/todos', '../../routes/today',
    '../../routes/serviceNotes', '../../routes/notifications',
    '../../services/allergenDetector', '../../services/shoppingListGenerator',
    '../../services/prepTaskGenerator', '../../services/taskGenerator',
    '../../services/specialsExporter',
    '../../routes/oauth', '../../routes/mcp',
    '../../services/mcp/oauthStore', '../../services/mcp/mcpServer',
    '../../services/mcp/tools', '../../services/mcp/history',
    '../../services/today', '../../services/dishSave',
  ];
  for (const mod of modulesToClear) {
    try { delete require.cache[require.resolve(mod)]; } catch {}
  }

  const dbModule = require('../../db/database');
  const originalGetDb = dbModule.getDb;
  dbModule.getDb = () => wrapper;

  // Build Express app
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(session({ secret: 'test-secret', resave: false, saveUninitialized: false, cookie: { secure: false } }));

  const authMiddleware = require('../../middleware/auth');
  app.use(authMiddleware);

  const broadcasts = [];
  app.use((req, res, next) => {
    req.broadcast = (type, payload, excludeClientId) => {
      broadcasts.push({ type, payload, excludeClientId });
    };
    next();
  });

  app.use('/api/auth', require('../../routes/auth'));
  app.use('/api/dishes', require('../../routes/dishes'));
  app.use('/api/ingredients', require('../../routes/ingredients'));
  app.use('/api/menus', require('../../routes/menus'));
  app.use('/api/todos', require('../../routes/todos'));
  app.use('/api/today', require('../../routes/today'));
  app.use('/api/service-notes', require('../../routes/serviceNotes'));
  app.use('/api/notifications', require('../../routes/notifications'));
  app.use(require('../../routes/oauth'));
  app.use(require('../../routes/mcp'));

  app.use((err, req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message });
  });

  return {
    app,
    db: wrapper,
    broadcasts,
    async cleanup() {
      dbModule.getDb = originalGetDb;
      await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
      await pool.end();
    },
  };
}

module.exports = { createTestApp };
