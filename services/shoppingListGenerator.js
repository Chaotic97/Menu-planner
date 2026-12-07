const { getDb } = require('../db/database');
const { convertUnits, convertWithDensity, normalizeUnit, round2 } = require('./costCalculator');

// "Beef Bourguignon (800 g)" — one entry per dish that uses the ingredient.
function describeUse(use) {
  return `${use.dish} (${round2(use.quantity)}${use.unit ? ' ' + use.unit : ''})`;
}

// g -> kg and ml -> L once a quantity reaches 1000.
function upscaleUnit(item) {
  const norm = normalizeUnit(item.unit);
  if (norm === 'g' && item.total_quantity >= 1000) {
    item.total_quantity = round2(item.total_quantity / 1000);
    item.unit = 'kg';
  } else if (norm === 'ml' && item.total_quantity >= 1000) {
    item.total_quantity = round2(item.total_quantity / 1000);
    item.unit = 'L';
  } else {
    item.total_quantity = round2(item.total_quantity);
  }
}

/**
 * Scale a generated list in place: totals, costs, the per-dish breakdown and
 * any quantities held in units that could not be added to the total.
 */
function scaleShoppingList(result, factor) {
  for (const group of result.groups) {
    for (const item of group.items) {
      item.total_quantity = item.total_quantity * factor;
      upscaleUnit(item);
      if (item.estimated_cost !== null) item.estimated_cost = round2(item.estimated_cost * factor);
      for (const use of item.uses) use.quantity = round2(use.quantity * factor);
      item.used_in = item.uses.map(describeUse);
      if (item.mixed_units) {
        for (const m of item.mixed_units) m.quantity = round2(m.quantity * factor);
      }
    }
  }
  result.total_estimated_cost = round2(result.total_estimated_cost * factor);
  return result;
}

async function generateShoppingList(menuId) {
  const db = await getDb();

  const menu = await db.prepare('SELECT * FROM menus WHERE id = ? AND deleted_at IS NULL').get(menuId);
  if (!menu) return null;

  // Get all dish-ingredients for this menu, multiplied by servings
  const rows = await db.prepare(`
    SELECT
      md.servings,
      di.quantity,
      di.unit,
      i.id AS ingredient_id,
      i.name AS ingredient_name,
      i.unit_cost,
      i.base_unit,
      i.category,
      i.g_per_ml,
      i.in_stock,
      d.name AS dish_name
    FROM menu_dishes md
    JOIN dishes d ON d.id = md.dish_id
    JOIN dish_ingredients di ON di.dish_id = d.id
    JOIN ingredients i ON i.id = di.ingredient_id
    WHERE md.menu_id = ? AND d.deleted_at IS NULL
  `).all(menuId);

  // Aggregate by ingredient
  const aggregated = {};

  for (const row of rows) {
    const adjustedQty = row.quantity * row.servings;
    const key = row.ingredient_id;

    if (!aggregated[key]) {
      aggregated[key] = {
        ingredient_id: row.ingredient_id,
        ingredient: row.ingredient_name,
        category: row.category || 'other',
        unit: row.unit,
        total_quantity: 0,
        unit_cost: row.unit_cost,
        base_unit: row.base_unit,
        g_per_ml: row.g_per_ml,
        in_stock: !!row.in_stock,
        uses: [],
      };
    }

    const entry = aggregated[key];

    // Try to convert to the same unit — use density if available for cross-category
    const targetUnit = entry.unit;
    const converted = entry.g_per_ml
      ? convertWithDensity(adjustedQty, row.unit, targetUnit, entry.g_per_ml)
      : convertUnits(adjustedQty, row.unit, targetUnit);

    if (converted !== null) {
      entry.total_quantity += converted;
    } else {
      // Units incompatible — track separately instead of silently adding
      if (!entry.mixed_units) entry.mixed_units = [];
      entry.mixed_units.push({ quantity: adjustedQty, unit: row.unit, dish: row.dish_name });
    }

    entry.uses.push({ dish: row.dish_name, quantity: adjustedQty, unit: row.unit });
  }

  // Auto-upscale units (g -> kg when >1000, ml -> L when >1000)
  for (const item of Object.values(aggregated)) {
    upscaleUnit(item);
  }

  // Calculate estimated costs
  let totalCost = 0;
  for (const item of Object.values(aggregated)) {
    if (item.unit_cost && item.unit_cost > 0) {
      const qtyInBaseUnit = item.g_per_ml
        ? convertWithDensity(item.total_quantity, item.unit, item.base_unit, item.g_per_ml)
        : convertUnits(item.total_quantity, item.unit, item.base_unit);
      if (qtyInBaseUnit !== null) {
        item.estimated_cost = round2(qtyInBaseUnit * item.unit_cost);
        totalCost += item.estimated_cost;
      } else {
        item.estimated_cost = null;
      }
    } else {
      item.estimated_cost = null;
    }
  }

  // Group by category
  const groups = {};
  for (const item of Object.values(aggregated)) {
    const cat = item.category;
    if (!groups[cat]) groups[cat] = [];
    const entry = {
      ingredient_id: item.ingredient_id,
      ingredient: item.ingredient,
      total_quantity: item.total_quantity,
      unit: item.unit,
      estimated_cost: item.estimated_cost,
      in_stock: item.in_stock,
      uses: item.uses,
      used_in: item.uses.map(describeUse),
    };
    if (item.mixed_units) entry.mixed_units = item.mixed_units;
    groups[cat].push(entry);
  }

  // Sort groups and items
  const sortedGroups = Object.entries(groups)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([category, items]) => ({
      category,
      items: items.sort((a, b) => a.ingredient.localeCompare(b.ingredient)),
    }));

  // Compute total portions the menu produces at current servings
  const portionsRow = await db.prepare(`
    SELECT COALESCE(SUM(md.servings * COALESCE(d.batch_yield, 1)), 0) AS total_portions
    FROM menu_dishes md
    JOIN dishes d ON d.id = md.dish_id AND d.deleted_at IS NULL
    WHERE md.menu_id = ?
  `).get(menuId);

  return {
    menu_id: menuId,
    menu_name: menu.name,
    expected_covers: menu.expected_covers || 0,
    computed_covers: portionsRow.total_portions || 0,
    generated_at: new Date().toISOString(),
    groups: sortedGroups,
    total_estimated_cost: round2(totalCost),
  };
}

module.exports = { generateShoppingList, scaleShoppingList };
