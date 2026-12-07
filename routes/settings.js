const express = require('express');
const { getDb } = require('../db/database');
const asyncHandler = require('../middleware/asyncHandler');
const { today } = require('../services/clock');

const router = express.Router();

// GET /api/settings/backup — export all data as JSON
router.get('/backup', asyncHandler(async (req, res) => {
  const db = await getDb();
  const tables = ['dishes', 'ingredients', 'dish_ingredients', 'allergen_keywords',
    'dish_allergens', 'ingredient_allergens', 'menus', 'menu_courses', 'menu_dishes',
    'weekly_specials', 'tags', 'dish_tags', 'dish_substitutions', 'dish_section_headers',
    'dish_components', 'dish_directions', 'dish_service_directions', 'tasks',
    'service_notes', 'purchase_orders', 'purchase_order_items', 'settings'];

  const backup = {};
  for (const table of tables) {
    backup[table] = await db.prepare(`SELECT * FROM ${table}`).all();
  }

  // A backup is a file that gets downloaded, emailed and left in Downloads
  // folders. Keep kitchen data and preferences in it, but never credentials:
  // the password hash, reset tokens, passkeys and OAuth tokens stay server-side.
  const SECRET_SETTING = /^(password_hash|reset_token|webauthn_|gcal_|google_)|token|secret/i;
  backup.settings = backup.settings.filter(row => !SECRET_SETTING.test(row.key));

  const timestamp = today();
  const filename = `platestack-backup-${timestamp}.json`;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.json(backup);
}));

// POST /api/settings/restore — no longer supported (restore from the server's nightly pg_dump backups)
router.post('/restore', asyncHandler(async (req, res) => {
  res.status(400).json({ error: 'Restoring from a file is not supported. The server keeps nightly database backups; restore one of those instead.' });
}));

module.exports = router;
