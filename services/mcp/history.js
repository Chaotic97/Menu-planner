/**
 * Undo history for changes made through the Claude connector.
 * Saves entity state before a tool changes it; undo_change restores it.
 * Rows live in the ai_history table and are purged after 24 hours.
 */

const { getDb } = require('../../db/database');

/**
 * Save a snapshot of entity state before mutation.
 * @param {string} entityType - 'dish', 'menu', 'task', 'service_note',
 *   'ingredients' (prices / stock of several ingredients: { rows: [{ id, unit_cost, base_unit, in_stock }] }),
 *   'ingredient_allergens' ({ allergens: [{ allergen, source }] } for entityId),
 *   'ingredient_allergens_many' ({ rows: [{ id, allergens: [{ allergen, source }], checked_at }] }),
 *   'ingredient_fields' ({ rows: [{ id, fields: { supplier, pack_size, ... } }] }),
 *   'prep_list' ({ deleted: [task rows], created: [task ids] }),
 *   'purchase_order' ({ order, items } for update / delete)
 * @param {number} entityId - the entity's primary key
 * @param {string} actionType - 'create', 'update', 'delete'
 * @param {Object|null} previousData - full entity data before the change (null for creates)
 * @returns {number} history ID for undo reference
 */
async function saveSnapshot(entityType, entityId, actionType, previousData) {
  const db = await getDb();
  const result = await db.prepare(
    'INSERT INTO ai_history (entity_type, entity_id, action_type, previous_data) VALUES (?, ?, ?, ?)'
  ).run(entityType, entityId, actionType, previousData ? JSON.stringify(previousData) : null);
  return result.lastInsertRowid;
}

/**
 * Get a snapshot by ID
 */
async function getSnapshot(historyId) {
  const db = await getDb();
  const row = await db.prepare('SELECT * FROM ai_history WHERE id = ?').get(historyId);
  if (!row) return null;
  if (row.previous_data) {
    row.previous_data = JSON.parse(row.previous_data);
  }
  return row;
}

/**
 * Restore from a snapshot (undo an AI action).
 * Returns { success, message }
 */
async function restoreSnapshot(historyId, broadcast) {
  const db = await getDb();
  const snapshot = await getSnapshot(historyId);
  if (!snapshot) {
    return { success: false, message: 'Undo history not found' };
  }

  const { entity_type, entity_id, action_type, previous_data } = snapshot;

  if (action_type === 'create') {
    // Undo a create = delete the entity
    if (entity_type === 'dish') {
      await db.prepare("UPDATE dishes SET deleted_at = NOW() WHERE id = ?").run(entity_id);
      if (broadcast) broadcast('dish_deleted', { id: entity_id });
    } else if (entity_type === 'menu') {
      await db.prepare("UPDATE menus SET deleted_at = NOW() WHERE id = ?").run(entity_id);
      if (broadcast) broadcast('menu_deleted', { id: entity_id });
    } else if (entity_type === 'task') {
      await db.prepare('DELETE FROM tasks WHERE id = ?').run(entity_id);
      if (broadcast) broadcast('task_deleted', { id: entity_id });
    } else if (entity_type === 'service_note') {
      await db.prepare('DELETE FROM service_notes WHERE id = ?').run(entity_id);
      if (broadcast) broadcast('service_note_deleted', { id: entity_id });
    } else if (entity_type === 'purchase_order') {
      await db.prepare('DELETE FROM purchase_orders WHERE id = ?').run(entity_id);
      if (broadcast) broadcast('order_deleted', { id: entity_id });
      return { success: true, message: 'Undone: order removed' };
    }
    return { success: true, message: `Undone: ${entity_type} removed` };
  }

  if (action_type === 'delete' && previous_data) {
    // Undo a delete = restore the entity from snapshot
    if (entity_type === 'dish') {
      await db.prepare('UPDATE dishes SET deleted_at = NULL WHERE id = ?').run(entity_id);
      if (broadcast) broadcast('dish_created', { id: entity_id });
    } else if (entity_type === 'menu') {
      await db.prepare('UPDATE menus SET deleted_at = NULL WHERE id = ?').run(entity_id);
      if (broadcast) broadcast('menu_created', { id: entity_id });
    } else if (entity_type === 'purchase_order') {
      await db.transaction(tx => restoreOrder(tx, previous_data));
      if (broadcast) broadcast('order_created', { id: entity_id });
      return { success: true, message: `Undone: order "${previous_data.order.name}" restored` };
    } else if (entity_type === 'task') {
      // Task was hard-deleted, re-insert from snapshot
      await db.prepare(
        'INSERT INTO tasks (id, menu_id, source_dish_id, type, title, description, priority, due_date, due_time, completed, completed_at, source, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(
        previous_data.id, previous_data.menu_id || null, previous_data.source_dish_id || null,
        previous_data.type || 'custom', previous_data.title, previous_data.description || '',
        previous_data.priority || 'medium', previous_data.due_date || null, previous_data.due_time || null,
        previous_data.completed || 0, previous_data.completed_at || null,
        previous_data.source || 'manual', previous_data.sort_order || 0
      );
      if (broadcast) broadcast('task_created', { id: entity_id });
    } else if (entity_type === 'service_note') {
      await db.prepare(
        'INSERT INTO service_notes (id, date, shift, title, content) VALUES (?, ?, ?, ?, ?)'
      ).run(
        previous_data.id, previous_data.date, previous_data.shift || 'all',
        previous_data.title, previous_data.content || ''
      );
      if (broadcast) broadcast('service_note_created', { id: entity_id });
    }
    return { success: true, message: `Undone: ${entity_type} restored` };
  }

  if (action_type === 'update' && previous_data) {
    // Undo an update = restore previous data
    if (entity_type === 'dish') {
      await restoreDish(entity_id, previous_data);
      if (broadcast) broadcast('dish_updated', { id: entity_id });
    } else if (entity_type === 'menu') {
      await restoreMenu(entity_id, previous_data);
      if (broadcast) broadcast('menu_updated', { id: entity_id });
    } else if (entity_type === 'task') {
      await restoreTask(entity_id, previous_data);
      if (broadcast) broadcast('task_updated', { id: entity_id });
    } else if (entity_type === 'ingredients') {
      for (const row of previous_data.rows || []) {
        await db.prepare('UPDATE ingredients SET unit_cost = ?, base_unit = ?, in_stock = ? WHERE id = ?')
          .run(row.unit_cost, row.base_unit, row.in_stock, row.id);
        if (broadcast) broadcast('ingredient_updated', { id: row.id });
      }
      return { success: true, message: `Undone: ${(previous_data.rows || []).length} ingredient(s) restored` };
    } else if (entity_type === 'ingredient_allergens') {
      await db.transaction(async (tx) => {
        await tx.prepare('DELETE FROM ingredient_allergens WHERE ingredient_id = ?').run(entity_id);
        for (const a of previous_data.allergens || []) {
          await tx.prepare('INSERT INTO ingredient_allergens (ingredient_id, allergen, source) VALUES (?, ?, ?)').run(entity_id, a.allergen, a.source);
        }
        const dishes = await tx.prepare('SELECT DISTINCT dish_id FROM dish_ingredients WHERE ingredient_id = ?').all(entity_id);
        for (const d of dishes) await refreshDishAllergenRows(tx, d.dish_id);
      });
      if (broadcast) broadcast('ingredient_updated', { id: entity_id });
      return { success: true, message: 'Undone: ingredient allergens restored' };
    } else if (entity_type === 'purchase_order') {
      await db.transaction(async (tx) => {
        await tx.prepare('DELETE FROM purchase_orders WHERE id = ?').run(entity_id);
        await restoreOrder(tx, previous_data);
      });
      if (broadcast) broadcast('order_updated', { id: entity_id });
      return { success: true, message: `Undone: order "${previous_data.order.name}" restored` };
    } else if (entity_type === 'prep_list') {
      await db.transaction(async (tx) => {
        const created = previous_data.created || [];
        if (created.length) await tx.prepare(`DELETE FROM tasks WHERE id IN (${created.map(() => '?').join(',')})`).run(...created);
        for (const row of previous_data.deleted || []) await insertRow(tx, 'tasks', row);
      });
      if (broadcast) broadcast('tasks_generated', { menu_id: entity_id || null });
      return { success: true, message: `Undone: prep list removed${(previous_data.deleted || []).length ? ' and the earlier tasks restored' : ''}` };
    } else if (entity_type === 'ingredient_fields') {
      const rows = previous_data.rows || [];
      await db.transaction(async (tx) => {
        for (const row of rows) {
          const cols = Object.keys(row.fields || {}).filter(c => INGREDIENT_FIELDS.includes(c));
          if (cols.length) {
            await tx.prepare(`UPDATE ingredients SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map(c => row.fields[c]), row.id);
          }
        }
      });
      if (broadcast) for (const row of rows) broadcast('ingredient_updated', { id: row.id });
      return { success: true, message: `Undone: ${rows.length} ingredient(s) restored` };
    } else if (entity_type === 'ingredient_allergens_many') {
      const rows = previous_data.rows || [];
      await db.transaction(async (tx) => {
        for (const row of rows) {
          await tx.prepare('DELETE FROM ingredient_allergens WHERE ingredient_id = ?').run(row.id);
          for (const a of row.allergens || []) {
            await tx.prepare('INSERT INTO ingredient_allergens (ingredient_id, allergen, source) VALUES (?, ?, ?)').run(row.id, a.allergen, a.source);
          }
          await tx.prepare('UPDATE ingredients SET allergens_checked_at = ? WHERE id = ?').run(row.checked_at || null, row.id);
        }
        const ids = rows.map(r => r.id);
        if (ids.length) {
          const dishes = await tx.prepare(
            `SELECT DISTINCT dish_id FROM dish_ingredients WHERE ingredient_id IN (${ids.map(() => '?').join(',')})`
          ).all(...ids);
          for (const d of dishes) await refreshDishAllergenRows(tx, d.dish_id);
        }
      });
      if (broadcast) for (const row of rows) broadcast('ingredient_updated', { id: row.id });
      return { success: true, message: `Undone: allergens of ${rows.length} ingredient(s) restored` };
    }
    return { success: true, message: `Undone: ${entity_type} restored to previous state` };
  }

  return { success: false, message: 'Cannot undo this action' };
}

/**
 * Restore a dish to previous state (all saved fields + directions)
 */
async function restoreDish(dishId, data) {
  const db = await getDb();

  // Restore all snapshotted fields
  if (data.name !== undefined) {
    await db.prepare(
      'UPDATE dishes SET name = ?, description = ?, category = ?, chefs_notes = ?, suggested_price = ?, batch_yield = ?, is_favorite = ? WHERE id = ?'
    ).run(
      data.name, data.description || '', data.category || '', data.chefs_notes || '',
      data.suggested_price ?? null, data.batch_yield ?? 1, data.is_favorite ?? 0, dishId
    );
  }

  // Restore the ingredient list (rows and section headers) if present
  if (data.ingredients) {
    await db.transaction(async (tx) => {
      await tx.prepare('DELETE FROM dish_ingredients WHERE dish_id = ?').run(dishId);
      await tx.prepare('DELETE FROM dish_section_headers WHERE dish_id = ?').run(dishId);
      for (const r of data.ingredients) {
        if (r.section) {
          await tx.prepare('INSERT INTO dish_section_headers (dish_id, label, sort_order) VALUES (?, ?, ?)').run(dishId, r.section, r.sort_order);
        } else {
          await tx.prepare('INSERT INTO dish_ingredients (dish_id, ingredient_id, quantity, unit, prep_note, sort_order) VALUES (?, ?, ?, ?, ?, ?)')
            .run(dishId, r.ingredient_id, r.quantity, r.unit, r.prep_note || '', r.sort_order);
        }
      }
      const { updateDishAllergens } = require('../allergenDetector');
      await updateDishAllergens(dishId, tx);
    });
  }

  // Restore directions if present
  if (data.directions) {
    await db.prepare('DELETE FROM dish_directions WHERE dish_id = ?').run(dishId);
    for (const dir of data.directions) {
      await db.prepare('INSERT INTO dish_directions (dish_id, type, text, sort_order) VALUES (?, ?, ?, ?)')
        .run(dishId, dir.type, dir.text, dir.sort_order);
    }
  }
}

/**
 * Restore a menu to previous state (all saved fields)
 */
async function restoreMenu(menuId, data) {
  const db = await getDb();
  if (data.name !== undefined) {
    await db.prepare(
      'UPDATE menus SET name = ?, description = ?, sell_price = ?, expected_covers = ?, guest_allergies = ?, menu_type = ?, event_date = ? WHERE id = ?'
    ).run(
      data.name, data.description || '', data.sell_price ?? null,
      data.expected_covers ?? null, data.guest_allergies || '',
      data.menu_type || 'event', data.event_date || null, menuId
    );
  }
}

/**
 * Restore a task to previous state
 */
async function restoreTask(taskId, data) {
  const db = await getDb();
  if (data.title !== undefined) {
    await db.prepare(
      'UPDATE tasks SET title = ?, description = ?, priority = ?, due_date = ?, due_time = ? WHERE id = ?'
    ).run(data.title, data.description || '', data.priority || 'medium', data.due_date || null, data.due_time || null, taskId);
  }
}

/**
 * Rebuild a dish's auto allergen rows from its ingredients' allergens
 * (without re-running keyword detection, which would undo manual changes).
 */
async function refreshDishAllergenRows(tx, dishId) {
  const rows = await tx.prepare(`
    SELECT DISTINCT ia.allergen FROM dish_ingredients di
    JOIN ingredient_allergens ia ON ia.ingredient_id = di.ingredient_id
    WHERE di.dish_id = ?`).all(dishId);
  await tx.prepare("DELETE FROM dish_allergens WHERE dish_id = ? AND source = 'auto'").run(dishId);
  for (const r of rows) {
    await tx.prepare("INSERT INTO dish_allergens (dish_id, allergen, source) VALUES (?, ?, 'auto') ON CONFLICT DO NOTHING").run(dishId, r.allergen);
  }
}

// Ingredient columns an 'ingredient_fields' snapshot may restore.
const INGREDIENT_FIELDS = ['supplier', 'pack_size', 'pack_unit', 'on_hand_qty', 'on_hand_unit', 'on_hand_at'];

/** Re-insert a row exactly as it was saved (column names come from our own snapshot). */
async function insertRow(tx, table, row) {
  const cols = Object.keys(row).filter(c => /^[a-z_]+$/.test(c));
  await tx.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
    .run(...cols.map(c => row[c]));
}

/** Put back an order and its lines from a { order, items } snapshot. */
async function restoreOrder(tx, data) {
  await insertRow(tx, 'purchase_orders', data.order);
  for (const item of data.items || []) await insertRow(tx, 'purchase_order_items', item);
}

/**
 * Clean up old snapshots (> 24 hours)
 */
async function cleanupOldSnapshots() {
  const db = await getDb();
  const result = await db.prepare(
    "DELETE FROM ai_history WHERE created_at < NOW() - INTERVAL '1 day'"
  ).run();
  return result.changes;
}

module.exports = {
  saveSnapshot,
  getSnapshot,
  restoreSnapshot,
  cleanupOldSnapshots,
  refreshDishAllergenRows,
};
