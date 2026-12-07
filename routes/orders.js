// Purchase orders. Claude builds them through the connector (save_order);
// the app lists them, ticks lines off and prints them.
const express = require('express');
const { getDb } = require('../db/database');
const asyncHandler = require('../middleware/asyncHandler');

const router = express.Router();

const ORDER_STATUSES = ['open', 'done'];
const ITEM_STATUSES = ['to_buy', 'ordered', 'have'];

// GET /api/orders?include_done=1
router.get('/', asyncHandler(async (req, res) => {
  const db = await getDb();
  const includeDone = req.query.include_done === '1' || req.query.include_done === 'true';
  const rows = await db.prepare(`
    SELECT o.id, o.name, o.for_date, o.status, o.created_at, o.updated_at,
      COUNT(i.id)::int AS line_count,
      COUNT(i.id) FILTER (WHERE i.status = 'to_buy')::int AS to_buy_count,
      SUM(i.est_cost) AS est_cost
    FROM purchase_orders o LEFT JOIN purchase_order_items i ON i.order_id = o.id
    ${includeDone ? '' : "WHERE o.status = 'open'"}
    GROUP BY o.id ORDER BY o.status, o.created_at DESC LIMIT 100`).all();
  res.json(rows.map(r => ({ ...r, est_cost: r.est_cost === null ? null : Number(r.est_cost) })));
}));

// GET /api/orders/:id
router.get('/:id', asyncHandler(async (req, res) => {
  const db = await getDb();
  const order = await db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  const items = await db.prepare('SELECT * FROM purchase_order_items WHERE order_id = ? ORDER BY sort_order, id').all(order.id);
  res.json({ ...order, items });
}));

// PATCH /api/orders/:id  { name?, status? }
router.patch('/:id', asyncHandler(async (req, res) => {
  const { name, status } = req.body;
  if (name !== undefined && (typeof name !== 'string' || !name.trim())) {
    return res.status(400).json({ error: 'Name cannot be empty' });
  }
  if (status !== undefined && !ORDER_STATUSES.includes(status)) {
    return res.status(400).json({ error: `Status must be one of: ${ORDER_STATUSES.join(', ')}` });
  }
  if (name === undefined && status === undefined) return res.status(400).json({ error: 'Nothing to update' });

  const db = await getDb();
  const result = await db.prepare(
    'UPDATE purchase_orders SET name = COALESCE(?, name), status = COALESCE(?, status), updated_at = NOW() WHERE id = ?'
  ).run(name !== undefined ? name.trim() : null, status || null, req.params.id);
  if (result.changes === 0) return res.status(404).json({ error: 'Order not found' });

  const id = parseInt(req.params.id, 10);
  req.broadcast('order_updated', { id }, req.headers['x-client-id']);
  res.json({ success: true });
}));

// PATCH /api/orders/:id/items/:itemId  { status }
router.patch('/:id/items/:itemId', asyncHandler(async (req, res) => {
  const { status } = req.body;
  if (!ITEM_STATUSES.includes(status)) {
    return res.status(400).json({ error: `Status must be one of: ${ITEM_STATUSES.join(', ')}` });
  }
  const db = await getDb();
  const result = await db.prepare('UPDATE purchase_order_items SET status = ? WHERE id = ? AND order_id = ?')
    .run(status, req.params.itemId, req.params.id);
  if (result.changes === 0) return res.status(404).json({ error: 'Order line not found' });
  await db.prepare('UPDATE purchase_orders SET updated_at = NOW() WHERE id = ?').run(req.params.id);

  const id = parseInt(req.params.id, 10);
  req.broadcast('order_updated', { id, item_id: parseInt(req.params.itemId, 10), status }, req.headers['x-client-id']);
  res.json({ success: true });
}));

// DELETE /api/orders/:id
router.delete('/:id', asyncHandler(async (req, res) => {
  const db = await getDb();
  const result = await db.prepare('DELETE FROM purchase_orders WHERE id = ?').run(req.params.id);
  if (result.changes === 0) return res.status(404).json({ error: 'Order not found' });
  req.broadcast('order_deleted', { id: parseInt(req.params.id, 10) }, req.headers['x-client-id']);
  res.json({ success: true });
}));

module.exports = router;
