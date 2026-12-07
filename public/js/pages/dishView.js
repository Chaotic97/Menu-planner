import { getDish } from '../api.js';
import { renderAllergenBadges } from '../components/allergenBadges.js';
import { showToast } from '../components/toast.js';
import { openLightbox } from '../components/lightbox.js';
import { createActionMenu } from '../components/actionMenu.js';
import { printSheet, sheetHead, sheetSection, sheetChips, sheetSteps, sheetSubstitutions } from '../utils/printSheet.js';
import { escapeHtml } from '../utils/escapeHtml.js';
import { CATEGORIES } from '../data/categories.js';
import { loadingHTML } from '../utils/loadingState.js';
import { convertWithDensity, allCompatibleUnits, autoNormalize } from '../utils/unitConversion.js';

export async function renderDishView(container, dishId) {
  container.innerHTML = loadingHTML('Loading...');

  let dish;
  try {
    dish = await getDish(dishId);
  } catch (err) {
    container.innerHTML = `<div class="error">Failed to load: ${escapeHtml(err.message)}</div>`;
    return;
  }

  const categoryLabel = CATEGORIES.find(c => c.value === dish.category)?.label || dish.category;
  const allAllergens = dish.allergens || [];
  const tags = dish.tags || [];
  const subs = dish.substitutions || [];

  // Build ingredients HTML — handles both section headers and ingredient rows
  function renderIngredients() {
    if (!dish.ingredients || !dish.ingredients.length) {
      return '<p class="text-muted" style="margin:0;">No ingredients listed.</p>';
    }

    let html = '<div class="dv-ing-list">';
    for (const row of dish.ingredients) {
      if (row.row_type === 'section') {
        html += `<div class="dv-ing-section">${escapeHtml(row.label)}</div>`;
        continue;
      }
      const gPerMl = row.g_per_ml || 1; // default to water density (1 g/ml) for cross-category conversion
      const compatUnits = row.quantity ? allCompatibleUnits(row.unit, gPerMl).filter(u => u !== row.unit) : [];
      let amount = '';
      if (row.quantity) {
        const qty = `<span class="dv-ing-qty" data-orig-qty="${row.quantity}" data-orig-unit="${escapeHtml(row.unit)}" data-g-per-ml="${gPerMl}">${row.quantity} ${escapeHtml(row.unit)}</span>`;
        // The amount itself is the unit picker: a native select laid over it.
        amount = compatUnits.length
          ? `<span class="dv-unit-pick" title="Show in another unit">${qty}<select class="dv-unit-select" aria-label="Unit for ${escapeHtml(row.ingredient_name)}">
              <option value="">${escapeHtml(row.unit)} (as written)</option>
              ${compatUnits.map(u => `<option value="${escapeHtml(u)}">${escapeHtml(u)}</option>`).join('')}
            </select></span>`
          : qty;
      }
      const prep = row.prep_note ? `<span class="dv-ing-prep">${escapeHtml(row.prep_note)}</span>` : '';
      const ingAllergens = row.allergens && row.allergens.length ? renderAllergenBadges(row.allergens, true) : '';
      html += `
        <div class="dv-ing-row" role="checkbox" aria-checked="false" tabindex="0">
          <span class="dv-ing-amount">${amount}</span>
          <span class="dv-ing-what">
            <span class="dv-ing-name">${escapeHtml(row.ingredient_name)}</span>${prep}${ingAllergens ? ' ' + ingAllergens : ''}
          </span>
        </div>`;
    }
    html += '</div>';
    return html;
  }

  const costLines = (dish.cost && dish.cost.lineItems) || [];
  const uncosted = costLines.filter(l => l.cost === null || l.cost === undefined).length;
  const costLink = '<a href="#/ingredients" class="dv-cost-link" data-uncosted-link>Add costs</a>';

  // Cost summary — just totals, not full table. `target` = portions shown.
  function renderCostSummary(multiplier = 1, target = dish.batch_yield || 1) {
    const base = dish.cost ? (dish.cost.combinedTotal ?? dish.cost.totalCost ?? 0) : 0;
    const price = dish.suggested_price ? Number(dish.suggested_price) : 0;
    const priceRow = price ? `<div class="dv-cost-row"><span>Selling price</span><span>$${price.toFixed(2)}</span></div>` : '';
    // Price set but nothing costed yet: show the price and say what's missing,
    // rather than rendering an empty card.
    if (!base) {
      if (!price) return '';
      return `${priceRow}
        <p class="dv-cost-hint">No ingredient costs yet, so there is no food cost %. ${costLink}</p>`;
    }
    const combined = base * multiplier;
    const costPerPortion = combined / target;
    const pct = price ? Math.round((costPerPortion / price) * 10000) / 100 : null;
    const pctClass = pct === null ? '' : pct > 35 ? 'cost-badge-red' : pct > 30 ? 'cost-badge-yellow' : 'cost-badge-green';

    let html = '';
    if (target > 1) {
      html += `<div class="dv-cost-row">
        <span>Batch cost (${target} portions)</span>
        <span>$${combined.toFixed(2)}</span>
      </div>`;
    }
    html += `<div class="dv-cost-row">
      <span>${target > 1 ? 'Cost per portion' : 'Food cost'}</span>
      <span>$${costPerPortion.toFixed(2)}${pct !== null ? ` <span class="cost-badge ${pctClass}">${pct}%</span>` : ''}</span>
    </div>`;
    html += priceRow;
    if (uncosted) {
      html += `<p class="dv-cost-hint">${uncosted} of ${costLines.length} ingredients ${uncosted === 1 ? 'has' : 'have'} no cost, so this is understated. ${costLink}</p>`;
    }
    return html;
  }

  const backTo = sessionStorage.getItem('dishNav_backTo') || '#/dishes';

  container.innerHTML = `
    <div class="page-header">
      <a href="${escapeHtml(backTo)}" class="btn btn-back">&larr; Back</a>
      <h1 class="dv-title">${escapeHtml(dish.name)}</h1>
      <div class="header-actions">
        <a href="#/dishes/${dish.id}/edit" class="btn btn-primary">Edit</a>
        <span id="dv-overflow-slot"></span>
      </div>
    </div>

    <div class="dv-layout">

      <!-- Left / main column -->
      <div class="dv-main">

        ${dish.photo_path ? `
          <div class="dv-photo" id="dv-photo">
            <img src="${escapeHtml(dish.photo_path)}" alt="${escapeHtml(dish.name)}">
          </div>
        ` : ''}

        <!-- Meta chips -->
        <div class="dv-meta">
          <span class="dv-chip dv-chip-category">${escapeHtml(categoryLabel)}</span>
          ${dish.suggested_price ? `<span class="dv-chip dv-chip-price">$${Number(dish.suggested_price).toFixed(2)}</span>` : ''}
          ${dish.batch_yield && dish.batch_yield > 1 ? `<span class="dv-chip dv-chip-portions">Makes ${dish.batch_yield} portions</span>` : ''}
          ${tags.map(t => `<span class="dv-chip dv-chip-tag">${escapeHtml(t)}</span>`).join('')}
        </div>

        ${allAllergens.length ? `
          <div class="dv-section-block">
            ${renderAllergenBadges(allAllergens)}
          </div>
        ` : ''}

        ${dish.description ? `
          <div class="dv-section-block dv-description">
            <p>${escapeHtml(dish.description)}</p>
          </div>
        ` : ''}

        <!-- Ingredients -->
        <div class="dv-card">
          <div class="dv-card-title-row">
            <h3 class="dv-card-title" style="margin:0;">Ingredients</h3>
            <div class="dv-scale-control">
              <button type="button" class="dv-scale-reset" id="dv-scale-reset" hidden>Reset</button>
              <label for="dv-scale-input" class="dv-scale-label">Portions</label>
              <div class="dv-stepper">
                <button type="button" class="dv-step-btn" id="dv-scale-dec" aria-label="Fewer portions">&minus;</button>
                <input type="number" id="dv-scale-input" class="dv-scale-input" inputmode="decimal" step="0.5" min="0.5" value="${dish.batch_yield || 1}" aria-label="Portions to make">
                <button type="button" class="dv-step-btn" id="dv-scale-inc" aria-label="More portions">+</button>
              </div>
            </div>
          </div>
          <div id="dv-ingredients-container">
          ${renderIngredients()}
          </div>
        </div>

        ${dish.components && dish.components.length ? `
          <div class="dv-card">
            <h3 class="dv-card-title">Service Components</h3>
            <ul class="dv-comp-list">
              ${dish.components.map(c => `<li class="dv-comp-item">${escapeHtml(c.name)}</li>`).join('')}
            </ul>
          </div>
        ` : ''}

        ${dish.directions && dish.directions.length ? `
          <div class="dv-card">
            <h3 class="dv-card-title">Prep Directions</h3>
            <div class="dv-directions">
              ${(() => {
                let stepNum = 0;
                return dish.directions.map(d => {
                  if (d.type === 'section') {
                    return `<div class="dv-dir-section">${escapeHtml(d.text)}</div>`;
                  }
                  stepNum++;
                  return `<div class="dv-dir-step" role="checkbox" aria-checked="false" tabindex="0"><span class="dv-dir-num">${stepNum}</span><span class="dv-dir-text">${escapeHtml(d.text)}</span></div>`;
                }).join('');
              })()}
            </div>
          </div>
        ` : dish.chefs_notes ? `
          <div class="dv-card">
            <h3 class="dv-card-title">Chef's Notes</h3>
            <p class="dv-notes">${escapeHtml(dish.chefs_notes).replace(/\n/g, '<br>')}</p>
          </div>
        ` : ''}

        ${dish.service_directions && dish.service_directions.length ? `
          <div class="dv-card">
            <h3 class="dv-card-title">Service Directions</h3>
            <div class="dv-directions">
              ${(() => {
                let stepNum = 0;
                return dish.service_directions.map(d => {
                  if (d.type === 'section') {
                    return `<div class="dv-dir-section">${escapeHtml(d.text)}</div>`;
                  }
                  stepNum++;
                  return `<div class="dv-dir-step" role="checkbox" aria-checked="false" tabindex="0"><span class="dv-dir-num">${stepNum}</span><span class="dv-dir-text">${escapeHtml(d.text)}</span></div>`;
                }).join('');
              })()}
            </div>
          </div>
        ` : ''}

        ${dish.service_notes ? `
          <div class="dv-card">
            <h3 class="dv-card-title">Service Notes</h3>
            <p class="dv-notes">${escapeHtml(dish.service_notes).replace(/\n/g, '<br>')}</p>
          </div>
        ` : ''}

      </div>

      <!-- Right / sidebar column -->
      <div class="dv-sidebar">

        ${(dish.cost && (dish.cost.combinedTotal || dish.cost.totalCost || dish.suggested_price)) ? `
          <div class="dv-card">
            <h3 class="dv-card-title">Costing</h3>
            <div id="dv-cost-body">${renderCostSummary()}</div>
          </div>
        ` : ''}

        ${subs.length ? `
          <div class="dv-card">
            <h3 class="dv-card-title">Allergen Substitutions</h3>
            <div class="dv-subs-list">
              ${subs.map(s => `
                <div class="dv-sub-row">
                  <span class="dv-sub-allergen">${escapeHtml(s.allergen)}</span>
                  <span class="dv-sub-swap">${escapeHtml(s.original_ingredient)} &rarr; ${escapeHtml(s.substitute_ingredient)}</span>
                  ${s.notes ? `<span class="dv-sub-notes">${escapeHtml(s.notes)}</span>` : ''}
                </div>
              `).join('')}
            </div>
          </div>
        ` : ''}

      </div>
    </div>
  `;

  // Photo lightbox
  const photoEl = container.querySelector('#dv-photo img');
  if (photoEl) {
    photoEl.style.cursor = 'zoom-in';
    photoEl.addEventListener('click', () => openLightbox(photoEl.src, dish.name));
  }

  // Recipe scaling
  const scaleInput = container.querySelector('#dv-scale-input');
  const batchYield = dish.batch_yield || 1;
  let activeMultiplier = 1;

  function updateScaledDisplay() {
    const target = parseFloat(scaleInput.value) || batchYield;
    activeMultiplier = target / batchYield;

    // Update ingredient quantities (respecting per-row unit overrides)
    const qtyEls = container.querySelectorAll('.dv-ing-qty[data-orig-qty]');
    qtyEls.forEach(el => {
      const origQty = parseFloat(el.dataset.origQty) || 0;
      const origUnit = el.dataset.origUnit || '';
      if (!origQty) return;
      const scaled = origQty * activeMultiplier;
      const displayUnit = el.dataset.displayUnit || '';
      if (displayUnit && displayUnit !== origUnit) {
        const gPerMl = parseFloat(el.dataset.gPerMl) || 0;
        const converted = convertWithDensity(scaled, origUnit, displayUnit, gPerMl);
        if (converted !== null) {
          const norm = autoNormalize(converted, displayUnit);
          el.textContent = `${norm.qty} ${norm.unit}`;
          return;
        }
      }
      const norm = autoNormalize(scaled, origUnit);
      el.textContent = `${norm.qty} ${norm.unit}`;
    });

    // Update "Makes X portions" chip
    const portionChip = container.querySelector('.dv-chip-portions');
    if (portionChip) {
      portionChip.textContent = `Makes ${target} portions`;
    }

    // Update cost summary
    const costBody = container.querySelector('#dv-cost-body');
    if (costBody) costBody.innerHTML = renderCostSummary(activeMultiplier, target);

    const resetBtn = container.querySelector('#dv-scale-reset');
    if (resetBtn) resetBtn.hidden = target === batchYield;
  }

  function stepPortions(dir) {
    const current = parseFloat(scaleInput.value) || batchYield;
    // Whole steps from a whole number; otherwise snap to the next whole number.
    const next = Number.isInteger(current) ? current + dir : (dir > 0 ? Math.ceil(current) : Math.floor(current));
    scaleInput.value = Math.max(0.5, next);
    updateScaledDisplay();
  }

  if (scaleInput) {
    scaleInput.addEventListener('input', updateScaledDisplay);
    container.querySelector('#dv-scale-dec').addEventListener('click', () => stepPortions(-1));
    container.querySelector('#dv-scale-inc').addEventListener('click', () => stepPortions(1));
    container.querySelector('#dv-scale-reset').addEventListener('click', () => {
      scaleInput.value = batchYield;
      updateScaledDisplay();
    });
  }

  // Remember to show uncosted ingredients first when following "Add costs"
  container.addEventListener('click', (e) => {
    if (e.target.closest('[data-uncosted-link]')) sessionStorage.setItem('il_filter', 'uncosted');
  });

  // Cross lines off while cooking. Kept for this visit only.
  const toggleDone = (el) => {
    const done = el.classList.toggle('is-done');
    if (el.hasAttribute('aria-checked')) el.setAttribute('aria-checked', String(done));
  };
  container.querySelectorAll('.dv-ing-row, .dv-dir-step').forEach(el => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('.dv-unit-pick')) return;
      if (window.getSelection && String(window.getSelection())) return; // selecting text, not ticking
      toggleDone(el);
    });
    el.addEventListener('keydown', (e) => {
      if (e.target !== el || (e.key !== ' ' && e.key !== 'Enter')) return;
      e.preventDefault();
      toggleDone(el);
    });
  });  if (scaleInput) {
    scaleInput.addEventListener('input', updateScaledDisplay);
  }

  // Unit picker: tap an amount to see it in another unit
  container.querySelectorAll('.dv-unit-select').forEach(select => {
    select.addEventListener('change', () => {
      const qtyEl = select.closest('.dv-unit-pick')?.querySelector('.dv-ing-qty');
      if (!qtyEl) return;
      const origUnit = qtyEl.dataset.origUnit;
      const scaled = (parseFloat(qtyEl.dataset.origQty) || 0) * activeMultiplier;
      const targetUnit = select.value;

      if (!targetUnit) {
        delete qtyEl.dataset.displayUnit;
        const norm = autoNormalize(scaled, origUnit);
        qtyEl.textContent = `${norm.qty} ${norm.unit}`;
        return;
      }
      const converted = convertWithDensity(scaled, origUnit, targetUnit, parseFloat(qtyEl.dataset.gPerMl) || 0);
      if (converted === null) {
        select.value = qtyEl.dataset.displayUnit || '';
        showToast(`Can't convert ${origUnit} to ${targetUnit}`, 'error');
        return;
      }
      qtyEl.dataset.displayUnit = targetUnit;
      const norm = autoNormalize(converted, targetUnit);
      qtyEl.textContent = `${norm.qty} ${norm.unit}`;
    });
  });

  // Overflow action menu
  const overflowSlot = container.querySelector('#dv-overflow-slot');
  if (overflowSlot) {
    const menuTrigger = createActionMenu([
      { label: 'Print Kitchen Sheet', onClick: () => printDishSheet(dish, { type: 'kitchen', multiplier: activeMultiplier, targetPortions: parseFloat(scaleInput?.value) || batchYield }) },
      { label: 'Print FoH Sheet', onClick: () => printDishSheet(dish, { type: 'foh', multiplier: activeMultiplier, targetPortions: parseFloat(scaleInput?.value) || batchYield }) },
    ]);
    overflowSlot.appendChild(menuTrigger);
  }

  // Sync listener — nudge if updated elsewhere
  const onUpdate = (e) => {
    if (e.detail && String(e.detail.id) === String(dishId)) {
      showToast('Dish updated on another device', 'info', 5000, {
        label: 'Reload',
        onClick: () => window.location.reload(),
      });
    }
  };
  window.addEventListener('sync:dish_updated', onUpdate);
  const cleanup = () => {
    window.removeEventListener('sync:dish_updated', onUpdate);
    window.removeEventListener('hashchange', cleanup);
  };
  window.addEventListener('hashchange', cleanup);
}

function printDishSheet(dish, { type = 'kitchen', multiplier = 1, targetPortions = null } = {}) {
  const isFoh = type === 'foh';
  const allergens = dish.allergens || [];
  const rows = dish.ingredients || [];
  const subs = dish.substitutions || [];
  const components = isFoh ? [] : (dish.components || []);
  const directions = dish.directions || [];
  const serviceDirections = isFoh ? [] : (dish.service_directions || []);
  const categoryLabel = CATEGORIES.find(c => c.value === dish.category)?.label || dish.category || '';
  const sheetLabel = isFoh ? 'FoH Sheet' : 'Kitchen Sheet';
  const isScaled = multiplier !== 1 && targetPortions;
  const basePortions = targetPortions || dish.batch_yield || 1;
  const portions = isScaled || basePortions > 1 ? basePortions : null;

  const meta = [
    categoryLabel ? escapeHtml(categoryLabel) : '',
    dish.suggested_price ? `$${Number(dish.suggested_price).toFixed(2)}` : '',
    portions ? `Makes ${escapeHtml(String(portions))} portion${Number(portions) === 1 ? '' : 's'}` : '',
    isScaled ? `<span class="ps-strong">Scaled ${Number(multiplier.toFixed(2))}&times;</span>` : '',
  ];

  let body = sheetHead({ kind: sheetLabel, title: dish.name, meta });

  if (allergens.length) {
    body += `<span class="ps-label">Contains</span>${sheetChips(allergens)}`;
  }
  if (dish.description) {
    body += `<div class="ps-text">${escapeHtml(dish.description)}</div>`;
  }

  if (rows.length) {
    body += sheetSection('Ingredients');
    body += '<table class="ps-table"><thead><tr><th>Ingredient</th><th class="ps-num">Qty</th><th>Prep</th></tr></thead><tbody>';
    for (const row of rows) {
      if (row.row_type === 'section') {
        body += `<tr class="ps-group"><td colspan="3">${escapeHtml(row.label)}</td></tr>`;
        continue;
      }
      const qty = row.quantity ? autoNormalize(row.quantity * multiplier, row.unit) : null;
      const qtyText = qty ? `${qty.qty} ${qty.unit || ''}` : (row.unit || '');
      body += `<tr><td>${escapeHtml(row.ingredient_name)}</td><td class="ps-num">${escapeHtml(String(qtyText).trim())}</td><td>${escapeHtml(row.prep_note || '')}</td></tr>`;
    }
    body += '</tbody></table>';
  }

  if (components.length) {
    body += sheetSection('Service Components');
    body += `<ul class="ps-list">${components.map(c => `<li>${escapeHtml(c.name)}</li>`).join('')}</ul>`;
  }

  if (directions.length) {
    body += sheetSection('Prep Directions') + sheetSteps(directions);
  } else if (dish.chefs_notes) {
    body += sheetSection("Chef's Notes") + `<div class="ps-note">${escapeHtml(dish.chefs_notes)}</div>`;
  }

  if (serviceDirections.length) {
    body += sheetSection('Service Directions') + sheetSteps(serviceDirections);
  }

  if (subs.length) {
    body += sheetSection('Allergen Substitutions') + sheetSubstitutions(subs);
  }

  if (dish.service_notes) {
    body += sheetSection('Service Notes') + `<div class="ps-note">${escapeHtml(dish.service_notes)}</div>`;
  }

  printSheet({ title: `${sheetLabel} - ${dish.name}`, body });
}
