const express = require('express');
const multer = require('multer');
const path = require('path');
const sharp = require('sharp');
const { getDb } = require('../db/database');
const { updateDishAllergens, getDishAllergens, getDishAllergensBatch, getAllergenKeywords, addAllergenKeyword, deleteAllergenKeyword } = require('../services/allergenDetector');
const { calculateDishCost, calculateFoodCostPercent, suggestPrice, round2 } = require('../services/costCalculator');
const { importRecipe } = require('../services/recipeImporter');
const { importDocx } = require('../services/docxImporter');
const asyncHandler = require('../middleware/asyncHandler');

const router = express.Router();

// Photo upload config — memory storage so sharp can process before writing to disk
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
  fileFilter: (req, file, cb) => {
    const allowed = /jpeg|jpg|png|gif|webp/;
    const ext = allowed.test(path.extname(file.originalname).toLowerCase());
    const mime = allowed.test(file.mimetype);
    cb(null, ext && mime);
  },
});

const UPLOADS_DIR = process.env.UPLOADS_PATH || path.join(__dirname, '..', 'uploads');

// Resize to max 1200px wide, convert to WebP at 80% quality
async function processAndSavePhoto(buffer) {
  const filename = `dish-${Date.now()}.webp`;
  const dest = path.join(UPLOADS_DIR, filename);
  await sharp(buffer)
    .resize({ width: 1200, withoutEnlargement: true })
    .webp({ quality: 80 })
    .toFile(dest);
  return filename;
}

// GET /api/dishes/tags/all — list all tags (BEFORE /:id)
router.get('/tags/all', asyncHandler(async (req, res) => {
  const db = await getDb();
  const tags = await db.prepare('SELECT * FROM tags ORDER BY name').all();
  res.json(tags);
}));

// GET /api/dishes - List all dishes
router.get('/', asyncHandler(async (req, res) => {
  const db = await getDb();
  const { category, search, favorite, tag } = req.query;

  let sql = 'SELECT * FROM dishes';
  const conditions = ['deleted_at IS NULL', 'is_temporary = 0'];
  const params = [];

  if (category) {
    conditions.push('category = ?');
    params.push(category);
  }
  if (search) {
    conditions.push('(name ILIKE ? OR description ILIKE ?)');
    params.push(`%${search}%`, `%${search}%`);
  }
  if (favorite === '1') {
    conditions.push('is_favorite = 1');
  }

  sql += ' WHERE ' + conditions.join(' AND ');
  sql += ' ORDER BY name';

  let dishes = await db.prepare(sql).all(...params);

  // Filter by tag if specified
  if (tag) {
    const tagRow = await db.prepare('SELECT id FROM tags WHERE name = ?').get(tag);
    if (tagRow) {
      const taggedIds = new Set(
        (await db.prepare('SELECT dish_id FROM dish_tags WHERE tag_id = ?').all(tagRow.id)).map(r => r.dish_id)
      );
      dishes = dishes.filter(d => taggedIds.has(d.id));
    } else {
      dishes = [];
    }
  }

  // Attach allergens and tags to each dish (batch queries to avoid N+1)
  if (dishes.length > 0) {
    const dishIds = dishes.map(d => d.id);
    const placeholders = dishIds.map(() => '?').join(',');

    // Batch fetch allergens (aggregated from ingredient_allergens + dish manual)
    const allergenMap = await getDishAllergensBatch(dishIds);

    // Batch fetch tags
    const tagRows = await db.prepare(
      `SELECT dt.dish_id, t.name FROM dish_tags dt JOIN tags t ON t.id = dt.tag_id WHERE dt.dish_id IN (${placeholders})`
    ).all(...dishIds);
    const tagMap = {};
    for (const row of tagRows) {
      if (!tagMap[row.dish_id]) tagMap[row.dish_id] = [];
      tagMap[row.dish_id].push(row.name);
    }

    for (const dish of dishes) {
      dish.allergens = allergenMap[dish.id] || [];
      dish.tags = tagMap[dish.id] || [];
    }
  }

  res.json(dishes);
}));

// GET /api/dishes/:id - Get single dish with full details
router.get('/:id', asyncHandler(async (req, res) => {
  const db = await getDb();
  const dish = await db.prepare('SELECT * FROM dishes WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
  if (!dish) return res.status(404).json({ error: 'Dish not found' });

  // Get ingredients (ordered by sort_order)
  const ingRows = await db.prepare(`
    SELECT di.*, i.name AS ingredient_name, i.unit_cost, i.base_unit, i.category AS ingredient_category, i.g_per_ml
    FROM dish_ingredients di
    JOIN ingredients i ON i.id = di.ingredient_id
    WHERE di.dish_id = ?
    ORDER BY di.sort_order, di.id
  `).all(dish.id);

  // Get section headers
  const sectionRows = await db.prepare(
    'SELECT id, label, sort_order FROM dish_section_headers WHERE dish_id = ? ORDER BY sort_order'
  ).all(dish.id);

  // Attach per-ingredient allergens
  const ingredientIds = ingRows.map(r => r.ingredient_id).filter(Boolean);
  const ingAllergenMap = {};
  if (ingredientIds.length) {
    const iph = ingredientIds.map(() => '?').join(',');
    const iaRows = await db.prepare(
      `SELECT ingredient_id, allergen, source FROM ingredient_allergens WHERE ingredient_id IN (${iph})`
    ).all(...ingredientIds);
    for (const r of iaRows) {
      if (!ingAllergenMap[r.ingredient_id]) ingAllergenMap[r.ingredient_id] = [];
      ingAllergenMap[r.ingredient_id].push({ allergen: r.allergen, source: r.source });
    }
  }

  // Merge into a single ordered list (sections interspersed with ingredients)
  dish.ingredients = [
    ...ingRows.map(r => ({ ...r, row_type: 'ingredient', allergens: ingAllergenMap[r.ingredient_id] || [] })),
    ...sectionRows.map(r => ({ ...r, row_type: 'section' })),
  ].sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);

  // Get allergens (aggregated from ingredient_allergens + dish-level manual)
  dish.allergens = await getDishAllergens(dish.id);

  // Get tags
  dish.tags = (await db.prepare(`
    SELECT t.name FROM dish_tags dt JOIN tags t ON t.id = dt.tag_id WHERE dt.dish_id = ?
  `).all(dish.id)).map(t => t.name);

  // Get substitutions
  dish.substitutions = await db.prepare('SELECT * FROM dish_substitutions WHERE dish_id = ? ORDER BY allergen, id').all(dish.id);

  // Get service components
  dish.components = await db.prepare(
    'SELECT id, name, sort_order FROM dish_components WHERE dish_id = ? ORDER BY sort_order, id'
  ).all(dish.id);

  // Get directions (structured steps + section headers)
  dish.directions = await db.prepare(
    'SELECT id, type, text, sort_order FROM dish_directions WHERE dish_id = ? ORDER BY sort_order, id'
  ).all(dish.id);

  // Get service directions (plating/assembly steps)
  dish.service_directions = await db.prepare(
    'SELECT id, type, text, sort_order FROM dish_service_directions WHERE dish_id = ? ORDER BY sort_order, id'
  ).all(dish.id);

  // Calculate cost (section header rows have no ingredient data — exclude them)
  const costResult = calculateDishCost(dish.ingredients.filter(r => r.row_type === 'ingredient'));

  // Parse manual costs and add to total
  let manualCosts = [];
  try { manualCosts = JSON.parse(dish.manual_costs || '[]'); } catch {}
  dish.manual_costs = manualCosts;
  const manualTotal = round2(manualCosts.reduce((sum, item) => sum + (parseFloat(item.amount) || 0), 0));
  const combinedTotal = round2(costResult.totalCost + manualTotal);

  // Per-portion cost based on batch yield
  const batchYield = dish.batch_yield || 1;
  const costPerPortion = round2(combinedTotal / batchYield);
  dish.cost = { ...costResult, manualTotal, combinedTotal, costPerPortion, batchYield };

  dish.food_cost_percent = calculateFoodCostPercent(costPerPortion, dish.suggested_price);
  dish.suggested_price_calc = suggestPrice(costPerPortion);

  res.json(dish);
}));

// POST /api/dishes - Create dish
router.post('/', asyncHandler(async (req, res) => {
  const db = await getDb();
  const { name, description, category, chefs_notes, service_notes, suggested_price, ingredients, tags, substitutions, manual_costs, components, directions, service_directions, batch_yield, is_temporary } = req.body;

  if (!name) return res.status(400).json({ error: 'Name is required' });
  if (batch_yield !== undefined && batch_yield !== null) {
    if (typeof batch_yield !== 'number' || isNaN(batch_yield) || batch_yield <= 0) {
      return res.status(400).json({ error: 'batch_yield must be a positive number' });
    }
  }

  const dishId = await db.transaction(async (tx) => {
    const result = await tx.prepare(`
      INSERT INTO dishes (name, description, category, chefs_notes, service_notes, suggested_price, manual_costs, batch_yield, is_temporary)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(name, description || '', category || 'main', chefs_notes || '', service_notes || '', suggested_price || 0, manual_costs ? JSON.stringify(manual_costs) : '[]', batch_yield || 1, is_temporary ? 1 : 0);

    const dishId = result.lastInsertRowid;

    // Add ingredients
    await saveIngredients(tx, dishId, ingredients);

    // Save tags
    await saveDishTags(tx, dishId, tags);

    // Save substitutions
    await saveDishSubstitutions(tx, dishId, substitutions);

    // Save service components
    await saveDishComponents(tx, dishId, components);

    // Save directions
    await saveDishDirections(tx, dishId, directions);

    // Save service directions
    await saveDishServiceDirections(tx, dishId, service_directions);

    // Detect allergens (on the tx — the pool can't see these uncommitted rows)
    await updateDishAllergens(dishId, tx);

    return dishId;
  });

  // Only announce once the transaction has committed, so clients that
  // re-fetch on the broadcast/response always see the new dish.
  req.broadcast('dish_created', { id: dishId }, req.headers['x-client-id']);
  res.status(201).json({ id: dishId });
}));

// POST /api/dishes/:id/duplicate - Duplicate a dish
router.post('/:id/duplicate', asyncHandler(async (req, res) => {
  const db = await getDb();
  const source = await db.prepare('SELECT * FROM dishes WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
  if (!source) return res.status(404).json({ error: 'Dish not found' });

  const newId = await db.transaction(async (tx) => {
    const result = await tx.prepare(`
      INSERT INTO dishes (name, description, category, chefs_notes, service_notes, suggested_price, manual_costs, batch_yield)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'Copy of ' + source.name,
      source.description,
      source.category,
      source.chefs_notes,
      source.service_notes || '',
      source.suggested_price,
      source.manual_costs || '[]',
      source.batch_yield || 1
    );

    const newId = result.lastInsertRowid;

    // Copy all dish_ingredients (including sort_order)
    const ingredients = await tx.prepare(`
      SELECT ingredient_id, quantity, unit, prep_note, sort_order
      FROM dish_ingredients WHERE dish_id = ?
      ORDER BY sort_order, id
    `).all(req.params.id);

    for (const ing of ingredients) {
      await tx.prepare(`
        INSERT INTO dish_ingredients (dish_id, ingredient_id, quantity, unit, prep_note, sort_order)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(newId, ing.ingredient_id, ing.quantity, ing.unit, ing.prep_note, ing.sort_order || 0);
    }

    // Copy section headers
    const sectionHeaders = await tx.prepare(
      'SELECT label, sort_order FROM dish_section_headers WHERE dish_id = ? ORDER BY sort_order'
    ).all(req.params.id);
    for (const h of sectionHeaders) {
      await tx.prepare(
        'INSERT INTO dish_section_headers (dish_id, label, sort_order) VALUES (?, ?, ?)'
      ).run(newId, h.label, h.sort_order);
    }

    // Copy substitutions
    const subs = await tx.prepare('SELECT * FROM dish_substitutions WHERE dish_id = ?').all(req.params.id);
    for (const s of subs) {
      await tx.prepare(`
        INSERT INTO dish_substitutions (dish_id, allergen, original_ingredient, substitute_ingredient, substitute_quantity, substitute_unit, notes)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(newId, s.allergen, s.original_ingredient, s.substitute_ingredient, s.substitute_quantity, s.substitute_unit, s.notes);
    }

    // Copy tags
    const tagIds = await tx.prepare('SELECT tag_id FROM dish_tags WHERE dish_id = ?').all(req.params.id);
    for (const t of tagIds) {
      await tx.prepare('INSERT INTO dish_tags (dish_id, tag_id) VALUES (?, ?) ON CONFLICT (dish_id, tag_id) DO NOTHING').run(newId, t.tag_id);
    }

    // Copy service components
    const comps = await tx.prepare(
      'SELECT name, sort_order FROM dish_components WHERE dish_id = ? ORDER BY sort_order, id'
    ).all(req.params.id);
    for (const c of comps) {
      await tx.prepare('INSERT INTO dish_components (dish_id, name, sort_order) VALUES (?, ?, ?)').run(newId, c.name, c.sort_order);
    }

    // Copy directions
    const dirs = await tx.prepare(
      'SELECT type, text, sort_order FROM dish_directions WHERE dish_id = ? ORDER BY sort_order, id'
    ).all(req.params.id);
    for (const d of dirs) {
      await tx.prepare('INSERT INTO dish_directions (dish_id, type, text, sort_order) VALUES (?, ?, ?, ?)').run(newId, d.type, d.text, d.sort_order);
    }

    // Copy service directions
    const svcDirs = await tx.prepare(
      'SELECT type, text, sort_order FROM dish_service_directions WHERE dish_id = ? ORDER BY sort_order, id'
    ).all(req.params.id);
    for (const d of svcDirs) {
      await tx.prepare('INSERT INTO dish_service_directions (dish_id, type, text, sort_order) VALUES (?, ?, ?, ?)').run(newId, d.type, d.text, d.sort_order);
    }

    await updateDishAllergens(newId, tx);

    // Copy dish-level manual allergen overrides
    const manualAllergens = await tx.prepare(
      "SELECT allergen FROM dish_allergens WHERE dish_id = ? AND source = 'manual'"
    ).all(req.params.id);
    for (const a of manualAllergens) {
      await tx.prepare(
        "INSERT INTO dish_allergens (dish_id, allergen, source) VALUES (?, ?, 'manual') ON CONFLICT (dish_id, allergen) DO NOTHING"
      ).run(newId, a.allergen);
    }

    return newId;
  });

  req.broadcast('dish_created', { id: newId }, req.headers['x-client-id']);
  res.status(201).json({ id: newId });
}));

// POST /api/dishes/import-url - Import recipe from URL
router.post('/import-url', asyncHandler(async (req, res) => {
  const { url } = req.body;
  if (!url) return res.status(400).json({ error: 'URL is required' });

  try {
    const recipe = await importRecipe(url);
    res.json(recipe);
  } catch (err) {
    res.status(422).json({ error: err.message });
  }
}));

// Docx upload config — memory storage, 10MB limit, .docx only
const docxUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const isDocx = file.mimetype === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      || path.extname(file.originalname).toLowerCase() === '.docx';
    cb(null, isDocx);
  },
});

// POST /api/dishes/import-docx - Import recipe from .docx (Meez export)
router.post('/import-docx', docxUpload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'A .docx file is required.' });

  try {
    const recipe = await importDocx(req.file.buffer);
    res.json(recipe);
  } catch (err) {
    res.status(422).json({ error: err.message });
  }
}));

// POST /api/dishes/bulk-import-docx - Bulk import recipes from multiple .docx files and create dishes
router.post('/bulk-import-docx', docxUpload.array('files', 50), asyncHandler(async (req, res) => {
  if (!req.files || !req.files.length) {
    return res.status(400).json({ error: 'At least one .docx file is required.' });
  }

  const db = await getDb();
  const created = [];
  const errors = [];

  for (const file of req.files) {
    const filename = file.originalname || 'unknown.docx';
    try {
      const recipe = await importDocx(file.buffer);

      // Create the dish using the parsed recipe data
      const result = await db.prepare(`
        INSERT INTO dishes (name, description, category, chefs_notes, suggested_price)
        VALUES (?, ?, ?, ?, ?)
      `).run(
        recipe.name,
        recipe.description || '',
        recipe.category || 'main',
        recipe.instructions || '',
        0
      );
      const dishId = result.lastInsertRowid;

      // Save ingredients
      await saveIngredients(db, dishId, recipe.ingredients);

      // Save directions
      await saveDishDirections(db, dishId, recipe.directions);

      // If directions were saved, clear chefs_notes (same behavior as dish form)
      if (recipe.directions && recipe.directions.length) {
        await db.prepare('UPDATE dishes SET chefs_notes = ? WHERE id = ?').run('', dishId);
      }

      // Detect allergens
      await updateDishAllergens(dishId);

      req.broadcast('dish_created', { id: dishId }, req.headers['x-client-id']);
      created.push({ id: dishId, name: recipe.name, filename });
    } catch (err) {
      errors.push({ filename, error: err.message });
    }
  }

  const status = created.length > 0 ? 201 : 422;
  res.status(status).json({ created, errors });
}));

// POST /api/dishes/:id/favorite - Toggle favorite
router.post('/:id/favorite', asyncHandler(async (req, res) => {
  const db = await getDb();
  const dish = await db.prepare('SELECT is_favorite FROM dishes WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
  if (!dish) return res.status(404).json({ error: 'Dish not found' });

  const newVal = dish.is_favorite ? 0 : 1;
  await db.prepare('UPDATE dishes SET is_favorite = ? WHERE id = ?').run(newVal, req.params.id);

  req.broadcast('dish_updated', { id: parseInt(req.params.id) }, req.headers['x-client-id']);
  res.json({ is_favorite: newVal });
}));

// POST /api/dishes/:id/restore - Restore soft-deleted dish
router.post('/:id/restore', asyncHandler(async (req, res) => {
  const db = await getDb();
  const result = await db.prepare("UPDATE dishes SET deleted_at = NULL WHERE id = ?").run(req.params.id);
  if (result.changes === 0) return res.status(404).json({ error: 'Dish not found' });
  req.broadcast('dish_created', { id: parseInt(req.params.id) }, req.headers['x-client-id']);
  res.json({ success: true });
}));

// PUT /api/dishes/:id - Update dish
router.put('/:id', asyncHandler(async (req, res) => {
  const db = await getDb();
  const dish = await db.prepare('SELECT * FROM dishes WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
  if (!dish) return res.status(404).json({ error: 'Dish not found' });

  const { name, description, category, chefs_notes, service_notes, suggested_price, ingredients, tags, substitutions, manual_costs, components, directions, service_directions, batch_yield } = req.body;

  if (batch_yield !== undefined && batch_yield !== null) {
    if (typeof batch_yield !== 'number' || isNaN(batch_yield) || batch_yield <= 0) {
      return res.status(400).json({ error: 'batch_yield must be a positive number' });
    }
  }

  await db.transaction(async (tx) => {
    await tx.prepare(`
      UPDATE dishes SET name = ?, description = ?, category = ?, chefs_notes = ?, service_notes = ?, suggested_price = ?, manual_costs = ?, batch_yield = ?, updated_at = NOW()
      WHERE id = ?
    `).run(
      name || dish.name,
      description !== undefined ? description : dish.description,
      category || dish.category,
      chefs_notes !== undefined ? chefs_notes : dish.chefs_notes,
      service_notes !== undefined ? service_notes : (dish.service_notes || ''),
      suggested_price !== undefined ? suggested_price : dish.suggested_price,
      manual_costs !== undefined ? JSON.stringify(manual_costs) : (dish.manual_costs || '[]'),
      batch_yield !== undefined ? batch_yield : (dish.batch_yield || 1),
      req.params.id
    );

    // Replace ingredients if provided
    if (ingredients) {
      await tx.prepare('DELETE FROM dish_ingredients WHERE dish_id = ?').run(req.params.id);
      await tx.prepare('DELETE FROM dish_section_headers WHERE dish_id = ?').run(req.params.id);
      await saveIngredients(tx, req.params.id, ingredients);

      // Re-detect allergens (on the tx so it sees the replaced ingredient list)
      await updateDishAllergens(req.params.id, tx);
    }

    // Update tags if provided
    if (tags !== undefined) {
      await saveDishTags(tx, req.params.id, tags);
    }

    // Update substitutions if provided
    if (substitutions !== undefined) {
      await saveDishSubstitutions(tx, req.params.id, substitutions);
    }

    // Update service components if provided
    if (components !== undefined) {
      await saveDishComponents(tx, req.params.id, components);
    }

    // Update directions if provided
    if (directions !== undefined) {
      await saveDishDirections(tx, req.params.id, directions);
    }

    // Update service directions if provided
    if (service_directions !== undefined) {
      await saveDishServiceDirections(tx, req.params.id, service_directions);
    }
  });

  req.broadcast('dish_updated', { id: parseInt(req.params.id) }, req.headers['x-client-id']);
  res.json({ success: true });
}));

// DELETE /api/dishes/:id - Soft delete
router.delete('/:id', asyncHandler(async (req, res) => {
  const db = await getDb();
  const dish = await db.prepare('SELECT id FROM dishes WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
  if (!dish) return res.status(404).json({ error: 'Dish not found' });

  await db.prepare("UPDATE dishes SET deleted_at = NOW() WHERE id = ?").run(req.params.id);
  req.broadcast('dish_deleted', { id: parseInt(req.params.id) }, req.headers['x-client-id']);
  res.json({ success: true });
}));

// POST /api/dishes/:id/photo - Upload photo
router.post('/:id/photo', upload.single('photo'), asyncHandler(async (req, res) => {
  const db = await getDb();
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

  const dish = await db.prepare('SELECT id FROM dishes WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
  if (!dish) return res.status(404).json({ error: 'Dish not found' });

  const filename = await processAndSavePhoto(req.file.buffer);
  const photoPath = `/uploads/${filename}`;
  await db.prepare('UPDATE dishes SET photo_path = ?, updated_at = NOW() WHERE id = ?').run(photoPath, req.params.id);
  req.broadcast('dish_updated', { id: parseInt(req.params.id) }, req.headers['x-client-id']);
  res.json({ photo_path: photoPath });
}));

// DELETE /api/dishes/:id/photo - Remove photo
router.delete('/:id/photo', asyncHandler(async (req, res) => {
  const db = await getDb();
  const dish = await db.prepare('SELECT photo_path FROM dishes WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
  if (!dish) return res.status(404).json({ error: 'Dish not found' });

  if (dish.photo_path) {
    const fs = require('fs');
    const filePath = path.join(UPLOADS_DIR, path.basename(dish.photo_path));
    try { fs.unlinkSync(filePath); } catch {}
  }

  await db.prepare('UPDATE dishes SET photo_path = NULL, updated_at = NOW() WHERE id = ?').run(req.params.id);
  req.broadcast('dish_updated', { id: parseInt(req.params.id) }, req.headers['x-client-id']);
  res.json({ success: true });
}));

// POST /api/dishes/:id/allergens - Manual allergen override
router.post('/:id/allergens', asyncHandler(async (req, res) => {
  const db = await getDb();

  const dish = await db.prepare('SELECT id FROM dishes WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
  if (!dish) return res.status(404).json({ error: 'Dish not found' });

  const { allergen, action } = req.body;

  const VALID_ALLERGENS = ['celery','crustaceans','eggs','fish','gluten','lupin','milk','molluscs','mustard','nuts','peanuts','sesame','soy','sulphites'];

  if (!allergen || !VALID_ALLERGENS.includes(allergen)) {
    return res.status(400).json({ error: 'Invalid allergen. Must be one of the EU 14.' });
  }
  if (action !== 'add' && action !== 'remove') {
    return res.status(400).json({ error: "Action must be 'add' or 'remove'." });
  }

  if (action === 'add') {
    await db.prepare('INSERT INTO dish_allergens (dish_id, allergen, source) VALUES (?, ?, ?) ON CONFLICT (dish_id, allergen) DO UPDATE SET source = EXCLUDED.source').run(req.params.id, allergen, 'manual');
  } else {
    await db.prepare('DELETE FROM dish_allergens WHERE dish_id = ? AND allergen = ?').run(req.params.id, allergen);
  }

  req.broadcast('dish_updated', { id: parseInt(req.params.id) }, req.headers['x-client-id']);
  res.json({ success: true });
}));

// Allergen keywords management
router.get('/allergen-keywords/all', asyncHandler(async (req, res) => {
  res.json(await getAllergenKeywords());
}));

router.post('/allergen-keywords', asyncHandler(async (req, res) => {
  const { keyword, allergen } = req.body;
  if (!keyword || typeof keyword !== 'string' || !keyword.trim()) {
    return res.status(400).json({ error: 'keyword is required' });
  }
  if (!allergen || typeof allergen !== 'string' || !allergen.trim()) {
    return res.status(400).json({ error: 'allergen is required' });
  }
  await addAllergenKeyword(keyword.trim(), allergen.trim());
  res.status(201).json({ success: true });
}));

router.delete('/allergen-keywords/:id', asyncHandler(async (req, res) => {
  const result = await deleteAllergenKeyword(req.params.id);
  if (result.changes === 0) return res.status(404).json({ error: 'Keyword not found' });
  res.json({ success: true });
}));

// --- Helper functions ---

async function saveIngredients(db, dishId, ingredients) {
  if (!ingredients || !ingredients.length) return;

  // Split into section headers and real ingredients, preserving DOM order (sort_order = index)
  const headerItems = [];
  const realItems = [];

  for (let i = 0; i < ingredients.length; i++) {
    const item = ingredients[i];
    if (item.section_header) {
      const label = String(item.section_header).trim();
      if (label) headerItems.push({ label, sort_order: i });
    } else {
      const key = (item.name || '').trim();
      if (key) realItems.push({ ...item, sort_order: i });
    }
  }

  // Save section headers
  if (headerItems.length) {
    for (const h of headerItems) {
      await db.prepare(
        'INSERT INTO dish_section_headers (dish_id, label, sort_order) VALUES (?, ?, ?)'
      ).run(dishId, h.label, h.sort_order);
    }
  }

  // Deduplicate real ingredients by name (case-insensitive).
  // Same name + same unit → sum quantities; different unit → keep first occurrence.
  const seen = new Map();
  for (const ing of realItems) {
    const key = ing.name.trim().toLowerCase();
    if (seen.has(key)) {
      const existing = seen.get(key);
      if (existing.unit === (ing.unit || 'each')) {
        existing.quantity = Math.round(((existing.quantity || 0) + (ing.quantity || 0)) * 1000) / 1000;
      }
      // Different unit: keep first occurrence (preserves its sort_order)
    } else {
      seen.set(key, { ...ing });
    }
  }

  for (const ing of seen.values()) {
    await db.prepare('INSERT INTO ingredients (name) VALUES (?) ON CONFLICT DO NOTHING').run(ing.name);
    const row = await db.prepare('SELECT id FROM ingredients WHERE name = ?').get(ing.name);
    if (row) {
      await db.prepare(`
        INSERT INTO dish_ingredients (dish_id, ingredient_id, quantity, unit, prep_note, sort_order)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        dishId, row.id, ing.quantity || 0, ing.unit || 'each', ing.prep_note || '', ing.sort_order || 0
      );
      if (ing.unit_cost !== undefined) {
        await db.prepare(
          'UPDATE ingredients SET unit_cost = ?, base_unit = ? WHERE id = ?'
        ).run(
          ing.unit_cost !== null ? parseFloat(ing.unit_cost) : null,
          ing.base_unit || ing.unit || 'g',
          row.id
        );
      }
      if (ing.g_per_ml !== undefined) {
        await db.prepare(
          'UPDATE ingredients SET g_per_ml = ? WHERE id = ?'
        ).run(
          ing.g_per_ml !== null && ing.g_per_ml > 0 ? parseFloat(ing.g_per_ml) : null,
          row.id
        );
      }
    }
  }
}

async function saveDishTags(db, dishId, tags) {
  if (!tags || !Array.isArray(tags)) return;

  await db.prepare('DELETE FROM dish_tags WHERE dish_id = ?').run(dishId);

  for (const tagName of tags) {
    const name = tagName.trim();
    if (!name) continue;
    await db.prepare('INSERT INTO tags (name) VALUES (?) ON CONFLICT DO NOTHING').run(name);
    const tag = await db.prepare('SELECT id FROM tags WHERE name = ?').get(name);
    if (tag) {
      await db.prepare('INSERT INTO dish_tags (dish_id, tag_id) VALUES (?, ?) ON CONFLICT (dish_id, tag_id) DO NOTHING').run(dishId, tag.id);
    }
  }
}

async function saveDishComponents(db, dishId, components) {
  if (!components || !Array.isArray(components)) return;

  await db.prepare('DELETE FROM dish_components WHERE dish_id = ?').run(dishId);

  for (let i = 0; i < components.length; i++) {
    const name = (components[i].name || '').trim();
    if (!name) continue;
    await db.prepare('INSERT INTO dish_components (dish_id, name, sort_order) VALUES (?, ?, ?)').run(dishId, name, components[i].sort_order !== undefined ? components[i].sort_order : i);
  }
}

async function saveDishDirections(db, dishId, directions) {
  if (!directions || !Array.isArray(directions)) return;

  await db.prepare('DELETE FROM dish_directions WHERE dish_id = ?').run(dishId);

  for (let i = 0; i < directions.length; i++) {
    const d = directions[i];
    const type = d.type === 'section' ? 'section' : 'step';
    const text = (d.text || '').trim();
    if (!text) continue;
    await db.prepare('INSERT INTO dish_directions (dish_id, type, text, sort_order) VALUES (?, ?, ?, ?)').run(dishId, type, text, d.sort_order !== undefined ? d.sort_order : i);
  }
}

async function saveDishServiceDirections(db, dishId, serviceDirections) {
  if (!serviceDirections || !Array.isArray(serviceDirections)) return;

  await db.prepare('DELETE FROM dish_service_directions WHERE dish_id = ?').run(dishId);

  for (let i = 0; i < serviceDirections.length; i++) {
    const d = serviceDirections[i];
    const type = d.type === 'section' ? 'section' : 'step';
    const text = (d.text || '').trim();
    if (!text) continue;
    await db.prepare('INSERT INTO dish_service_directions (dish_id, type, text, sort_order) VALUES (?, ?, ?, ?)').run(dishId, type, text, d.sort_order !== undefined ? d.sort_order : i);
  }
}

async function saveDishSubstitutions(db, dishId, substitutions) {
  if (!substitutions || !Array.isArray(substitutions)) return;

  await db.prepare('DELETE FROM dish_substitutions WHERE dish_id = ?').run(dishId);

  for (const sub of substitutions) {
    if (!sub.allergen || !sub.original_ingredient || !sub.substitute_ingredient) continue;
    await db.prepare(`
      INSERT INTO dish_substitutions (dish_id, allergen, original_ingredient, substitute_ingredient, substitute_quantity, substitute_unit, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      dishId,
      sub.allergen,
      sub.original_ingredient,
      sub.substitute_ingredient,
      sub.substitute_quantity || null,
      sub.substitute_unit || null,
      sub.notes || ''
    );
  }
}

module.exports = router;
