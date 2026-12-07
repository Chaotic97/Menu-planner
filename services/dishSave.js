// Saving a dish's ingredient list, tags and directions. Shared by the dish
// routes (the dish form) and the Claude connector's create_dish tool, so a
// recipe is stored the same way whichever one wrote it.
//
// Every function takes the db or transaction to write through: inside
// db.transaction() pass the tx, or the rows are invisible until commit.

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

  // Every row is kept as entered. A recipe can list the same ingredient more
  // than once (butter in the sauce, butter to finish), each with its own
  // quantity, unit, prep note and place in the list.
  for (const ing of realItems) {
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

module.exports = { saveIngredients, saveDishTags, saveDishDirections };
