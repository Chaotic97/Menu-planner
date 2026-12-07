import { getIngredients, updateIngredient, updateIngredientAllergen } from '../api.js';
import { escapeHtml } from '../utils/escapeHtml.js';
import { showToast } from '../components/toast.js';
import { openModal, closeModal } from '../components/modal.js';
import { ALLERGEN_LIST, capitalize } from '../data/allergens.js';
import { INGREDIENT_CATEGORIES } from '../data/units.js';
import { loadingHTML, emptyStateHTML } from '../utils/loadingState.js';
import { renderAllergenBadges } from '../components/allergenBadges.js';

const PACK_UNITS = ['', 'g', 'kg', 'ml', 'L', 'each'];

// Costs are stored per base unit (per g, per ml). Nobody buys beef by the
// gram, so they are shown and typed per kg / per L and converted on save.
function priceUnit(baseUnit) {
  const unit = (baseUnit || 'g').trim();
  const lower = unit.toLowerCase();
  if (lower === 'g') return { unit: 'kg', factor: 1000 };
  if (lower === 'ml') return { unit: 'L', factor: 1000 };
  return { unit, factor: 1 };
}

// Stored cost -> the number shown in the box ('' when there is none).
function shownCost(ing) {
  if (!ing.unit_cost) return '';
  return String(Number((ing.unit_cost * priceUnit(ing.base_unit).factor).toFixed(4)));
}

// Typed number -> stored cost, or null if it is not a valid amount.
function storedCost(text, baseUnit) {
  const trimmed = String(text).trim();
  if (trimmed === '') return 0;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) return null;
  return value / priceUnit(baseUnit).factor;
}

export async function renderIngredientList(container) {
  let ingredients = [];
  let searchQuery = '';
  let sortField = 'name';
  let sortDir = 'asc';
  // 'uncosted' when arriving from a dish's "Add costs" link
  let filter = sessionStorage.getItem('il_filter') === 'uncosted' ? 'uncosted' : 'all';
  sessionStorage.removeItem('il_filter');

  container.innerHTML = loadingHTML('Loading...');

  async function load() {
    try {
      ingredients = await getIngredients(searchQuery || undefined, { include_usage: true });
    } catch (err) {
      console.warn('Load ingredients failed:', err);
      container.innerHTML = '<div class="error">Could not load ingredients. Please try again.</div>';
      return;
    }
    render();
  }

  function sorted(list) {
    const dir = sortDir === 'asc' ? 1 : -1;
    return [...list].sort((a, b) => {
      let va = a[sortField];
      let vb = b[sortField];
      if (typeof va === 'string') va = va.toLowerCase();
      if (typeof vb === 'string') vb = vb.toLowerCase();
      if (va < vb) return -1 * dir;
      if (va > vb) return 1 * dir;
      return 0;
    });
  }

  function sortIcon(field) {
    if (sortField !== field) return '';
    return sortDir === 'asc' ? ' &#9650;' : ' &#9660;';
  }

  const needsCost = (ing) => !ing.unit_cost;
  // Allergens Claude suggested that the chef has not confirmed yet
  const needsAllergenCheck = (ing) => (ing.allergens || []).some(a => a.source === 'ai');

  function summaryText() {
    const total = ingredients.length;
    const missing = ingredients.filter(needsCost).length;
    return `${total} ingredient${total !== 1 ? 's' : ''}${missing ? ` · ${missing} without a cost` : ''}`;
  }

  function render() {
    const visible = filter === 'uncosted' ? ingredients.filter(needsCost)
      : filter === 'allergens' ? ingredients.filter(needsAllergenCheck)
        : ingredients;
    const sortedList = sorted(visible);
    const missing = ingredients.filter(needsCost).length;
    const toCheck = ingredients.filter(needsAllergenCheck).length;

    container.innerHTML = `
      <div class="page-header">
        <h1>Ingredients</h1>
      </div>

      <div class="il-controls">
        <div class="il-search-wrap">
          <input type="search" class="input il-search" id="il-search" inputmode="search" placeholder="Search ingredients..." value="${escapeHtml(searchQuery)}">
        </div>
        <div class="il-filter" role="group" aria-label="Show">
          <button type="button" class="il-filter-btn${filter === 'all' ? ' active' : ''}" data-filter="all" aria-pressed="${filter === 'all'}">All</button>
          <button type="button" class="il-filter-btn${filter === 'uncosted' ? ' active' : ''}" data-filter="uncosted" aria-pressed="${filter === 'uncosted'}">Needs cost<span class="il-filter-count" id="il-missing-count">${missing || ''}</span></button>
          ${toCheck || filter === 'allergens' ? `<button type="button" class="il-filter-btn${filter === 'allergens' ? ' active' : ''}" data-filter="allergens" aria-pressed="${filter === 'allergens'}">Check allergens<span class="il-filter-count">${toCheck || ''}</span></button>` : ''}
        </div>
        <div class="il-summary" id="il-summary">${summaryText()}</div>
      </div>

      ${sortedList.length === 0 ? emptyStateHTML({
        icon: 'ingredients',
        title: filter === 'uncosted' && ingredients.length
          ? 'Every ingredient has a cost'
          : filter === 'allergens' && ingredients.length ? 'No allergens left to check'
            : searchQuery ? 'No ingredients match your search' : 'No ingredients yet',
        message: filter === 'uncosted' && ingredients.length
          ? 'Food cost on your dishes is complete.'
          : filter === 'allergens' && ingredients.length ? 'Every allergen Claude suggested has been confirmed or removed.'
            : searchQuery ? 'Try a different search term.' : 'Add ingredients when creating dishes.',
      }) : `
        <div class="il-table-wrap">
          <table class="il-table">
            <thead>
              <tr>
                <th class="il-th il-th-sortable" data-sort="name">Name${sortIcon('name')}</th>
                <th class="il-th il-th-sortable il-th-cost" data-sort="unit_cost">Cost${sortIcon('unit_cost')}</th>
                <th class="il-th il-th-sortable il-th-cat" data-sort="category">Category${sortIcon('category')}</th>
                <th class="il-th il-th-sortable il-th-usage" data-sort="dish_count">Dishes${sortIcon('dish_count')}</th>
                <th class="il-th il-th-actions"></th>
              </tr>
            </thead>
            <tbody>
              ${sortedList.map(ing => `
                <tr class="il-row" data-id="${ing.id}">
                  <td class="il-td il-td-name">${escapeHtml(ing.name)}${renderAllergenBadges(ing.allergens, true)}</td>
                  <td class="il-td il-td-cost">
                    <span class="il-cost-field">
                      <span class="il-cost-cur">$</span>
                      <input type="text" class="il-cost-input" inputmode="decimal" autocomplete="off" data-id="${ing.id}"
                        value="${escapeHtml(shownCost(ing))}" placeholder="&ndash;"
                        aria-label="Cost of ${escapeHtml(ing.name)} per ${escapeHtml(priceUnit(ing.base_unit).unit)}">
                      <span class="il-cost-unit">/ ${escapeHtml(priceUnit(ing.base_unit).unit)}</span>
                    </span>
                  </td>
                  <td class="il-td il-td-cat">${escapeHtml(ing.category || 'other')}</td>
                  <td class="il-td il-td-usage">${ing.dish_count || 0}</td>
                  <td class="il-td il-td-actions">
                    <button class="il-edit-btn" data-id="${ing.id}" title="Edit" aria-label="Edit ${escapeHtml(ing.name)}">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" width="16" height="16">
                        <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
                        <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
                      </svg>
                    </button>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `}
    `;

    // Filter
    container.querySelectorAll('.il-filter-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        if (filter === btn.dataset.filter) return;
        filter = btn.dataset.filter;
        render();
      });
    });

    // Cost boxes: type a price, Enter or Tab to the next one. Saved without
    // re-drawing the table so the cursor stays where it is.
    container.querySelectorAll('.il-cost-input').forEach(input => {
      input.addEventListener('focus', () => input.select());
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          const ing = ingredients.find(i => String(i.id) === input.dataset.id);
          if (ing) input.value = shownCost(ing);
          input.blur();
        }
        if (e.key !== 'Enter') return;
        e.preventDefault();
        const boxes = [...container.querySelectorAll('.il-cost-input')];
        const next = boxes[boxes.indexOf(input) + 1];
        if (next) next.focus(); else input.blur();
      });
      input.addEventListener('change', () => saveCost(input));
    });

    // Search
    let searchTimer = null;
    const searchInput = container.querySelector('#il-search');
    searchInput.addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        searchQuery = searchInput.value.trim();
        load();
      }, 300);
    });

    // Sort
    container.querySelectorAll('.il-th-sortable').forEach(th => {
      th.addEventListener('click', () => {
        const field = th.dataset.sort;
        if (sortField === field) {
          sortDir = sortDir === 'asc' ? 'desc' : 'asc';
        } else {
          sortField = field;
          sortDir = 'asc';
        }
        render();
      });
    });

    // Edit — row click or edit button
    container.querySelectorAll('.il-row').forEach(row => {
      row.style.cursor = 'pointer';
      row.addEventListener('click', (e) => {
        if (e.target.closest('.il-edit-btn, .il-cost-field')) return; // their own handlers
        const id = row.dataset.id;
        const ing = ingredients.find(i => String(i.id) === String(id));
        if (ing) openEditModal(ing);
      });
    });
    container.querySelectorAll('.il-edit-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.id;
        const ing = ingredients.find(i => String(i.id) === String(id));
        if (ing) openEditModal(ing);
      });
    });
  }

  async function saveCost(input) {
    const ing = ingredients.find(i => String(i.id) === input.dataset.id);
    if (!ing) return;
    const unit_cost = storedCost(input.value, ing.base_unit);
    if (unit_cost === null) {
      input.classList.add('il-cost-input--invalid');
      showToast('Enter the cost as a number, e.g. 12.50', 'error');
      return;
    }
    input.classList.remove('il-cost-input--invalid');
    if (Math.abs(unit_cost - (ing.unit_cost || 0)) < 1e-9) return;

    const previous = ing.unit_cost;
    ing.unit_cost = unit_cost;
    try {
      await updateIngredient(ing.id, { unit_cost });
      input.value = shownCost(ing);
      const summary = container.querySelector('#il-summary');
      if (summary) summary.textContent = summaryText();
      const count = container.querySelector('#il-missing-count');
      if (count) count.textContent = ingredients.filter(needsCost).length || '';
    } catch (err) {
      ing.unit_cost = previous;
      input.value = shownCost(ing);
      showToast(err.message || 'Could not save that cost', 'error');
    }
  }

  function openEditModal(ing) {
    const allergens = ing.allergens || [];
    const autoAllergens = allergens.filter(a => a.source === 'auto');
    const manualAllergens = allergens.filter(a => a.source === 'manual');
    const aiAllergens = allergens.filter(a => a.source === 'ai');
    const onHand = ing.on_hand_qty !== null && ing.on_hand_qty !== undefined
      ? `${ing.on_hand_qty} ${ing.on_hand_unit || ''}`.trim() + (ing.on_hand_at ? `, counted ${new Date(ing.on_hand_at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}` : '')
      : '';

    const html = `
      <form id="il-edit-form" class="il-edit-form">
        <div class="st-form-group">
          <label class="st-label" for="il-edit-name">Name</label>
          <input type="text" id="il-edit-name" class="input" value="${escapeHtml(ing.name)}" required>
        </div>
        <div class="il-edit-row">
          <div class="st-form-group" style="flex:1">
            <label class="st-label" for="il-edit-cost">Cost ($ per <span id="il-edit-cost-unit">${escapeHtml(priceUnit(ing.base_unit).unit)}</span>)</label>
            <input type="text" id="il-edit-cost" class="input" inputmode="decimal" autocomplete="off" value="${escapeHtml(shownCost(ing))}" placeholder="0.00">
          </div>
          <div class="st-form-group" style="flex:1">
            <label class="st-label" for="il-edit-unit">Recipe unit</label>
            <input type="text" id="il-edit-unit" class="input" value="${escapeHtml(ing.base_unit || '')}" placeholder="g, ml, each...">
          </div>
        </div>
        <div class="st-form-group">
          <label class="st-label" for="il-edit-cat">Category</label>
          <select id="il-edit-cat" class="input">
            ${INGREDIENT_CATEGORIES.map(c => `<option value="${c.value}"${(ing.category || 'other') === c.value ? ' selected' : ''}>${escapeHtml(c.label)}</option>`).join('')}
          </select>
        </div>
        <div class="il-edit-row">
          <div class="st-form-group" style="flex:2">
            <label class="st-label" for="il-edit-supplier">Supplier</label>
            <input type="text" id="il-edit-supplier" class="input" maxlength="120" value="${escapeHtml(ing.supplier || '')}" placeholder="e.g. Brakes">
          </div>
          <div class="st-form-group" style="flex:1">
            <label class="st-label" for="il-edit-pack">Pack size</label>
            <input type="text" id="il-edit-pack" class="input" inputmode="decimal" autocomplete="off" value="${ing.pack_size ? escapeHtml(String(ing.pack_size)) : ''}" placeholder="&ndash;">
          </div>
          <div class="st-form-group" style="flex:1">
            <label class="st-label" for="il-edit-pack-unit">Pack unit</label>
            <select id="il-edit-pack-unit" class="input">
              ${PACK_UNITS.map(u => `<option value="${u}"${(ing.pack_unit || '') === u ? ' selected' : ''}>${u || '&ndash;'}</option>`).join('')}
            </select>
          </div>
        </div>
        ${onHand ? `<p class="il-on-hand">On hand: ${escapeHtml(onHand)}</p>` : ''}
        <div class="st-form-group">
          <label class="st-label">Allergens</label>
          ${aiAllergens.length ? `
            <div class="il-ai-allergens" id="il-ai-allergens">
              <div class="il-allergen-auto-label">Suggested by Claude &mdash; check and confirm:</div>
              ${aiAllergens.map(a => `
                <div class="il-ai-row" data-allergen="${escapeHtml(a.allergen)}">
                  <span class="il-ai-name">${escapeHtml(capitalize(a.allergen))}</span>
                  <button type="button" class="btn btn-secondary btn-sm il-ai-confirm" data-allergen="${escapeHtml(a.allergen)}">Confirm</button>
                  <button type="button" class="btn btn-ghost btn-sm il-ai-reject" data-allergen="${escapeHtml(a.allergen)}">Not in it</button>
                </div>`).join('')}
            </div>
          ` : ''}
          ${autoAllergens.length ? `
            <div class="il-allergen-auto-label">Auto-detected:</div>
            <div class="allergen-badges" style="margin-bottom:8px">
              ${autoAllergens.map(a => `<span class="allergen-badge">${escapeHtml(capitalize(a.allergen))}</span>`).join('')}
            </div>
          ` : ''}
          <div class="il-allergen-manual-label">Manual overrides:</div>
          <div class="allergen-toggle-grid" id="il-allergen-toggles">
            ${ALLERGEN_LIST.filter(a => !autoAllergens.some(aa => aa.allergen === a) && !aiAllergens.some(aa => aa.allergen === a)).map(a => {
              const isManual = manualAllergens.some(ma => ma.allergen === a);
              return `<button type="button" class="allergen-toggle${isManual ? ' active' : ''}" data-allergen="${a}">${capitalize(a)}</button>`;
            }).join('')}
          </div>
        </div>
        <div class="st-form-actions">
          <button type="submit" class="btn btn-primary">Save</button>
          <button type="button" class="btn btn-secondary" id="il-edit-cancel">Cancel</button>
        </div>
      </form>
    `;

    const overlay = openModal(`Edit ${ing.name}`, html);

    const form = overlay.querySelector('#il-edit-form');
    const cancelBtn = overlay.querySelector('#il-edit-cancel');

    cancelBtn.addEventListener('click', closeModal);

    // The cost is per kg for a gram ingredient, per L for ml, else per unit.
    const unitField = overlay.querySelector('#il-edit-unit');
    unitField.addEventListener('input', () => {
      overlay.querySelector('#il-edit-cost-unit').textContent = priceUnit(unitField.value).unit;
    });

    // Claude's suggestions: confirming makes the allergen the chef's own (manual)
    const aiBox = overlay.querySelector('#il-ai-allergens');
    if (aiBox) {
      aiBox.addEventListener('click', async (e) => {
        const btn = e.target.closest('.il-ai-confirm, .il-ai-reject');
        if (!btn) return;
        const allergen = btn.dataset.allergen;
        const confirm = btn.classList.contains('il-ai-confirm');
        try {
          await updateIngredientAllergen(ing.id, { allergen, action: confirm ? 'add' : 'remove' });
          const row = btn.closest('.il-ai-row');
          row.classList.add('il-ai-row--done');
          row.querySelectorAll('button').forEach(b => b.remove());
          row.insertAdjacentHTML('beforeend', `<span class="il-ai-result">${confirm ? 'Confirmed' : 'Removed'}</span>`);
          showToast(confirm ? `Confirmed ${allergen}` : `Removed ${allergen}`);
        } catch (err) {
          console.warn('Update allergen failed:', err);
          showToast('Could not update allergen. Please try again.', 'error');
        }
      });
    }

    // Allergen toggle handler
    const allergenGrid = overlay.querySelector('#il-allergen-toggles');
    if (allergenGrid) {
      allergenGrid.addEventListener('click', async (e) => {
        const btn = e.target.closest('.allergen-toggle');
        if (!btn) return;
        const allergen = btn.dataset.allergen;
        const isActive = btn.classList.contains('active');
        try {
          await updateIngredientAllergen(ing.id, { allergen, action: isActive ? 'remove' : 'add' });
          btn.classList.toggle('active');
          showToast(isActive ? `Removed ${allergen}` : `Added ${allergen}`);
        } catch (err) {
          console.warn('Update allergen failed:', err);
          showToast('Could not update allergen. Please try again.', 'error');
        }
      });
    }

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = overlay.querySelector('#il-edit-name').value.trim();
      const base_unit = overlay.querySelector('#il-edit-unit').value.trim();
      const unit_cost = storedCost(overlay.querySelector('#il-edit-cost').value, base_unit || ing.base_unit);
      const category = overlay.querySelector('#il-edit-cat').value;
      const supplier = overlay.querySelector('#il-edit-supplier').value.trim();
      const packText = overlay.querySelector('#il-edit-pack').value.trim();
      const pack_size = packText === '' ? null : Number(packText);
      const pack_unit = overlay.querySelector('#il-edit-pack-unit').value;

      if (!name) {
        showToast('Name is required', 'error');
        return;
      }
      if (unit_cost === null) {
        showToast('Enter the cost as a number, e.g. 12.50', 'error');
        return;
      }
      if (pack_size !== null && (!Number.isFinite(pack_size) || pack_size < 0)) {
        showToast('Enter the pack size as a number, e.g. 2.5', 'error');
        return;
      }

      try {
        await updateIngredient(ing.id, { name, unit_cost, base_unit, category, supplier, pack_size, pack_unit });
        closeModal();
        showToast('Ingredient updated');
        await load();
      } catch (err) {
        console.warn('Update ingredient failed:', err);
        showToast(err.message || 'Could not update ingredient. Please try again.', 'error');
      }
    });
  }

  await load();

  // Sync listeners
  const syncEvents = ['sync:ingredient_created', 'sync:ingredient_updated'];
  const syncHandler = () => load();
  for (const evt of syncEvents) window.addEventListener(evt, syncHandler);
  const cleanup = () => {
    for (const evt of syncEvents) window.removeEventListener(evt, syncHandler);
    window.removeEventListener('hashchange', cleanup);
  };
  window.addEventListener('hashchange', cleanup);
}
