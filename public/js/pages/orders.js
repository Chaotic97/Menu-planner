// Orders: purchase orders Claude builds through the connector (save_order).
// #/orders lists them; #/orders/:id ticks lines off and prints.
import { getOrders, getOrder, updateOrder, updateOrderItem, deleteOrder } from '../api.js';
import { escapeHtml } from '../utils/escapeHtml.js';
import { showToast } from '../components/toast.js';
import { createActionMenu } from '../components/actionMenu.js';
import { printSheet, sheetHead, shoppingTable } from '../utils/printSheet.js';
import { loadingHTML, emptyStateHTML } from '../utils/loadingState.js';
import { parseLocalDate } from '../utils/dates.js';

const money = (n) => (n === null || n === undefined ? '' : `$${Number(n).toFixed(2)}`);

function niceDate(dateStr) {
  if (!dateStr) return '';
  const d = parseLocalDate(dateStr);
  return d ? d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }) : dateStr;
}

/** "1.1 kg" or "" */
function lineQty(item) {
  if (item.quantity === null || item.quantity === undefined) return '';
  return `${Number(item.quantity)} ${item.unit || ''}`.trim();
}

/** "2 × 5 kg box" or "" */
function linePacks(item) {
  if (!item.packs && !item.pack_label) return '';
  if (!item.packs) return item.pack_label;
  return `${Number(item.packs)} × ${item.pack_label || 'pack'}`;
}

/** Lines grouped by supplier, in the order Claude saved them. */
function bySupplier(items) {
  const groups = new Map();
  for (const item of items) {
    const key = item.supplier || '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return [...groups.entries()].map(([supplier, list]) => ({ supplier, items: list }));
}

function syncCleanup(events, handler) {
  for (const evt of events) window.addEventListener(evt, handler);
  const cleanup = () => {
    for (const evt of events) window.removeEventListener(evt, handler);
    window.removeEventListener('hashchange', cleanup);
  };
  window.addEventListener('hashchange', cleanup);
}

const HOW_TO = 'Orders are worked out by Claude. In Claude, use the PlateStack connector\'s <strong>Build an order</strong> prompt, or ask e.g. "build Friday\'s order for the bistro menu at 80 covers".';

export async function renderOrders(container) {
  let showDone = false;
  container.innerHTML = loadingHTML('Loading orders...');

  async function render() {
    let orders;
    try {
      orders = await getOrders(showDone);
    } catch (err) {
      console.warn('Load orders failed:', err);
      container.innerHTML = '<div class="error">Could not load orders. Please try again.</div>';
      return;
    }

    container.innerHTML = `
      <div class="page-header">
        <h1>Orders</h1>
        <div class="header-actions">
          <a href="#/shopping" class="btn btn-secondary btn-sm">Shopping list</a>
        </div>
      </div>
      <div class="or-controls">
        <label class="or-show-done"><input type="checkbox" id="or-show-done" ${showDone ? 'checked' : ''}> Show finished orders</label>
      </div>
      ${orders.length ? `
        <ul class="or-list">
          ${orders.map(o => `
            <li class="or-card${o.status === 'done' ? ' or-card--done' : ''}">
              <a href="#/orders/${o.id}" class="or-card-link">
                <span class="or-card-name">${escapeHtml(o.name)}</span>
                <span class="or-card-meta">
                  ${o.for_date ? `<span>${escapeHtml(niceDate(o.for_date))}</span>` : ''}
                  <span>${o.status === 'done' ? 'Finished' : `${o.to_buy_count} of ${o.line_count} to buy`}</span>
                  ${o.est_cost ? `<span>${escapeHtml(money(o.est_cost))}</span>` : ''}
                </span>
              </a>
            </li>`).join('')}
        </ul>
        <p class="or-howto">${HOW_TO}</p>
      ` : emptyStateHTML({
        icon: 'shopping',
        title: showDone ? 'No orders yet' : 'No open orders',
        message: 'Ask Claude to build one from your menus.',
      }) + `<p class="or-howto">${HOW_TO}</p>`}
    `;

    container.querySelector('#or-show-done').addEventListener('change', (e) => {
      showDone = e.target.checked;
      render();
    });
  }

  await render();
  syncCleanup(['sync:order_created', 'sync:order_updated', 'sync:order_deleted'], () => render());
}

export async function renderOrder(container, orderId) {
  let order = null;
  container.innerHTML = loadingHTML('Loading order...');

  async function load() {
    try {
      order = await getOrder(orderId);
    } catch (err) {
      console.warn('Load order failed:', err);
      container.innerHTML = `
        <div class="page-header"><h1>Order</h1></div>
        <div class="error">This order could not be found. It may have been deleted.</div>
        <p><a href="#/orders">All orders</a></p>`;
      return false;
    }
    return true;
  }

  function printOrder() {
    const groups = bySupplier(order.items.filter(i => i.status !== 'have')).map(g => ({
      category: g.supplier || 'No supplier',
      items: g.items.map(i => ({
        ingredient: i.name,
        total_quantity: i.quantity === null ? '' : Number(i.quantity),
        unit: i.unit,
        estimated_cost: i.est_cost,
        used_in: [linePacks(i), i.status === 'ordered' ? 'ordered' : '', i.note].filter(Boolean),
      })),
    }));
    const total = order.items.filter(i => i.status !== 'have').reduce((s, i) => s + (i.est_cost || 0), 0);
    printSheet({
      title: order.name,
      body: sheetHead({
        kind: 'Order',
        title: order.name,
        meta: [order.for_date ? escapeHtml(niceDate(order.for_date)) : '', order.notes ? escapeHtml(order.notes) : ''],
      }) + shoppingTable(groups, { checks: true, usedIn: true, usedInLabel: 'Packs / note', total: total || null }),
    });
  }

  async function setStatus(item, status) {
    const prev = item.status;
    item.status = status;
    render();
    try {
      await updateOrderItem(order.id, item.id, status);
    } catch (err) {
      console.warn('Update order line failed:', err);
      item.status = prev;
      render();
      showToast('Could not update that line. Please try again.', 'error');
    }
  }

  function render() {
    const left = order.items.filter(i => i.status === 'to_buy');
    const ordered = order.items.filter(i => i.status === 'ordered');
    const have = order.items.filter(i => i.status === 'have');
    const open = order.items.filter(i => i.status !== 'have');
    const openCost = open.reduce((s, i) => s + (i.est_cost || 0), 0);

    const row = (item) => {
      const qty = lineQty(item);
      const packs = linePacks(item);
      const detail = [packs, item.note].filter(Boolean).join(' · ');
      return `
        <div class="sl-item or-item${item.status === 'have' ? ' sl-item--have' : ''}${item.status === 'ordered' ? ' or-item--ordered' : ''}" data-item-id="${item.id}">
          <input type="checkbox" class="sl-check or-check" data-item-id="${item.id}" ${item.status === 'have' ? 'checked' : ''}
            aria-label="Got ${escapeHtml(item.name)}">
          <span class="sl-item-qty">${escapeHtml(qty)}</span>
          <span class="sl-item-main">
            <span class="sl-item-name">${escapeHtml(item.name)}</span>
            ${detail ? `<span class="sl-item-detail">${escapeHtml(detail)}</span>` : ''}
          </span>
          <span class="or-item-end">
            ${item.est_cost !== null && item.est_cost !== undefined ? `<span class="sl-item-cost">${escapeHtml(money(item.est_cost))}</span>` : ''}
            ${item.status !== 'have' ? `<button type="button" class="or-ordered-btn${item.status === 'ordered' ? ' active' : ''}" data-item-id="${item.id}"
              aria-pressed="${item.status === 'ordered'}">${item.status === 'ordered' ? 'Ordered' : 'Mark ordered'}</button>` : ''}
          </span>
        </div>`;
    };

    const meta = [
      order.for_date ? `For ${escapeHtml(niceDate(order.for_date))}` : '',
      order.status === 'done' ? 'Finished' : `${left.length} to buy${ordered.length ? ` · ${ordered.length} ordered` : ''}${have.length ? ` · ${have.length} got` : ''}`,
      openCost ? `${escapeHtml(money(openCost))} still to spend` : '',
    ].filter(Boolean);

    container.innerHTML = `
      <div class="page-header">
        <div>
          <a href="#/orders" class="or-back">All orders</a>
          <h1 class="or-title">${escapeHtml(order.name)}</h1>
        </div>
        <div class="header-actions">
          <button type="button" class="btn btn-primary btn-sm" id="or-print">Print</button>
          <span id="or-overflow"></span>
        </div>
      </div>
      <div class="or-meta">${meta.map(m => `<span>${m}</span>`).join('')}</div>
      ${order.notes ? `<p class="or-notes">${escapeHtml(order.notes)}</p>` : ''}

      ${!order.items.length ? '<p class="or-howto">This order has no lines.</p>' : ''}
      ${bySupplier(open).map(g => `
        <div class="sl-category">
          <h3 class="sl-category-title">${escapeHtml(g.supplier || 'No supplier')}
            <span class="sl-category-count">${g.items.length}</span>
          </h3>
          ${g.items.map(row).join('')}
        </div>`).join('')}
      ${have.length ? `
        <div class="sl-category sl-category--have">
          <h3 class="sl-category-title">Got it <span class="sl-category-count">${have.length}</span></h3>
          ${have.map(row).join('')}
        </div>` : ''}
    `;

    container.querySelector('#or-print').addEventListener('click', printOrder);
    container.querySelector('#or-overflow').appendChild(createActionMenu([
      order.status === 'done'
        ? { label: 'Reopen order', onClick: () => setOrderStatus('open') }
        : { label: 'Mark order finished', onClick: () => setOrderStatus('done') },
      { label: 'Delete order', danger: true, onClick: () => removeOrder() },
    ]));

    container.querySelectorAll('.or-check').forEach(box => {
      box.addEventListener('change', () => {
        const item = order.items.find(i => String(i.id) === box.dataset.itemId);
        if (item) setStatus(item, box.checked ? 'have' : 'to_buy');
      });
    });
    container.querySelectorAll('.or-ordered-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const item = order.items.find(i => String(i.id) === btn.dataset.itemId);
        if (item) setStatus(item, item.status === 'ordered' ? 'to_buy' : 'ordered');
      });
    });
  }

  async function setOrderStatus(status) {
    try {
      await updateOrder(order.id, { status });
      order.status = status;
      render();
      showToast(status === 'done' ? 'Order finished' : 'Order reopened', 'success');
    } catch (err) {
      console.warn('Update order failed:', err);
      showToast('Could not update the order. Please try again.', 'error');
    }
  }

  async function removeOrder() {
    if (!window.confirm(`Delete the order "${order.name}"?`)) return;
    try {
      await deleteOrder(order.id);
      showToast('Order deleted', 'success');
      window.location.hash = '#/orders';
    } catch (err) {
      console.warn('Delete order failed:', err);
      showToast('Could not delete the order. Please try again.', 'error');
    }
  }

  if (!(await load())) return;
  render();

  syncCleanup(['sync:order_updated', 'sync:order_deleted'], async (e) => {
    if (e.detail && String(e.detail.id) !== String(orderId)) return;
    if (e.type === 'sync:order_deleted') {
      showToast('This order was deleted', 'warning');
      window.location.hash = '#/orders';
      return;
    }
    if (await load()) render();
  });
}
