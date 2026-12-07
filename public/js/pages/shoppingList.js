import { getMenus, getShoppingList, getScaledShoppingList, updateIngredient, clearIngredientStock } from '../api.js';
import { escapeHtml } from '../utils/escapeHtml.js';
import { showToast } from '../components/toast.js';
import { openModal, closeModal } from '../components/modal.js';
import { createActionMenu } from '../components/actionMenu.js';
import { printSheet, sheetHead, shoppingTable, shoppingQty } from '../utils/printSheet.js';
import { loadingHTML, emptyStateHTML } from '../utils/loadingState.js';
import { todayStr } from '../utils/dates.js';

const LAST_MENU_KEY = 'sl_last_menu';

// With no menu in the URL: the one you had open last, else the next event,
// else the only menu there is.
function defaultMenuId(menus) {
  let last = null;
  try { last = parseInt(localStorage.getItem(LAST_MENU_KEY)); } catch { /* storage blocked */ }
  if (last && menus.some(m => m.id === last)) return last;
  const today = todayStr();
  const upcoming = menus
    .filter(m => m.event_date && m.event_date >= today)
    .sort((a, b) => a.event_date.localeCompare(b.event_date));
  if (upcoming.length) return upcoming[0].id;
  return menus.length === 1 ? menus[0].id : null;
}

const titleCase = (str) => str.charAt(0).toUpperCase() + str.slice(1);

export async function renderShoppingList(container, menuId) {
  container.innerHTML = loadingHTML('Loading...');

  let menus;
  try {
    menus = await getMenus();
  } catch (err) {
    container.innerHTML = `<div class="error">Failed to load menus: ${escapeHtml(err.message)}</div>`;
    return;
  }

  let activeMenuId = menuId ? parseInt(menuId) : defaultMenuId(menus);
  let shoppingData = null;
  let scaleCovers = '';

  async function loadShoppingList() {
    if (!activeMenuId) {
      shoppingData = null;
      return;
    }
    try {
      if (scaleCovers && parseInt(scaleCovers) > 0) {
        shoppingData = await getScaledShoppingList(activeMenuId, parseInt(scaleCovers));
      } else {
        shoppingData = await getShoppingList(activeMenuId);
      }
    } catch (err) {
      console.warn('Shopping list error:', err);
      showToast('Could not load shopping list', 'error');
      shoppingData = null;
    }
  }

  // Groups holding only what still has to be bought.
  function buyGroups() {
    if (!shoppingData) return [];
    return shoppingData.groups
      .map(g => ({ category: g.category, items: g.items.filter(i => !i.in_stock) }))
      .filter(g => g.items.length);
  }

  function stockedItems() {
    if (!shoppingData) return [];
    return shoppingData.groups
      .flatMap(g => g.items.filter(i => i.in_stock))
      .sort((a, b) => a.ingredient.localeCompare(b.ingredient));
  }

  function buyTotal() {
    let total = 0;
    for (const g of buyGroups()) {
      for (const i of g.items) if (i.estimated_cost !== null) total += i.estimated_cost;
    }
    return total;
  }

  function renderShoppingContent() {
    if (!shoppingData || !shoppingData.groups.length) {
      return emptyStateHTML({
        icon: 'shopping',
        title: 'No ingredients in this menu',
        message: 'Add dishes with ingredients first.',
      });
    }

    const groups = buyGroups();
    const stocked = stockedItems();
    const toBuy = groups.reduce((n, g) => n + g.items.length, 0);
    const total = buyTotal();

    let html = `
      <div class="sl-summary">
        <div class="sl-summary-main">
          <span class="sl-summary-need"><strong>${toBuy}</strong> to buy</span>
          ${stocked.length ? `<span class="sl-summary-have">${stocked.length} in stock</span>
            <button type="button" class="sl-clear-stock" id="sl-clear-stock">Untick all</button>` : ''}
        </div>
        <div class="sl-summary-cost">
          ${total > 0 ? `Est. <strong>$${total.toFixed(2)}</strong>` : 'No costs entered'}
        </div>
      </div>
    `;

    if (!toBuy) {
      html += '<p class="sl-all-done">Everything on this list is in stock.</p>';
    }

    for (const group of groups) {
      html += `<div class="sl-category">
        <h3 class="sl-category-title">${escapeHtml(titleCase(group.category))}
          <span class="sl-category-count">${group.items.length}</span>
        </h3>
        ${group.items.map(renderShoppingItem).join('')}
      </div>`;
    }

    if (stocked.length) {
      html += `<div class="sl-category sl-category--have">
        <h3 class="sl-category-title">In stock
          <span class="sl-category-count">${stocked.length}</span>
        </h3>
        ${stocked.map(renderShoppingItem).join('')}
      </div>`;
    }

    return html;
  }

  function renderShoppingItem(item) {
    return `
      <label class="sl-item${item.in_stock ? ' sl-item--have' : ''}">
        <input type="checkbox" class="sl-check" data-ingredient-id="${item.ingredient_id}" ${item.in_stock ? 'checked' : ''}
          aria-label="${escapeHtml(item.ingredient)} in stock">
        <span class="sl-item-qty">${escapeHtml(shoppingQty(item))}</span>
        <span class="sl-item-main">
          <span class="sl-item-name">${escapeHtml(item.ingredient)}</span>
          <span class="sl-item-detail">${escapeHtml(item.used_in.join(', '))}</span>
        </span>
        ${item.estimated_cost !== null ? `<span class="sl-item-cost">$${item.estimated_cost.toFixed(2)}</span>` : ''}
      </label>
    `;
  }

  function findItem(ingredientId) {
    for (const g of shoppingData?.groups || []) {
      const hit = g.items.find(i => i.ingredient_id === ingredientId);
      if (hit) return hit;
    }
    return null;
  }

  async function toggleStock(ingredientId, inStock) {
    const item = findItem(ingredientId);
    if (!item) return;
    item.in_stock = inStock;
    renderContent();
    try {
      await updateIngredient(ingredientId, { in_stock: inStock });
    } catch (err) {
      item.in_stock = !inStock;
      renderContent();
      showToast(err.message || 'Could not save that tick', 'error');
    }
  }

  async function clearStock() {
    const stocked = stockedItems();
    for (const item of stocked) item.in_stock = false;
    renderContent();
    try {
      await clearIngredientStock();
    } catch (err) {
      for (const item of stocked) item.in_stock = true;
      renderContent();
      showToast(err.message || 'Could not clear the ticks', 'error');
    }
  }

  function openPurchaseOrder() {
    if (!shoppingData) return;

    // Only what is being bought goes on the order.
    const allItems = buyGroups();
    const totalCost = buyTotal();

    const poDate = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
    const html = `
      <div class="po-modal-content">
        <div class="po-header">
          <div class="po-header-row">
            <span class="po-label">PURCHASE ORDER</span>
            <span class="po-date">${poDate}</span>
          </div>
          <div class="po-header-row">
            <span><strong>Menu:</strong> ${escapeHtml(shoppingData.menu_name)}</span>
            ${shoppingData.covers
              ? `<span><strong>Scaled to:</strong> ${shoppingData.covers} covers (${shoppingData.scale_factor}x)</span>`
              : shoppingData.expected_covers
                ? `<span><strong>Covers:</strong> ${shoppingData.expected_covers}</span>`
                : ''}
          </div>
        </div>
        ${allItems.length ? `
          <table class="po-table">
            <thead>
              <tr><th>Ingredient</th><th colspan="2">Qty</th><th>Est. Cost</th><th>Used In</th></tr>
            </thead>
            <tbody>
              ${allItems.map(g => `
                <tr class="po-category-row"><td colspan="5">${escapeHtml(titleCase(g.category))}</td></tr>
                ${g.items.map(item => `
                  <tr>
                    <td>${escapeHtml(item.ingredient)}</td>
                    <td colspan="2">${escapeHtml(shoppingQty(item))}</td>
                    <td>${item.estimated_cost !== null ? '$' + item.estimated_cost.toFixed(2) : '—'}</td>
                    <td class="po-used-in">${escapeHtml(item.used_in.join(', '))}</td>
                  </tr>
                `).join('')}
              `).join('')}
            </tbody>
            <tfoot>
              <tr class="po-total-row">
                <td colspan="3"><strong>Estimated Total</strong></td>
                <td><strong>$${totalCost.toFixed(2)}</strong></td>
                <td></td>
              </tr>
            </tfoot>
          </table>
          <div class="po-footer">
            <div class="po-footer-line">Ordered by: ___________________________</div>
            <div class="po-footer-line">Approved by: ___________________________</div>
            <div class="po-footer-line">Delivery date: ___________________________</div>
          </div>
          <div class="td-form-actions" style="margin-top: 16px;">
            <button class="btn btn-secondary" id="po-print-btn">Print PO</button>
          </div>
        ` : '<p>Nothing to order: everything is in stock.</p>'}
      </div>
    `;

    const overlay = openModal('Purchase Order', html);

    overlay.querySelector('#po-print-btn')?.addEventListener('click', () => {
      closeModal(overlay);
      printSheet({
        title: `Purchase Order - ${shoppingData.menu_name}`,
        body: sheetHead({ kind: 'Purchase Order', title: shoppingData.menu_name, meta: coversMeta() })
          + shoppingTable(allItems, { usedIn: true, total: totalCost })
          + `<div class="ps-sign">
              <div class="ps-sign-line">Ordered by<span></span></div>
              <div class="ps-sign-line">Approved by<span></span></div>
              <div class="ps-sign-line">Delivery date<span></span></div>
            </div>`,
      });
    });
  }

  function coversMeta() {
    const meta = [];
    if (shoppingData.covers) {
      meta.push(`<span class="ps-strong">${shoppingData.covers} covers</span>`, `${shoppingData.scale_factor}&times; scale`);
    } else if (shoppingData.expected_covers) {
      meta.push(`${shoppingData.expected_covers} covers`);
    }
    const stocked = stockedItems().length;
    if (stocked) meta.push(`${stocked} in stock, not listed`);
    return meta;
  }

  // Tick-box list for walking the store room or the market.
  function printShoppingList() {
    if (!shoppingData) return;
    printSheet({
      title: `Shopping List - ${shoppingData.menu_name}`,
      body: sheetHead({ kind: 'Shopping List', title: shoppingData.menu_name, meta: coversMeta() })
        + shoppingTable(buyGroups(), { checks: true, usedIn: true, total: buyTotal() }),
    });
  }

  function renderContent() {
    const listArea = container.querySelector('#sl-list');
    if (!listArea || !activeMenuId) return;
    listArea.innerHTML = renderShoppingContent();
  }

  async function applyCovers(value) {
    scaleCovers = value.trim();
    await loadShoppingList();
    renderContent();
  }

  async function renderPage() {
    await loadShoppingList();

    if (activeMenuId) {
      try { localStorage.setItem(LAST_MENU_KEY, String(activeMenuId)); } catch { /* storage blocked */ }
    }

    // Pre-fill covers on first load if the menu has expected covers set
    if (shoppingData && shoppingData.expected_covers > 0 && !scaleCovers) {
      scaleCovers = String(shoppingData.expected_covers);
    }

    const menuOptions = menus.map(m =>
      `<option value="${m.id}" ${m.id === activeMenuId ? 'selected' : ''}>${escapeHtml(m.name)}</option>`
    ).join('');

    container.innerHTML = `
      <div class="page-header">
        <h1>Shopping List</h1>
        <div class="header-actions">
          <a href="#/orders" class="btn btn-secondary btn-sm">Orders</a>
          ${shoppingData ? '<span id="sl-overflow-menu"></span>' : ''}
        </div>
      </div>

      <div class="sl-controls">
        <div class="sl-controls-left">
          <select id="sl-menu-select" class="input sl-menu-select" aria-label="Menu">
            <option value="">— Choose a menu —</option>
            ${menuOptions}
          </select>
          ${activeMenuId ? `
            <div class="sl-scale-group">
              <label for="sl-scale-covers">Covers</label>
              <input type="number" id="sl-scale-covers" class="input sl-scale-input" inputmode="numeric" placeholder="as built" min="1" value="${escapeHtml(scaleCovers)}">
              ${shoppingData && shoppingData.computed_covers > 0
                ? `<span class="sl-scale-hint">Menu as built makes ${shoppingData.computed_covers} portions</span>`
                : ''}
            </div>
          ` : ''}
        </div>
      </div>

      <div id="sl-list">
        ${activeMenuId ? renderShoppingContent() : emptyStateHTML({
          icon: 'shopping',
          title: menus.length ? 'Choose a menu' : 'No menus yet',
          message: menus.length
            ? 'The list is worked out from the dishes on a menu.'
            : 'Build a menu first, then come back for its shopping list.',
        })}
      </div>
    `;

    // Menu selector
    container.querySelector('#sl-menu-select').addEventListener('change', async (e) => {
      activeMenuId = e.target.value ? parseInt(e.target.value) : null;
      scaleCovers = '';
      await renderPage();
    });

    // Covers: re-scale when the number is committed (blur, Enter or the stepper)
    container.querySelector('#sl-scale-covers')?.addEventListener('change', (e) => applyCovers(e.target.value));

    // Ticks and "Untick all" (delegated: the list re-renders on every change)
    const listArea = container.querySelector('#sl-list');
    listArea.addEventListener('change', (e) => {
      const box = e.target.closest('.sl-check');
      if (box) toggleStock(parseInt(box.dataset.ingredientId), box.checked);
    });
    listArea.addEventListener('click', (e) => {
      if (e.target.closest('#sl-clear-stock')) clearStock();
    });

    // Overflow menu
    const slOverflowSlot = container.querySelector('#sl-overflow-menu');
    if (slOverflowSlot) {
      slOverflowSlot.appendChild(createActionMenu([
        { label: 'Print List', onClick: () => printShoppingList() },
        { label: 'Purchase Order', onClick: () => openPurchaseOrder() },
      ]));
    }
  }

  // Sync — refresh the list when ingredients, dishes or the menu change elsewhere
  const syncEvents = ['sync:ingredient_updated', 'sync:ingredient_created', 'sync:ingredients_stock_cleared', 'sync:menu_updated', 'sync:dish_updated'];
  const syncHandler = async () => {
    await loadShoppingList();
    renderContent();
  };
  for (const evt of syncEvents) {
    window.addEventListener(evt, syncHandler);
  }
  const cleanupOnNav = () => {
    for (const evt of syncEvents) {
      window.removeEventListener(evt, syncHandler);
    }
    window.removeEventListener('hashchange', cleanupOnNav);
  };
  window.addEventListener('hashchange', cleanupOnNav);

  await renderPage();
}
