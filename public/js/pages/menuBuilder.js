import { getMenu, updateMenu, getDishes, getDish, createDish, updateDish, deleteDish, updateDishAllergen, addDishToMenu, removeDishFromMenu, updateMenuDish, getScaledShoppingList, reorderMenuDishes, getMenuKitchenPrint, generateTasks, createCourse, updateCourse, deleteCourse, reorderCourses, applyCoursesTemplate } from '../api.js';
import { renderAllergenBadges } from '../components/allergenBadges.js';
import { showToast } from '../components/toast.js';
import { openModal, closeModal } from '../components/modal.js';
import { openLightbox } from '../components/lightbox.js';
import { createActionMenu } from '../components/actionMenu.js';
import { makeCollapsible, collapsibleHeader } from '../components/collapsible.js';
import { escapeHtml } from '../utils/escapeHtml.js';
import { ALLERGEN_LIST, CATEGORY_ORDER, capitalize } from '../data/allergens.js';
import { autoNormalize } from '../utils/unitConversion.js';
import { printSheet, sheetHead, sheetChips, sheetSteps, sheetSubstitutions, shoppingTable, shoppingQty } from '../utils/printSheet.js';
import { loadingHTML } from '../utils/loadingState.js';
import { openDrawerWithPrompt } from '../components/chatDrawer.js';
import { todayStr, toLocalDateStr } from '../utils/dates.js';

const GRIP_SVG = '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true"><circle cx="5" cy="3" r="1.3"/><circle cx="11" cy="3" r="1.3"/><circle cx="5" cy="8" r="1.3"/><circle cx="11" cy="8" r="1.3"/><circle cx="5" cy="13" r="1.3"/><circle cx="11" cy="13" r="1.3"/></svg>';

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAY_LETTERS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

function isHouseMenu(menu) { return menu.menu_type === 'standard'; }
function isEventPast(eventDate) {
  if (!eventDate) return false;
  return eventDate < todayStr();
}
function formatEventDate(dateStr) {
  if (!dateStr) return '';
  const d = new Date(dateStr + 'T12:00:00Z');
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
}

function getNextMonday() {
  const d = new Date();
  const day = d.getDay();
  const diff = day === 0 ? 1 : 8 - day;
  d.setDate(d.getDate() + diff);
  return toLocalDateStr(d);
}

function formatWeekLabel(mondayStr) {
  const mon = new Date(mondayStr + 'T12:00:00Z');
  const sun = new Date(mon);
  sun.setUTCDate(sun.getUTCDate() + 6);
  const fmt = (d) => d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  return `${fmt(mon)} – ${fmt(sun)}`;
}

// ---- State Parsing ----

function parseMenuState(menu) {
  const guestAllergies = menu.guest_allergies
    ? menu.guest_allergies.split(',').map(a => a.trim()).filter(Boolean)
    : [];

  let scheduleDays = [];
  try { scheduleDays = JSON.parse(menu.schedule_days || '[]'); } catch { /* ignore */ }

  let allergenCovers = {};
  try { allergenCovers = JSON.parse(menu.allergen_covers || '{}'); } catch { /* ignore */ }

  const courses = menu.courses || [];
  const serviceStyle = menu.service_style || 'alacarte';
  const isCoursed = serviceStyle === 'coursed';
  const styleLabel = isCoursed ? 'Course' : 'Section';

  // Group dishes by course_id
  const courseDishMap = {};
  const unassignedDishes = [];
  for (const dish of menu.dishes) {
    if (dish.course_id && courses.some(c => c.id === dish.course_id)) {
      if (!courseDishMap[dish.course_id]) courseDishMap[dish.course_id] = [];
      courseDishMap[dish.course_id].push(dish);
    } else {
      unassignedDishes.push(dish);
    }
  }

  // Group unassigned by category (for legacy/fallback display)
  const grouped = {};
  for (const dish of unassignedDishes) {
    const cat = dish.category || 'other';
    if (!grouped[cat]) grouped[cat] = [];
    grouped[cat].push(dish);
  }

  const isHouse = isHouseMenu(menu);
  const past = !isHouse && isEventPast(menu.event_date);

  return {
    guestAllergies,
    scheduleDays,
    allergenCovers,
    courses,
    serviceStyle,
    isCoursed,
    styleLabel,
    courseDishMap,
    unassignedDishes,
    grouped,
    isHouse,
    past,
  };
}

// ---- HTML Building ----

function buildMenuBuilderHTML(menu, state) {
  const {
    guestAllergies, scheduleDays, allergenCovers, courses,
    isCoursed, styleLabel, courseDishMap, unassignedDishes,
    grouped, isHouse, past,
  } = state;

  return `
    <div class="page-header">
      <a href="#/menus" class="btn btn-back">&larr; Back</a>
      <div class="menu-title-area">
        <div class="menu-title-row">
          ${isHouse ? '<span class="ml-house-badge" style="margin-right:8px;">House Menu</span>' : ''}
          ${!isHouse && menu.event_date ? `<span class="ml-event-date ${past ? 'ml-event-past' : ''}" style="margin-right:8px;">${escapeHtml(formatEventDate(menu.event_date))}${past ? ' <span class="ml-past-label">Past</span>' : ''}</span>` : ''}
          <h1 id="menu-title">${escapeHtml(menu.name)}</h1>
          <button id="edit-menu-name-btn" class="btn btn-icon" title="Edit menu details">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" width="16" height="16"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
          </button>
        </div>
        ${menu.description ? `<p class="subtitle">${escapeHtml(menu.description)}</p>` : ''}
      </div>
      <div class="header-actions">
        <button id="add-dish-btn" class="btn btn-primary">+ Add Dish</button>
        <span id="mb-overflow-menu"></span>
      </div>
    </div>

    <!-- Service Style Toggle -->
    <div class="mc-style-toggle-bar">
      <div class="mc-style-toggle">
        <button type="button" class="mc-style-btn ${!isCoursed ? 'active' : ''}" data-style="alacarte">&Agrave; la carte</button>
        <button type="button" class="mc-style-btn ${isCoursed ? 'active' : ''}" data-style="coursed">Coursed</button>
      </div>
    </div>

    ${renderMenuStats(menu, courses, styleLabel)}

    ${isHouse ? `
    <div class="mb-schedule-bar">
      <div class="mb-schedule-days">
        <label class="mb-schedule-label">Service Days</label>
        <div class="mb-day-toggles" id="schedule-day-toggles">
          ${DAY_NAMES.map((name, i) => {
            const active = scheduleDays.includes(i);
            return `<button type="button" class="mb-day-btn ${active ? 'active' : ''}" data-day="${i}">${escapeHtml(name)}</button>`;
          }).join('')}
        </div>
      </div>
      ${scheduleDays.length ? `
        <div class="mb-schedule-actions">
          <button id="prepare-week-btn" class="btn btn-primary">Prepare Week</button>
        </div>
      ` : `
        <div class="mb-schedule-hint">Select the days this menu runs to enable weekly prep task generation</div>
      `}
    </div>
    ` : ''}

    <!-- Guest Allergies (collapsible) -->
    <div class="collapsible-section" id="mb-allergy-section">
      ${collapsibleHeader('Guest Allergies', guestAllergies.length
        ? guestAllergies.length + ' allerg' + (guestAllergies.length > 1 ? 'ies' : 'y')
        : '')}
      <div class="collapsible-section__body">
        <div class="mb-info-bar">
          <div class="mb-info-group" style="flex:1;">
            <label>Guest Allergies</label>
            <div class="allergen-cover-grid" id="guest-allergy-toggles">
              ${ALLERGEN_LIST.map(a => {
                const isActive = guestAllergies.includes(a);
                const count = allergenCovers[a] || '';
                return `
                  <div class="allergen-cover-item">
                    <button type="button" class="allergen-toggle ${isActive ? 'active' : ''}"
                            data-allergen="${a}">${capitalize(a)}</button>
                    ${isActive ? `<input type="number" class="allergen-cover-count" data-allergen="${a}"
                                        min="1" step="1" value="${count || 1}" placeholder="#"
                                        title="Number of covers needing ${a}-free">` : ''}
                  </div>
                `;
              }).join('')}
            </div>
          </div>
        </div>
      </div>
    </div>

    ${renderMenuFootnotes(menu)}

    <!-- Courses / Sections -->
    <div class="mc-courses-container" id="mc-courses-container">
      ${courses.length ? courses.map(course => renderCourseSection(course, courseDishMap[course.id] || [], isHouse, scheduleDays, isCoursed, menu.batch_label)).join('') : ''}

      ${/* Unassigned dishes */ ''}
      ${unassignedDishes.length ? `
        <div class="mc-unassigned-section">
          ${courses.length ? `<h2 class="mb-category-heading mc-unassigned-heading">Unassigned Dishes</h2>` : ''}
          <div class="menu-dishes" data-course-id="">
            ${CATEGORY_ORDER.filter(cat => grouped[cat]).map(cat => `
              <div class="mb-category-section">
                ${!courses.length ? `<h2 class="mb-category-heading">${capitalize(cat)}s</h2>` : ''}
                ${grouped[cat].map(dish => renderDishRow(dish, isHouse, scheduleDays, menu.batch_label)).join('')}
              </div>
            `).join('')}
          </div>
        </div>
      ` : ''}

      ${!menu.dishes.length && !courses.length ? `
        <div class="empty-state">
          <p>This menu has no dishes yet.</p>
          <button id="add-dish-empty" class="btn btn-primary">+ Add Dishes</button>
        </div>
      ` : ''}
    </div>

    <!-- Add Course/Section + Template buttons -->
    <div class="mc-add-course-bar">
      <button id="add-course-btn" class="btn btn-secondary">+ Add ${styleLabel}</button>
      ${!courses.length ? `
        <div class="mc-template-group">
          <span class="mc-template-label">or use template:</span>
          <button class="btn btn-sm mc-template-btn" data-template="3-course">3-Course</button>
          <button class="btn btn-sm mc-template-btn" data-template="5-course">5-Course</button>
          <button class="btn btn-sm mc-template-btn" data-template="tasting">Tasting</button>
        </div>
      ` : ''}
    </div>
  `;
}

// Covers, price, size and food cost of the menu, as one strip of figures.
function renderMenuStats(menu, courses, styleLabel) {
  const stats = [];
  const money = (n) => '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const stat = (label, value, note = '') =>
    `<div class="mb-stat"><dt>${label}</dt><dd>${value}${note ? `<span class="mb-stat-note">${note}</span>` : ''}</dd></div>`;

  if (menu.expected_covers) stats.push(stat('Covers', menu.expected_covers));
  if (menu.sell_price) stats.push(stat(menu.expected_covers ? 'Price per cover' : 'Price', money(menu.sell_price)));

  if (menu.dishes.length) {
    const totalBatches = menu.dishes.reduce((s, d) => s + d.servings, 0);
    const totalPortions = menu.dishes.reduce((s, d) => s + (d.total_portions || d.servings), 0);
    const hasMultiPortion = menu.dishes.some(d => (d.batch_yield || 1) > 1);
    stats.push(stat('Dishes', menu.dishes.length,
      courses.length ? `in ${courses.length} ${styleLabel.toLowerCase()}${courses.length !== 1 ? 's' : ''}` : ''));
    stats.push(hasMultiPortion
      ? stat(escapeHtml(capitalize(pluralLabel(menu.batch_label || 'batch'))), totalBatches, `${totalPortions} portions`)
      : stat('Servings', totalBatches));

    if (menu.total_food_cost > 0) {
      const pct = menu.menu_food_cost_percent;
      const pctClass = pct > 35 ? 'cost-badge-red' : pct > 30 ? 'cost-badge-yellow' : 'cost-badge-green';
      const badge = pct !== undefined && pct !== null ? ` <span class="cost-badge ${pctClass}">${pct}%</span>` : '';
      const perCover = menu.expected_covers ? `${money(menu.total_food_cost / menu.expected_covers)} a cover` : '';
      stats.push(stat('Food cost', money(menu.total_food_cost) + badge, perCover));
    } else {
      stats.push(stat('Food cost', '<span class="mb-stat-empty">Not costed</span>'));
    }
  }

  return stats.length ? `<dl class="mb-stats">${stats.join('')}</dl>` : '';
}

// Allergens across the menu, and what to call a batch when dishes are made in batches.
function renderMenuFootnotes(menu) {
  if (!menu.dishes.length) return '';
  const hasMultiPortion = menu.dishes.some(d => (d.batch_yield || 1) > 1);
  const allergens = menu.all_allergens || [];
  if (!hasMultiPortion && !allergens.length) return '';
  return `<div class="mb-summary-bar">
    ${allergens.length ? `<span class="mb-summary-allergens"><span class="mb-summary-label">Contains</span>${renderAllergenBadges(allergens, true)}</span>` : ''}
    ${hasMultiPortion ? `
      <span class="mb-batch-label-group">
        <label for="mb-batch-label-input" class="mb-batch-label-label">Call a batch</label>
        <input type="text" id="mb-batch-label-input" class="input mb-batch-label-input" value="${escapeHtml(menu.batch_label || '')}" placeholder="batch" maxlength="30">
      </span>` : ''}
  </div>`;
}

// ---- Event Setup Functions ----

function setupServiceStyleToggle(container, menuId, ctx) {
  const serviceStyle = ctx.menu.service_style || 'alacarte';
  container.querySelectorAll('.mc-style-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const newStyle = btn.dataset.style;
      if (newStyle === serviceStyle) return;
      try {
        await updateMenu(menuId, { service_style: newStyle });
        ctx.menu = await getMenu(menuId);
        ctx.render();
        showToast(`Switched to ${newStyle === 'coursed' ? 'coursed' : 'à la carte'} mode`);
      } catch (err) {
        console.warn('Service style switch failed:', err);
        showToast('Could not change service style. Please try again.', 'error');
      }
    });
  });
}

function setupBatchLabelInput(container, menuId, ctx) {
  const input = container.querySelector('#mb-batch-label-input');
  if (!input) return;
  let debounce;
  const save = async () => {
    const val = input.value.trim();
    if (val === (ctx.menu.batch_label || '')) return;
    try {
      await updateMenu(menuId, { batch_label: val });
      ctx.menu = await getMenu(menuId);
      ctx.render();
    } catch (err) {
      console.warn('Batch label update failed:', err);
      showToast('Could not update label', 'error');
    }
  };
  input.addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(save, 900);
  });
  input.addEventListener('change', () => {
    clearTimeout(debounce);
    save();
  });
}

function setupEditMenuModal(container, menuId, isHouse, ctx) {
  container.querySelector('#edit-menu-name-btn').addEventListener('click', () => {
    const menu = ctx.menu;
    const modal = openModal('Edit Menu', `
      <form id="edit-menu-form" class="form">
        <div class="form-group">
          <label for="edit-menu-name">Menu Name *</label>
          <input type="text" id="edit-menu-name" class="input" required value="${escapeHtml(menu.name)}">
        </div>
        <div class="form-group">
          <label for="edit-menu-desc">Description</label>
          <textarea id="edit-menu-desc" class="input" rows="2">${escapeHtml(menu.description || '')}</textarea>
        </div>
        ${!isHouse ? `
          <div class="form-group">
            <label for="edit-event-date">Event Date</label>
            <input type="date" id="edit-event-date" class="input" value="${menu.event_date || ''}">
          </div>
          <div class="form-row">
            <div class="form-group">
              <label for="edit-sell-price">Price per cover ($)</label>
              <input type="number" id="edit-sell-price" class="input" step="0.01" min="0" value="${menu.sell_price || ''}">
            </div>
            <div class="form-group">
              <label for="edit-covers">Expected Covers</label>
              <input type="number" id="edit-covers" class="input" min="0" value="${menu.expected_covers || ''}">
            </div>
          </div>
        ` : ''}
        <div class="form-actions">
          <button type="submit" class="btn btn-primary">Save</button>
        </div>
      </form>
    `);

    modal.querySelector('#edit-menu-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = modal.querySelector('#edit-menu-name').value.trim();
      if (!name) return;
      const description = modal.querySelector('#edit-menu-desc').value.trim();
      const updates = { name, description };
      if (!isHouse) {
        updates.event_date = modal.querySelector('#edit-event-date').value || null;
        updates.sell_price = parseFloat(modal.querySelector('#edit-sell-price').value) || 0;
        updates.expected_covers = parseInt(modal.querySelector('#edit-covers').value) || 0;
      }
      try {
        await updateMenu(menuId, updates);
        ctx.menu = await getMenu(menuId);
        closeModal(modal);
        showToast('Menu updated');
        ctx.render();
      } catch (err) {
        console.warn('Menu update failed:', err);
        showToast('Could not update menu. Please try again.', 'error');
      }
    });
  });
}

function setupScheduleDayToggles(container, menuId, isHouse, scheduleDays, ctx) {
  if (!isHouse) return;

  container.querySelectorAll('#schedule-day-toggles .mb-day-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      btn.classList.toggle('active');
      const newDays = [];
      container.querySelectorAll('#schedule-day-toggles .mb-day-btn.active').forEach(b => {
        newDays.push(parseInt(b.dataset.day));
      });
      try {
        await updateMenu(menuId, { schedule_days: newDays });
        ctx.menu.schedule_days = JSON.stringify(newDays);
        ctx.menu = await getMenu(menuId);
        ctx.render();
        showToast('Schedule updated');
      } catch (err) {
        showToast('Failed to update schedule', 'error');
      }
    });
  });

  // Per-dish day toggles
  container.querySelectorAll('.mb-dish-day-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const dishId = btn.dataset.dish;
      const dish = ctx.menu.dishes.find(d => String(d.id) === String(dishId));
      if (!dish) return;

      btn.classList.toggle('active');
      const dayBtns = container.querySelectorAll(`.mb-dish-day-btn[data-dish="${dishId}"]`);
      const activeDays = [];
      dayBtns.forEach(b => {
        if (b.classList.contains('active')) activeDays.push(parseInt(b.dataset.day));
      });

      const allActive = scheduleDays.length === activeDays.length && scheduleDays.every(d => activeDays.includes(d));
      try {
        await updateMenuDish(menuId, dishId, { active_days: allActive ? null : activeDays });
        dish.active_days = allActive ? null : JSON.stringify(activeDays);
        showToast('Dish schedule updated');
      } catch (err) {
        showToast('Failed to update', 'error');
      }
    });
  });

  // "Prepare Week" button
  container.querySelector('#prepare-week-btn')?.addEventListener('click', () => showPrepareWeek(ctx));
}

function setupAllergyToggles(container, menuId, ctx) {
  async function saveAllergyState() {
    const activeAllergens = [];
    const newCovers = {};
    container.querySelectorAll('.allergen-toggle.active').forEach(b => {
      const allergen = b.dataset.allergen;
      activeAllergens.push(allergen);
      const countInput = container.querySelector(`.allergen-cover-count[data-allergen="${allergen}"]`);
      if (countInput) {
        const val = parseInt(countInput.value) || 1;
        newCovers[allergen] = val;
      } else {
        newCovers[allergen] = 1;
      }
    });
    const newVal = activeAllergens.join(',');
    try {
      await updateMenu(menuId, { guest_allergies: newVal, allergen_covers: newCovers });
      ctx.menu.guest_allergies = newVal;
      ctx.menu.allergen_covers = JSON.stringify(newCovers);
      ctx.menu = await getMenu(menuId);
      ctx.render();
      showToast('Guest allergies updated');
    } catch (err) {
      showToast('Failed to update', 'error');
    }
  }

  container.querySelectorAll('.allergen-toggle').forEach(btn => {
    btn.addEventListener('click', async () => {
      btn.classList.toggle('active');
      await saveAllergyState();
    });
  });

  container.querySelectorAll('.allergen-cover-count').forEach(input => {
    let debounce;
    input.addEventListener('input', () => {
      clearTimeout(debounce);
      debounce = setTimeout(() => saveAllergyState(), 500);
    });
  });

  // Collapsible allergy section
  makeCollapsible(container.querySelector('#mb-allergy-section'), { open: false, storageKey: 'mb_allergy_section' });
}

function setupHeaderActions(container, menuId, isHouse, ctx) {
  // Add dish buttons
  container.querySelector('#add-dish-btn')?.addEventListener('click', () => showDishPicker(menuId, ctx));
  container.querySelector('#add-dish-empty')?.addEventListener('click', () => showDishPicker(menuId, ctx));

  // Set back-navigation context when clicking dish name links
  container.querySelector('#mc-courses-container')?.addEventListener('click', (e) => {
    const link = e.target.closest('.dish-name-link');
    if (link) sessionStorage.setItem('dishNav_backTo', `#/menus/${menuId}`);
  });

  // Per-course "Add Dish" buttons
  container.querySelectorAll('.mc-course-add-dish').forEach(btn => {
    btn.addEventListener('click', () => {
      showDishPicker(menuId, ctx, parseInt(btn.dataset.courseId));
    });
  });

  // Header overflow menu
  const mbOverflowSlot = container.querySelector('#mb-overflow-menu');
  if (mbOverflowSlot) {
    const overflowItems = [
      { label: 'Print Service Sheet', icon: '🖨', onClick: () => showKitchenPrint(menuId, 'service') },
      { label: 'Print Prep Sheet', icon: '🖨', onClick: () => showKitchenPrint(menuId, 'prep') },
      { label: 'Scale for Event', icon: '⚖', onClick: () => showScaleModal(menuId, ctx) },
      { label: 'Plan Tasks', icon: '✓', onClick: () => {
        const menuName = ctx.menu?.name || 'this';
        openDrawerWithPrompt(
          `Help me plan tasks for the "${menuName}" menu. Look up the menu, then go through each dish and ask me what prep needs to be done. Also ask about non-cooking tasks like plating, equipment setup, ordering, or anything else I might need to get done. After we talk it through, create the tasks for me.`
        );
      }},
      { label: 'View Tasks', icon: '📋', onClick: () => { window.location.hash = `#/todos?menu=${menuId}`; } },
    ];
    if (isHouse) {
      overflowItems.push({ label: 'Convert to Event Menu', icon: '📅', onClick: async () => {
        try {
          await updateMenu(menuId, { menu_type: 'event' });
          ctx.menu = await getMenu(menuId);
          showToast('Converted to event menu');
          ctx.render();
        } catch (err) { console.warn('Convert to event menu failed:', err); showToast('Could not convert menu. Please try again.', 'error'); }
      }});
    } else {
      overflowItems.push({ label: 'Set as House Menu', icon: '⭐', onClick: async () => {
        try {
          await updateMenu(menuId, { menu_type: 'standard' });
          ctx.menu = await getMenu(menuId);
          showToast('Set as house menu');
          ctx.render();
        } catch (err) { console.warn('Set as house menu failed:', err); showToast('Could not set as house menu. Please try again.', 'error'); }
      }});
    }
    mbOverflowSlot.appendChild(createActionMenu(overflowItems));
  }

  // Photo lightbox
  container.querySelectorAll('.mb-dish-thumb img').forEach(img => {
    img.style.cursor = 'zoom-in';
    img.addEventListener('click', (e) => {
      e.stopPropagation();
      openLightbox(img.src, img.alt);
    });
  });
}

function setupServingsControls(container, menuId, ctx) {
  // Servings controls — inc/dec buttons
  container.querySelectorAll('.servings-inc').forEach(btn => {
    btn.addEventListener('click', async () => {
      const dishId = btn.dataset.dish;
      const dish = ctx.menu.dishes.find(d => String(d.id) === String(dishId));
      if (dish) {
        btn.disabled = true;
        try {
          await updateMenuDish(menuId, dishId, { servings: dish.servings + 1 });
          ctx.menu = await getMenu(menuId);
          ctx.render();
        } catch (err) {
          btn.disabled = false;
          console.warn('Update servings failed:', err);
          showToast('Could not update servings. Please try again.', 'error');
        }
      }
    });
  });

  container.querySelectorAll('.servings-dec').forEach(btn => {
    btn.addEventListener('click', async () => {
      const dishId = btn.dataset.dish;
      const dish = ctx.menu.dishes.find(d => String(d.id) === String(dishId));
      if (dish && dish.servings > 1) {
        btn.disabled = true;
        try {
          await updateMenuDish(menuId, dishId, { servings: dish.servings - 1 });
          ctx.menu = await getMenu(menuId);
          ctx.render();
        } catch (err) {
          btn.disabled = false;
          console.warn('Update servings failed:', err);
          showToast('Could not update servings. Please try again.', 'error');
        }
      }
    });
  });

  // Servings — direct number input
  container.querySelectorAll('.mb-servings-input').forEach(input => {
    let debounce;
    input.addEventListener('input', () => {
      clearTimeout(debounce);
      debounce = setTimeout(async () => {
        const dishId = input.dataset.dish;
        const val = parseInt(input.value);
        if (!val || val < 1) return;
        try {
          await updateMenuDish(menuId, dishId, { servings: val });
          ctx.menu = await getMenu(menuId);
          ctx.render();
        } catch (err) {
          console.warn('Update servings failed:', err);
          showToast('Could not update servings. Please try again.', 'error');
        }
      }, 500);
    });
  });

  // Portion target → auto-calculate batches
  container.querySelectorAll('.mb-portion-target').forEach(input => {
    let debounce;
    input.addEventListener('input', () => {
      clearTimeout(debounce);
      debounce = setTimeout(async () => {
        const dishId = input.dataset.dish;
        const batchYield = parseFloat(input.dataset.yield) || 1;
        const targetPortions = parseInt(input.value);
        if (!targetPortions || targetPortions < 1) return;
        const neededBatches = Math.ceil(targetPortions / batchYield);
        try {
          await updateMenuDish(menuId, dishId, { servings: neededBatches });
          ctx.menu = await getMenu(menuId);
          showToast(`${neededBatches} ${neededBatches !== 1 ? pluralLabel(ctx.menu.batch_label || 'batch') : (ctx.menu.batch_label || 'batch')} = ${neededBatches * batchYield} portions`);
          ctx.render();
        } catch (err) {
          console.warn('Update portions failed:', err);
          showToast('Could not update portions. Please try again.', 'error');
        }
      }, 600);
    });
  });
}

function setupDishNotes(container, menuId, ctx) {
  // Dish note toggle
  container.querySelectorAll('.mc-dish-note-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const noteArea = btn.closest('.mb-dish-row').querySelector('.mc-dish-note-area');
      if (noteArea) {
        noteArea.classList.toggle('mc-note-open');
        if (noteArea.classList.contains('mc-note-open')) {
          noteArea.querySelector('textarea')?.focus();
        }
      }
    });
  });

  // Dish note save
  container.querySelectorAll('.mc-dish-note-textarea').forEach(textarea => {
    let debounce;
    textarea.addEventListener('input', () => {
      clearTimeout(debounce);
      debounce = setTimeout(async () => {
        const dishId = textarea.dataset.dish;
        try {
          await updateMenuDish(menuId, dishId, { notes: textarea.value });
          const dish = ctx.menu.dishes.find(d => String(d.id) === String(dishId));
          if (dish) dish.menu_dish_notes = textarea.value;
          showToast('Note saved');
        } catch (err) {
          showToast('Failed to save note', 'error');
        }
      }, 600);
    });
  });
}

function setupDishRowActions(container, menuId, ctx) {
  container.querySelectorAll('.mb-row-actions[data-dish-id]').forEach(slot => {
    const dishId = slot.dataset.dishId;
    const row = slot.closest('.mb-dish-row');
    const isTemp = row && row.dataset.temporary === '1';

    const actions = isTemp
      ? [
        { label: 'Edit', icon: '✏️', onClick: () => showTempDishEditModal(dishId, menuId, ctx) },
        { label: 'Remove', icon: '✕', danger: true, onClick: async () => {
          try {
            await removeDishFromMenu(menuId, dishId);
            await deleteDish(dishId);
            ctx.menu = await getMenu(menuId);
            showToast('Temp dish removed');
            ctx.render();
          } catch (err) {
            console.warn('Remove temp dish failed:', err);
            showToast('Could not remove dish. Please try again.', 'error');
          }
        }},
      ]
      : [
        { label: 'View Dish', icon: '👁', onClick: () => { sessionStorage.setItem('dishNav_backTo', `#/menus/${menuId}`); window.location.hash = `#/dishes/${dishId}`; } },
        { label: 'Edit Dish', icon: '✏️', onClick: () => { sessionStorage.setItem('dishNav_backTo', `#/menus/${menuId}`); window.location.hash = `#/dishes/${dishId}/edit`; } },
        { label: 'Remove', icon: '✕', danger: true, onClick: async () => {
          try {
            await removeDishFromMenu(menuId, dishId);
            ctx.menu = await getMenu(menuId);
            showToast('Dish removed');
            ctx.render();
          } catch (err) {
            console.warn('Remove dish failed:', err);
            showToast('Could not remove dish. Please try again.', 'error');
          }
        }},
      ];

    slot.appendChild(createActionMenu(actions));
  });

  // Temp dish edit buttons (click on name)
  container.querySelectorAll('.mb-temp-edit-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      showTempDishEditModal(parseInt(btn.dataset.dishId), menuId, ctx);
    });
  });
}

function setupCourseManagement(container, menuId, courses, isCoursed, styleLabel, ctx) {
  // Course action menus (edit name, add notes, delete)
  container.querySelectorAll('.mc-course-actions[data-course-id]').forEach(slot => {
    const courseId = parseInt(slot.dataset.courseId);
    const course = courses.find(c => c.id === courseId);
    if (!course) return;
    const trigger = createActionMenu([
      { label: 'Edit Name', icon: '✏️', onClick: () => showEditCourse(courseId, course.name, course.notes, menuId, styleLabel, ctx) },
      { label: `Delete ${styleLabel}`, icon: '✕', danger: true, onClick: async () => {
        try {
          await deleteCourse(menuId, courseId);
          ctx.menu = await getMenu(menuId);
          showToast(`${styleLabel} deleted`, 'success');
          ctx.render();
        } catch (err) {
          console.warn('Delete course failed:', err);
          showToast(`Could not delete ${styleLabel}. Please try again.`, 'error');
        }
      }},
    ]);
    slot.appendChild(trigger);
  });

  // Course note toggle
  container.querySelectorAll('.mc-course-note-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const noteArea = btn.closest('.mc-course-header').nextElementSibling;
      if (noteArea && noteArea.classList.contains('mc-course-note-area')) {
        noteArea.classList.toggle('mc-note-open');
        if (noteArea.classList.contains('mc-note-open')) {
          noteArea.querySelector('textarea')?.focus();
        }
      }
    });
  });

  // Course note save
  container.querySelectorAll('.mc-course-note-textarea').forEach(textarea => {
    let debounce;
    textarea.addEventListener('input', () => {
      clearTimeout(debounce);
      debounce = setTimeout(async () => {
        const courseId = textarea.dataset.courseId;
        try {
          await updateCourse(menuId, courseId, { notes: textarea.value });
          const course = courses.find(c => String(c.id) === String(courseId));
          if (course) course.notes = textarea.value;
          showToast('Note saved');
        } catch (err) {
          showToast('Failed to save note', 'error');
        }
      }, 600);
    });
  });

  // Add course button
  container.querySelector('#add-course-btn')?.addEventListener('click', async () => {
    const defaultName = isCoursed
      ? `Course ${courses.length + 1}`
      : `Section ${courses.length + 1}`;
    const modal = openModal(`Add ${styleLabel}`, `
      <form id="add-course-form" class="form">
        <div class="form-group">
          <label for="course-name-input">${styleLabel} Name *</label>
          <input type="text" id="course-name-input" class="input" required value="${escapeHtml(defaultName)}" placeholder="e.g., ${isCoursed ? 'Starter' : 'Small Plates'}">
        </div>
        <div class="form-group">
          <label for="course-notes-input">Notes</label>
          <textarea id="course-notes-input" class="input" rows="2" placeholder="e.g., Fire after speeches, 15 min gap..."></textarea>
        </div>
        <div class="form-actions">
          <button type="submit" class="btn btn-primary">Add ${styleLabel}</button>
        </div>
      </form>
    `);

    modal.querySelector('#course-name-input').select();

    modal.querySelector('#add-course-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = modal.querySelector('#course-name-input').value.trim();
      if (!name) return;
      const notes = modal.querySelector('#course-notes-input').value.trim();
      try {
        await createCourse(menuId, { name, notes });
        ctx.menu = await getMenu(menuId);
        closeModal(modal);
        showToast(`${styleLabel} added`);
        ctx.render();
      } catch (err) {
        console.warn('Create course failed:', err);
        showToast(`Could not add ${styleLabel}. Please try again.`, 'error');
      }
    });
  });

  // Template buttons
  container.querySelectorAll('.mc-template-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const template = btn.dataset.template;
      btn.disabled = true;
      try {
        // Switch to coursed if using template
        if (!isCoursed) {
          await updateMenu(menuId, { service_style: 'coursed' });
        }
        await applyCoursesTemplate(menuId, template);
        ctx.menu = await getMenu(menuId);
        showToast(`Applied ${template} template`);
        ctx.render();
      } catch (err) {
        btn.disabled = false;
        console.warn('Apply template failed:', err);
        showToast('Could not apply template. Please try again.', 'error');
      }
    });
  });
}

function setupDragDrop(container, menuId, ctx) {
  const dishRows = container.querySelectorAll('.mb-dish-row');
  const courseSections = container.querySelectorAll('.mc-course-section');
  let draggedId = null;
  let dragType = null; // 'dish' or 'course'

  const clearMarks = () => {
    container.querySelectorAll('.drag-over, .mc-drop-target').forEach(el => el.classList.remove('drag-over', 'mc-drop-target'));
  };

  // Put the dragged dish where `targetId` is, in that row's course.
  async function moveDishTo(targetId, targetCourseId) {
    if (!draggedId || String(draggedId) === String(targetId)) return;
    const dishes = ctx.menu.dishes;
    const fromIndex = dishes.findIndex(d => String(d.id) === String(draggedId));
    const toIndex = dishes.findIndex(d => String(d.id) === String(targetId));
    if (fromIndex === -1 || toIndex === -1) return;

    const [moved] = dishes.splice(fromIndex, 1);
    moved.course_id = targetCourseId ? parseInt(targetCourseId) : null;
    dishes.splice(toIndex, 0, moved);

    const order = dishes.map((d, i) => ({
      dish_id: d.id,
      sort_order: i,
      course_id: d.course_id === undefined ? undefined : (d.course_id || null),
    }));
    try {
      await reorderMenuDishes(menuId, order);
      ctx.menu = await getMenu(menuId);
      ctx.render();
    } catch (err) {
      console.warn('Reorder dishes failed:', err);
      showToast('Failed to reorder', 'error');
    }
  }

  // Drop the dragged dish at the end of a course (or into "unassigned").
  async function moveDishToCourse(courseId) {
    if (!draggedId) return;
    const dish = ctx.menu.dishes.find(d => String(d.id) === String(draggedId));
    if (!dish || String(dish.course_id || '') === String(courseId || '')) return;
    try {
      await updateMenuDish(menuId, draggedId, { course_id: courseId });
      ctx.menu = await getMenu(menuId);
      ctx.render();
      showToast('Dish moved');
    } catch (err) {
      console.warn('Move dish failed:', err);
      showToast('Failed to move dish', 'error');
    }
  }

  // A row is draggable only while its handle is held, so the servings box and
  // the note field inside it can still be clicked into and selected.
  function armHandle(handle, draggableEl) {
    if (!handle) return;
    handle.addEventListener('mousedown', () => { draggableEl.draggable = true; });
    handle.addEventListener('mouseup', () => { draggableEl.draggable = false; });
  }

  dishRows.forEach(row => {
    armHandle(row.querySelector('.drag-handle'), row);

    row.addEventListener('dragstart', (e) => {
      if (e.target !== row) return;
      e.stopPropagation();
      draggedId = row.dataset.dishId;
      dragType = 'dish';
      row.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', `dish:${draggedId}`);
    });

    row.addEventListener('dragend', () => {
      row.classList.remove('dragging');
      row.draggable = false;
      clearMarks();
      draggedId = null;
      dragType = null;
    });

    row.addEventListener('dragover', (e) => {
      if (dragType !== 'dish') return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      if (row.dataset.dishId !== draggedId) {
        container.querySelectorAll('.mb-dish-row.drag-over').forEach(r => r.classList.remove('drag-over'));
        row.classList.add('drag-over');
      }
    });

    row.addEventListener('dragleave', () => row.classList.remove('drag-over'));

    row.addEventListener('drop', (e) => {
      if (dragType !== 'dish') return;
      e.preventDefault();
      e.stopPropagation();
      clearMarks();
      moveDishTo(row.dataset.dishId, row.dataset.courseId || null);
    });
  });

  // Course drop zones (drop a dish into an empty course, or below its last dish)
  container.querySelectorAll('.mc-course-dishes').forEach(zone => {
    zone.addEventListener('dragover', (e) => {
      if (dragType !== 'dish') return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      zone.classList.add('mc-drop-target');
    });
    zone.addEventListener('dragleave', (e) => {
      if (!zone.contains(e.relatedTarget)) zone.classList.remove('mc-drop-target');
    });
    zone.addEventListener('drop', (e) => {
      if (dragType !== 'dish') return;
      e.preventDefault();
      e.stopPropagation();
      clearMarks();
      moveDishToCourse(zone.dataset.courseId ? parseInt(zone.dataset.courseId) : null);
    });
  });

  // Reorder whole courses by their header handle
  courseSections.forEach(section => {
    armHandle(section.querySelector('.mc-course-drag'), section);

    section.addEventListener('dragstart', (e) => {
      if (e.target !== section) return; // a dish row inside is being dragged
      draggedId = section.dataset.courseId;
      dragType = 'course';
      section.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', `course:${draggedId}`);
    });

    section.addEventListener('dragend', (e) => {
      if (e.target !== section) return;
      section.classList.remove('dragging');
      section.draggable = false;
      clearMarks();
      draggedId = null;
      dragType = null;
    });

    section.addEventListener('dragover', (e) => {
      if (dragType !== 'course') return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      if (section.dataset.courseId !== draggedId) {
        container.querySelectorAll('.mc-course-section.drag-over').forEach(r => r.classList.remove('drag-over'));
        section.classList.add('drag-over');
      }
    });

    section.addEventListener('dragleave', (e) => {
      if (!section.contains(e.relatedTarget)) section.classList.remove('drag-over');
    });

    section.addEventListener('drop', async (e) => {
      if (dragType !== 'course') return;
      e.preventDefault();
      clearMarks();
      const targetCourseId = section.dataset.courseId;
      if (draggedId === targetCourseId) return;

      const courses = ctx.menu.courses || [];
      const fromIdx = courses.findIndex(c => String(c.id) === String(draggedId));
      const toIdx = courses.findIndex(c => String(c.id) === String(targetCourseId));
      if (fromIdx === -1 || toIdx === -1) return;

      const [moved] = courses.splice(fromIdx, 1);
      courses.splice(toIdx, 0, moved);

      const order = courses.map((c, i) => ({ course_id: c.id, sort_order: i }));
      try {
        await reorderCourses(menuId, order);
        ctx.menu = await getMenu(menuId);
        ctx.render();
      } catch (err) {
        console.warn('Reorder courses failed:', err);
        showToast('Failed to reorder', 'error');
      }
    });
  });

  // Touch: drag a dish by its handle and drop it on another dish or a course.
  dishRows.forEach(row => {
    const handle = row.querySelector('.drag-handle');
    if (!handle) return;

    const targetAt = (touch) => {
      const el = document.elementFromPoint(touch.clientX, touch.clientY);
      if (!el) return {};
      const overRow = el.closest('.mb-dish-row');
      if (overRow && overRow !== row && container.contains(overRow)) return { row: overRow };
      const zone = el.closest('.mc-course-dishes');
      return zone && container.contains(zone) ? { zone } : {};
    };

    handle.addEventListener('touchstart', (e) => {
      draggedId = row.dataset.dishId;
      dragType = 'dish';
      row.classList.add('dragging');
      e.preventDefault();
    }, { passive: false });

    handle.addEventListener('touchmove', (e) => {
      if (dragType !== 'dish') return;
      e.preventDefault();
      const touch = e.touches[0];
      if (touch.clientY < 90) window.scrollBy(0, -14);
      else if (touch.clientY > window.innerHeight - 110) window.scrollBy(0, 14);
      clearMarks();
      const target = targetAt(touch);
      if (target.row) target.row.classList.add('drag-over');
      else if (target.zone) target.zone.classList.add('mc-drop-target');
    }, { passive: false });

    const end = () => {
      row.classList.remove('dragging');
      clearMarks();
      draggedId = null;
      dragType = null;
    };

    handle.addEventListener('touchend', async (e) => {
      if (dragType !== 'dish') return;
      const target = targetAt(e.changedTouches[0]);
      row.classList.remove('dragging');
      clearMarks();
      if (target.row) await moveDishTo(target.row.dataset.dishId, target.row.dataset.courseId || null);
      else if (target.zone) await moveDishToCourse(target.zone.dataset.courseId ? parseInt(target.zone.dataset.courseId) : null);
      end();
    });
    handle.addEventListener('touchcancel', end);
  });
}

// ---- Rendering Helpers ----

function renderDishRow(dish, isHouse, scheduleDays, batchLabel) {
  const hasConflict = dish.allergy_conflicts && dish.allergy_conflicts.length > 0;
  const isTemp = !!dish.is_temporary;
  let dishActiveDays = null;
  try { dishActiveDays = dish.active_days ? JSON.parse(dish.active_days) : null; } catch { /* ignore */ }
  const hasNote = dish.menu_dish_notes && dish.menu_dish_notes.trim();
  return `
    <div class="mb-dish-row ${hasConflict ? 'allergy-conflict' : ''} ${isTemp ? 'mb-temp-dish' : ''}" data-dish-id="${dish.id}" data-course-id="${dish.course_id || ''}" data-temporary="${isTemp ? '1' : '0'}">
      <div class="drag-handle" title="Drag to reorder">${GRIP_SVG}</div>
      <div class="mb-dish-thumb">
        ${dish.photo_path
          ? `<img src="${escapeHtml(dish.photo_path)}" alt="${escapeHtml(dish.name)}">`
          : '<div class="mb-no-thumb"></div>'
        }
      </div>
      <div class="mb-dish-info">
        ${isTemp
          ? `<button type="button" class="dish-name-link mb-temp-edit-btn" data-dish-id="${dish.id}"><strong>${escapeHtml(dish.name)}</strong></button>`
          : `<a href="#/dishes/${dish.id}" class="dish-name-link"><strong>${escapeHtml(dish.name)}</strong></a>`
        }
        ${isTemp ? '<span class="mb-temp-badge">Temp</span>' : ''}
        ${renderAllergenBadges(dish.allergens || [], true)}
        ${hasConflict ? `<div class="mb-allergy-warning">&#9888; Guest allergy: ${escapeHtml(dish.allergy_conflicts.join(', '))}</div>` : ''}
        ${!isTemp && dish.substitution_count > 0 ? `<span class="subs-badge" data-dish-id="${dish.id}" title="Has allergen substitutions">&#8644; ${dish.substitution_count} sub${dish.substitution_count > 1 ? 's' : ''}</span>` : ''}
        ${isHouse && scheduleDays.length ? `
          <div class="mb-dish-days" data-dish-id="${dish.id}">
            ${scheduleDays.map(d => {
              const isActive = dishActiveDays === null || dishActiveDays.includes(d);
              return `<button type="button" class="mb-dish-day-btn ${isActive ? 'active' : ''}" data-day="${d}" data-dish="${dish.id}">${escapeHtml(DAY_LETTERS[d])}</button>`;
            }).join('')}
          </div>
        ` : ''}
      </div>
      ${!isTemp ? `
      <div class="mb-cost-info">
        ${dish.cost_per_serving > 0 ? `
          <span class="mb-cost-value">$${dish.cost_total.toFixed(2)}</span>
          ${(dish.batch_yield || 1) > 1 ? `
            <span class="mb-cost-detail">$${dish.cost_per_portion.toFixed(2)}/portion</span>
          ` : ''}
        ` : ''}
      </div>
      <div class="mb-servings">
        <button class="btn btn-icon servings-dec" data-dish="${dish.id}">-</button>
        <input type="number" class="mb-servings-input" inputmode="numeric" data-dish="${dish.id}" value="${dish.servings}" min="1" step="1" title="Number of batches">
        <button class="btn btn-icon servings-inc" data-dish="${dish.id}">+</button>
        <span class="mb-servings-label">${(dish.batch_yield || 1) > 1 ? escapeHtml(pluralLabel(batchLabel || 'batch')) : 'servings'}</span>
        ${(dish.batch_yield || 1) > 1 ? `
          <span class="mb-portions-label">(${dish.total_portions} portions)</span>
          <input type="number" class="input mb-portion-target" data-dish="${dish.id}" data-yield="${dish.batch_yield}"
                 min="1" step="1" placeholder="target" title="Enter target portions to auto-calculate batches"
                 style="width:70px;padding:2px 6px;font-size:0.8rem;margin-left:4px;">
        ` : ''}
      </div>
      ` : ''}
      <button class="btn btn-icon mc-dish-note-btn ${hasNote ? 'mc-has-note' : ''}" data-dish="${dish.id}" title="Dish notes">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" width="14" height="14"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>
      </button>
      <div class="mb-row-actions" data-dish-id="${dish.id}"></div>
      <div class="mc-dish-note-area ${hasNote ? 'mc-note-open' : ''}">
        <textarea class="mc-dish-note-textarea" data-dish="${dish.id}" placeholder="Add a note for this dish in this menu..." rows="2">${escapeHtml(dish.menu_dish_notes || '')}</textarea>
      </div>
    </div>
  `;
}

function renderCourseSection(course, dishes, isHouse, scheduleDays, isCoursed, batchLabel) {
  const hasNote = course.notes && course.notes.trim();
  const label = isCoursed ? 'Course' : 'Section';
  return `
    <div class="mc-course-section" data-course-id="${course.id}">
      <div class="mc-course-header">
        <div class="drag-handle mc-course-drag" title="Drag to reorder ${label.toLowerCase()}">${GRIP_SVG}</div>
        <h2 class="mc-course-name">${escapeHtml(course.name)}</h2>
        <span class="mc-course-dish-count">${dishes.length} dish${dishes.length !== 1 ? 'es' : ''}</span>
        <button class="btn btn-icon mc-course-note-btn ${hasNote ? 'mc-has-note' : ''}" title="${label} notes">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" width="14" height="14"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>
        </button>
        <button class="btn btn-sm mc-course-add-dish" data-course-id="${course.id}">+ Dish</button>
        <span class="mc-course-actions" data-course-id="${course.id}"></span>
      </div>
      <div class="mc-course-note-area ${hasNote ? 'mc-note-open' : ''}">
        <textarea class="mc-course-note-textarea" data-course-id="${course.id}" placeholder="Add ${label.toLowerCase()} notes (e.g., timing, service instructions)..." rows="2">${escapeHtml(course.notes || '')}</textarea>
      </div>
      <div class="menu-dishes mc-course-dishes" data-course-id="${course.id}">
        ${dishes.length ? dishes.map(dish => renderDishRow(dish, isHouse, scheduleDays, batchLabel)).join('') : `
          <div class="mc-course-empty">No dishes in this ${label.toLowerCase()} yet</div>
        `}
      </div>
    </div>
  `;
}

// ---- Modal Functions ----

function showEditCourse(courseId, currentName, currentNotes, menuId, styleLabel, ctx) {
  const modal = openModal(`Edit ${styleLabel}`, `
    <form id="edit-course-form" class="form">
      <div class="form-group">
        <label for="edit-course-name">${styleLabel} Name *</label>
        <input type="text" id="edit-course-name" class="input" required value="${escapeHtml(currentName)}">
      </div>
      <div class="form-group">
        <label for="edit-course-notes">Notes</label>
        <textarea id="edit-course-notes" class="input" rows="2">${escapeHtml(currentNotes || '')}</textarea>
      </div>
      <div class="form-actions">
        <button type="submit" class="btn btn-primary">Save</button>
      </div>
    </form>
  `);

  modal.querySelector('#edit-course-name').select();

  modal.querySelector('#edit-course-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = modal.querySelector('#edit-course-name').value.trim();
    if (!name) return;
    const notes = modal.querySelector('#edit-course-notes').value.trim();
    try {
      await updateCourse(menuId, courseId, { name, notes });
      ctx.menu = await getMenu(menuId);
      closeModal(modal);
      showToast(`${styleLabel} updated`);
      ctx.render();
    } catch (err) {
      console.warn('Update course failed:', err);
      showToast('Could not update. Please try again.', 'error');
    }
  });
}

// ---- Prepare Week ----
async function showPrepareWeek(ctx) {
  const menu = ctx.menu;
  let scheduleDays = [];
  try { scheduleDays = JSON.parse(menu.schedule_days || '[]'); } catch { /* ignore */ }
  if (!scheduleDays.length) {
    showToast('Set service days first', 'warning');
    return;
  }

  const defaultMonday = getNextMonday();
  const dayOrder = { 1: 0, 2: 1, 3: 2, 4: 3, 5: 4, 6: 5, 0: 6 };
  const sortedDays = [...scheduleDays].sort((a, b) => dayOrder[a] - dayOrder[b]);
  const menuId = menu.id;

  const modal = openModal('Prepare Week', `
    <div class="form-group">
      <label for="week-start-input">Week Starting (Monday)</label>
      <input type="date" id="week-start-input" class="input" value="${defaultMonday}">
      <p class="text-muted" style="margin-top:6px;font-size:0.85rem;">
        ${formatWeekLabel(defaultMonday)}
      </p>
    </div>
    <div class="mb-week-preview">
      <h4 style="margin:0 0 8px;">Service days: ${sortedDays.map(d => DAY_NAMES[d]).join(', ')}</h4>
      <p style="margin:0 0 4px;font-size:0.9rem;">${menu.dishes.length} dish${menu.dishes.length !== 1 ? 'es' : ''} on this menu</p>
      ${(() => {
        const daySpecific = menu.dishes.filter(d => {
          let ad = null;
          try { ad = d.active_days ? JSON.parse(d.active_days) : null; } catch { /* ignore */ }
          return ad !== null && ad.length < scheduleDays.length;
        });
        return daySpecific.length ? `<p style="margin:0;font-size:0.85rem;color:var(--text-muted);">${daySpecific.length} dish${daySpecific.length !== 1 ? 'es' : ''} with day-specific schedules</p>` : '';
      })()}
    </div>
    <button id="generate-week-btn" class="btn btn-primary" style="width:100%;margin-top:16px;">Generate Prep Tasks</button>
  `);

  const weekInput = modal.querySelector('#week-start-input');
  const hintP = weekInput.nextElementSibling;
  weekInput.addEventListener('input', () => {
    if (weekInput.value) {
      hintP.textContent = formatWeekLabel(weekInput.value);
    }
  });

  modal.querySelector('#generate-week-btn').addEventListener('click', async () => {
    const weekStart = weekInput.value;
    if (!weekStart) {
      showToast('Select a week start date', 'error');
      return;
    }

    const btn = modal.querySelector('#generate-week-btn');
    btn.disabled = true;
    btn.textContent = 'Generating...';

    try {
      const result = await generateTasks(menuId, { week_start: weekStart });
      closeModal(modal);
      showToast(`Generated ${result.prep_count} prep task${result.prep_count !== 1 ? 's' : ''} for ${formatWeekLabel(weekStart)}`, 'success');
    } catch (err) {
      btn.disabled = false;
      btn.textContent = 'Generate Prep Tasks';
      console.warn('Generate tasks failed:', err);
      showToast('Could not generate tasks. Please try again.', 'error');
    }
  });
}

// ---- Scale Modal ----
async function showScaleModal(menuId, ctx) {
  const menu = ctx.menu;
  const totalPortions = menu.dishes.reduce((s, d) => s + (d.total_portions || d.servings), 0);
  const defaultCovers = menu.expected_covers || totalPortions;

  const modal = openModal('Scale for Event', `
    <div class="form-group">
      <label for="scale-covers">Number of Covers</label>
      <input type="number" id="scale-covers" class="input" min="1" value="${defaultCovers}" placeholder="e.g., 50">
      <p class="text-muted" style="margin-top:6px;font-size:0.85rem;">
        Current menu produces ${totalPortions} portions${menu.expected_covers ? ` (${menu.expected_covers} expected covers)` : ''}. Enter total covers needed.
      </p>
    </div>
    <button id="scale-calculate-btn" class="btn btn-primary" style="width:100%;margin-bottom:16px;">Calculate Scaled List</button>
    <div id="scaled-result"></div>
  `);

  const coversInput = modal.querySelector('#scale-covers');
  const calcBtn = modal.querySelector('#scale-calculate-btn');
  const resultDiv = modal.querySelector('#scaled-result');

  calcBtn.addEventListener('click', async () => {
    const covers = parseInt(coversInput.value);
    if (!covers || covers < 1) {
      showToast('Enter a valid cover count', 'error');
      return;
    }

    resultDiv.innerHTML = '<div class="loading" style="padding:12px;">Calculating...</div>';

    try {
      const data = await getScaledShoppingList(menuId, covers);

      let html = `
        <div class="shopping-summary" style="margin-bottom:16px;">
          <strong>Scaled for ${data.covers} covers</strong>
          (${data.scale_factor}x from ${data.base_covers} ${data.base_covers_source === 'expected' ? 'expected' : 'base'} covers)<br>
          <strong>Estimated Total: $${data.total_estimated_cost.toFixed(2)}</strong>
        </div>
      `;

      for (const group of data.groups) {
        html += `<div class="todo-group">
          <h3 class="todo-group-title">${escapeHtml(capitalize(group.category))}</h3>`;
        for (const item of group.items) {
          html += `<div class="todo-item" style="cursor:default;">
            <span class="todo-text">
              <strong>${escapeHtml(item.ingredient)}</strong>
              <span class="todo-qty">${escapeHtml(shoppingQty(item))}</span>
              ${item.estimated_cost !== null ? `<span class="todo-cost">$${item.estimated_cost.toFixed(2)}</span>` : ''}
            </span>
          </div>`;
        }
        html += '</div>';
      }

      html += '<button id="scale-print-btn" class="btn btn-secondary" style="width:100%;margin-top:16px;">Print Scaled List</button>';

      resultDiv.innerHTML = html;

      modal.querySelector('#scale-print-btn').addEventListener('click', () => {
        printSheet({
          title: `Scaled Shopping List - ${data.menu_name}`,
          body: sheetHead({
            kind: 'Scaled Shopping List',
            title: data.menu_name,
            meta: [
              `<span class="ps-strong">${data.covers} covers</span>`,
              `${data.scale_factor}&times; scale`,
            ],
          }) + shoppingTable(data.groups, { checks: true, total: data.total_estimated_cost }),
        });
      });

    } catch (err) {
      console.warn('Scale modal failed:', err);
      resultDiv.innerHTML = '<div class="error" style="padding:12px;">Could not load scaling data. Please try again.</div>';
    }
  });
}

// ---- Menu print sheets ----
// "tray" -> "trays", "batch" -> "batches", "portions" stays as typed.
function pluralLabel(label) {
  if (/s$/i.test(label)) return label;
  if (/(ch|sh|x|z)$/i.test(label)) return label + 'es';
  return label + 's';
}

// mode 'service': the line-up sheet (components, service process, allergens).
// mode 'prep': the recipes, with quantities scaled to this menu's batches.
async function showKitchenPrint(menuId, mode = 'service') {
  const isPrep = mode === 'prep';
  try {
    const data = await getMenuKitchenPrint(menuId);
    const courses = data.courses || [];
    const isCoursed = (data.menu.service_style || 'alacarte') === 'coursed';
    const hasCourses = courses.length > 0;
    const batchLabel = data.menu.batch_label || 'batch';
    const kind = isPrep ? 'Prep Sheet' : 'Service Sheet';

    let body = sheetHead({
      kind,
      title: data.menu.name,
      meta: [
        data.expected_covers ? `<span class="ps-strong">${data.expected_covers} covers</span>` : '',
        `${data.dishes.length} dish${data.dishes.length === 1 ? '' : 'es'}`,
        hasCourses ? `${courses.length} ${isCoursed ? 'course' : 'section'}${courses.length !== 1 ? 's' : ''}` : '',
      ],
    });

    if (data.guest_allergies.length) {
      body += `<div class="ps-alert"><span class="ps-label">Guest allergies</span>${escapeHtml(data.guest_allergies.join(', ').toUpperCase())}</div>`;
    }

    function renderDishBlock(dish, position) {
      const batchYield = dish.batch_yield || 1;
      const servings = dish.servings || 1;
      const batchInfo = servings > 1 || batchYield > 1
        ? ` <span class="ps-dish-qty">&mdash; ${batchYield > 1
          ? `${servings} ${escapeHtml(servings !== 1 ? pluralLabel(batchLabel) : batchLabel)} (${dish.total_portions || servings * batchYield} portions)`
          : `${servings} portions`}</span>`
        : '';

      // Service blocks are short, so keep each one on a single page. Prep
      // blocks can outgrow a page; let those break between table rows.
      let block = `<div class="ps-dish${isPrep ? '' : ' ps-keep'}">`;
      block += `<div class="ps-pos">${escapeHtml(position)}${dish.category ? ` &middot; ${escapeHtml(dish.category)}` : ''}</div>`;
      block += `<div class="ps-dish-name">${escapeHtml(dish.name)}${batchInfo}</div>`;

      if (dish.menu_dish_notes) {
        block += `<div class="ps-note">${escapeHtml(dish.menu_dish_notes)}</div>`;
      }
      block += sheetChips(dish.allergens);

      if (isPrep) {
        const ingredients = dish.ingredients || [];
        if (ingredients.length) {
          block += '<table class="ps-table"><thead><tr><th>Ingredient</th><th class="ps-num">Qty</th><th>Prep</th></tr></thead><tbody>';
          for (const ing of ingredients) {
            const norm = ing.quantity ? autoNormalize(ing.quantity, ing.unit) : null;
            const qty = norm ? `${norm.qty} ${norm.unit || ''}`.trim() : (ing.unit || '');
            block += `<tr><td>${escapeHtml(ing.ingredient_name)}</td><td class="ps-num">${escapeHtml(qty)}</td><td>${escapeHtml(ing.prep_note || '')}</td></tr>`;
          }
          block += '</tbody></table>';
        }
        if (dish.directions && dish.directions.length) {
          block += '<span class="ps-label">Method</span>' + sheetSteps(dish.directions);
        } else if (dish.chefs_notes) {
          block += `<span class="ps-label">Chef's notes</span><div class="ps-note">${escapeHtml(dish.chefs_notes)}</div>`;
        }
        if (!ingredients.length && !(dish.directions && dish.directions.length) && !dish.chefs_notes) {
          block += '<div class="ps-empty">No recipe recorded for this dish.</div>';
        }
      } else {
        if (dish.components && dish.components.length) {
          block += `<ul class="ps-list">${dish.components.map(c => `<li>${escapeHtml(c.name)}</li>`).join('')}</ul>`;
        }
        if (dish.service_directions && dish.service_directions.length) {
          block += '<span class="ps-label">Service process</span>' + sheetSteps(dish.service_directions);
        }
        if (dish.substitutions && dish.substitutions.length) {
          block += '<span class="ps-label">Substitutions</span>' + sheetSubstitutions(dish.substitutions);
        }
        if (dish.service_notes) {
          block += `<span class="ps-label">Service notes</span><div class="ps-note">${escapeHtml(dish.service_notes)}</div>`;
        }
      }

      block += '</div>';
      return block;
    }

    if (hasCourses) {
      let courseNum = 1;
      for (const course of courses) {
        const courseDishes = (data.courseMap[course.id] || []);
        body += `<div class="ps-course">${isCoursed ? `Course ${courseNum}: ` : ''}${escapeHtml(course.name)}</div>`;
        if (course.notes) {
          body += `<div class="ps-course-note">${escapeHtml(course.notes)}</div>`;
        }
        courseDishes.forEach((dish, i) => {
          body += renderDishBlock(dish, `Dish ${i + 1} of ${courseDishes.length}`);
        });
        if (!courseDishes.length) {
          body += `<div class="ps-empty">No dishes in this ${isCoursed ? 'course' : 'section'}</div>`;
        }
        courseNum++;
      }

      if (data.unassigned && data.unassigned.length) {
        body += '<div class="ps-course">Other Dishes</div>';
        data.unassigned.forEach((dish, i) => {
          body += renderDishBlock(dish, `Dish ${i + 1} of ${data.unassigned.length}`);
        });
      }
    } else if (data.dishes.length) {
      data.dishes.forEach((dish, i) => {
        body += renderDishBlock(dish, `${isCoursed ? 'Course' : 'Dish'} ${i + 1}`);
      });
    } else {
      body += '<div class="ps-empty">No dishes on this menu yet.</div>';
    }

    printSheet({ title: `${kind} - ${data.menu.name}`, body });
  } catch (err) {
    console.warn('Menu sheet generation failed:', err);
    showToast('Could not build the sheet. Please try again.', 'error');
  }
}

// ---- Temp Dish Edit Modal ----
async function showTempDishEditModal(dishId, menuId, ctx) {
  let dish;
  try {
    dish = await getDish(dishId);
  } catch (err) {
    showToast('Failed to load dish', 'error');
    return;
  }

  const currentAllergens = new Set(
    (dish.allergens || []).filter(a => a.source === 'manual').map(a => a.allergen)
  );
  const serviceDirections = dish.service_directions || [];
  const svcDirData = serviceDirections.map((d, i) => ({ ...d, sort_order: i }));

  function renderSvcDirRows() {
    return svcDirData.map((d, idx) => {
      if (d.type === 'section') {
        return `<div class="mb-temp-svcdir-row mb-temp-svcdir-section" data-idx="${idx}">
          <span class="drag-handle" title="Drag to reorder">&#8942;&#8942;</span>
          <input type="text" class="input mb-temp-svcdir-label" value="${escapeHtml(d.text || '')}" placeholder="Section heading">
          <button type="button" class="btn btn-icon mb-temp-svcdir-remove" data-idx="${idx}" title="Remove">&times;</button>
        </div>`;
      }
      return `<div class="mb-temp-svcdir-row mb-temp-svcdir-step" data-idx="${idx}">
        <span class="drag-handle" title="Drag to reorder">&#8942;&#8942;</span>
        <textarea class="input mb-temp-svcdir-text" rows="2" placeholder="Service direction step">${escapeHtml(d.text || '')}</textarea>
        <button type="button" class="btn btn-icon mb-temp-svcdir-remove" data-idx="${idx}" title="Remove">&times;</button>
      </div>`;
    }).join('');
  }

  const modal = openModal(`Edit Temp Dish: ${escapeHtml(dish.name)}`, `
    <form id="temp-dish-form" class="form mb-temp-dish-form">
      <div class="form-group">
        <label for="temp-dish-name">Name</label>
        <input type="text" id="temp-dish-name" class="input" value="${escapeHtml(dish.name)}" required>
      </div>

      <div class="form-group">
        <label>Allergens</label>
        <div class="mb-temp-allergen-grid">
          ${ALLERGEN_LIST.map(a => `
            <button type="button" class="mb-temp-allergen-btn ${currentAllergens.has(a) ? 'active' : ''}" data-allergen="${a}">
              ${escapeHtml(capitalize(a))}
            </button>
          `).join('')}
        </div>
      </div>

      <div class="form-group">
        <label>Service Directions</label>
        <div id="temp-svcdir-list">${renderSvcDirRows()}</div>
        <div class="mb-temp-svcdir-actions">
          <button type="button" id="temp-svcdir-add-step" class="btn btn-sm">+ Step</button>
          <button type="button" id="temp-svcdir-add-section" class="btn btn-sm">+ Section</button>
        </div>
      </div>

      <div class="form-group">
        <label for="temp-dish-service-notes">Service Notes (FoH)</label>
        <textarea id="temp-dish-service-notes" class="input" rows="3" placeholder="Notes for front of house...">${escapeHtml(dish.service_notes || '')}</textarea>
      </div>

      <button type="submit" class="btn btn-primary" style="width:100%;">Save</button>
    </form>
  `);

  // Allergen toggle
  modal.querySelectorAll('.mb-temp-allergen-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      btn.classList.toggle('active');
    });
  });

  // Service direction add/remove
  const svcDirList = modal.querySelector('#temp-svcdir-list');

  function refreshSvcDirList() {
    svcDirList.innerHTML = renderSvcDirRows();
    svcDirList.querySelectorAll('.mb-temp-svcdir-remove').forEach(btn => {
      btn.addEventListener('click', () => {
        svcDirData.splice(parseInt(btn.dataset.idx), 1);
        refreshSvcDirList();
      });
    });
  }

  // Initial remove button wiring
  refreshSvcDirList();

  modal.querySelector('#temp-svcdir-add-step').addEventListener('click', () => {
    svcDirData.push({ type: 'step', text: '', sort_order: svcDirData.length });
    refreshSvcDirList();
    const rows = svcDirList.querySelectorAll('.mb-temp-svcdir-text');
    if (rows.length) rows[rows.length - 1].focus();
  });

  modal.querySelector('#temp-svcdir-add-section').addEventListener('click', () => {
    svcDirData.push({ type: 'section', text: '', sort_order: svcDirData.length });
    refreshSvcDirList();
    const rows = svcDirList.querySelectorAll('.mb-temp-svcdir-label');
    if (rows.length) rows[rows.length - 1].focus();
  });

  // Save
  modal.querySelector('#temp-dish-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = modal.querySelector('#temp-dish-name').value.trim();
    if (!name) return;

    // Collect service directions from current DOM
    const dirRows = svcDirList.querySelectorAll('.mb-temp-svcdir-row');
    const service_directions = Array.from(dirRows).map((row, idx) => {
      if (row.classList.contains('mb-temp-svcdir-section')) {
        const text = row.querySelector('.mb-temp-svcdir-label').value.trim();
        return text ? { type: 'section', text, sort_order: idx } : null;
      }
      const text = row.querySelector('.mb-temp-svcdir-text').value.trim();
      return text ? { type: 'step', text, sort_order: idx } : null;
    }).filter(Boolean);

    const service_notes = modal.querySelector('#temp-dish-service-notes').value;

    // Collect allergens
    const selectedAllergens = new Set();
    modal.querySelectorAll('.mb-temp-allergen-btn.active').forEach(btn => {
      selectedAllergens.add(btn.dataset.allergen);
    });

    try {
      // Update dish name, service notes, service directions
      await updateDish(dishId, { name, service_notes, service_directions });

      // Sync allergens: add new, remove old
      const promises = [];
      for (const a of ALLERGEN_LIST) {
        const wasSet = currentAllergens.has(a);
        const isSet = selectedAllergens.has(a);
        if (isSet && !wasSet) {
          promises.push(updateDishAllergen(dishId, { allergen: a, action: 'add' }));
        } else if (!isSet && wasSet) {
          promises.push(updateDishAllergen(dishId, { allergen: a, action: 'remove' }));
        }
      }
      await Promise.all(promises);

      ctx.menu = await getMenu(menuId);
      closeModal();
      showToast('Temp dish updated');
      ctx.render();
    } catch (err) {
      console.warn('Update temp dish failed:', err);
      showToast('Could not update dish. Please try again.', 'error');
    }
  });
}

// ---- Dish Picker ----
async function showDishPicker(menuId, ctx, targetCourseId) {
  const menu = ctx.menu;
  let allDishes;
  try {
    allDishes = await getDishes();
  } catch (err) {
    showToast('Failed to load dishes', 'error');
    return;
  }

  const existingIds = new Set(menu.dishes.map(d => d.id));
  const available = allDishes.filter(d => !existingIds.has(d.id));

  const modal = openModal('Add Dishes', `
    <div class="mb-quick-add">
      <input type="text" id="quick-add-name" class="input" placeholder="Quick add: type a name to add a temp dish">
      <button type="button" id="quick-add-btn" class="btn btn-sm btn-primary">+ Add Temp</button>
    </div>
    ${available.length ? `<input type="text" id="dish-picker-search" class="input" placeholder="Search existing dishes...">` : ''}
    <div class="mb-picker-list" id="mb-picker-list">
      ${available.map(d => `
        <div class="mb-picker-item" data-id="${d.id}">
          <div class="mb-picker-info">
            <strong>${escapeHtml(d.name)}</strong>
            <span class="category-badge">${escapeHtml(d.category)}</span>
            ${renderAllergenBadges(d.allergens || [], true)}
          </div>
          <button class="btn btn-sm btn-primary add-to-menu-btn" data-id="${d.id}">Add</button>
        </div>
      `).join('')}
    </div>
  `);

  // Quick-add dish handler
  const quickAddInput = modal.querySelector('#quick-add-name');
  const quickAddBtn = modal.querySelector('#quick-add-btn');

  async function quickAddDish() {
    const name = quickAddInput.value.trim();
    if (!name) return;
    quickAddBtn.disabled = true;
    quickAddBtn.textContent = 'Adding...';
    try {
      const dish = await createDish({ name, category: 'other', is_temporary: true });
      await addDishToMenu(menuId, { dish_id: dish.id, servings: 1, course_id: targetCourseId || null });
      quickAddInput.value = '';
      ctx.menu = await getMenu(menuId);
      showToast(`"${name}" added as temp dish`);
    } catch (err) {
      console.warn('Quick add dish failed:', err);
      showToast('Could not add dish. Please try again.', 'error');
    } finally {
      quickAddBtn.disabled = false;
      quickAddBtn.textContent = '+ Add Temp';
    }
  }

  quickAddBtn.addEventListener('click', quickAddDish);
  quickAddInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      quickAddDish();
    }
  });

  const searchInput = modal.querySelector('#dish-picker-search');
  if (searchInput) {
    searchInput.addEventListener('input', () => {
      const query = searchInput.value.toLowerCase();
      modal.querySelectorAll('.mb-picker-item').forEach(item => {
        const name = item.querySelector('strong').textContent.toLowerCase();
        item.style.display = name.includes(query) ? '' : 'none';
      });
    });
  }

  modal.querySelectorAll('.add-to-menu-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const dishId = btn.dataset.id;
      try {
        await addDishToMenu(menuId, { dish_id: parseInt(dishId), servings: 1, course_id: targetCourseId || null });
        btn.textContent = 'Added';
        btn.disabled = true;
        btn.classList.remove('btn-primary');
        ctx.menu = await getMenu(menuId);
        showToast('Dish added');
      } catch (err) {
        console.warn('Add dish to menu failed:', err);
        showToast('Could not add dish. Please try again.', 'error');
      }
    });
  });

  const origClose = modal.querySelector('.modal-close');
  origClose.addEventListener('click', () => ctx.render(), { once: true });
}

// ---- Main Export ----

export async function renderMenuBuilder(container, menuId) {
  container.innerHTML = loadingHTML('Loading menu...');

  let menu;
  try {
    menu = await getMenu(menuId);
  } catch (err) {
    console.warn('Load menu failed:', err);
    container.innerHTML = '<div class="error">Could not load menu. Please try again.</div>';
    return;
  }

  // Shared context object allows extracted functions to read/write menu and trigger re-render
  const ctx = { menu, render };

  let disposed = false;

  // Saves re-render the whole page. Remember which field the chef is typing
  // in (and what they typed) so a save or a sync from another device does not
  // pull the keyboard away or wipe a half-written note.
  const KEYED_FIELDS = ['mb-servings-input', 'mb-portion-target', 'mc-dish-note-textarea', 'mc-course-note-textarea', 'allergen-cover-count'];
  function captureFocus() {
    const el = document.activeElement;
    if (!el || !container.contains(el) || !('value' in el)) return null;
    let selector = null;
    if (el.id) {
      selector = '#' + CSS.escape(el.id);
    } else {
      const cls = KEYED_FIELDS.find(c => el.classList.contains(c));
      const attr = ['dish', 'courseId', 'allergen'].find(k => el.dataset[k] !== undefined);
      if (cls && attr) {
        const name = attr === 'courseId' ? 'course-id' : attr;
        selector = `.${cls}[data-${name}="${CSS.escape(el.dataset[attr])}"]`;
      }
    }
    if (!selector) return null;
    let start = null;
    let end = null;
    try { start = el.selectionStart; end = el.selectionEnd; } catch { /* number inputs */ }
    return { selector, value: el.value, start, end };
  }
  function restoreFocus(saved) {
    if (!saved) return;
    const el = container.querySelector(saved.selector);
    if (!el) return;
    el.closest('.mc-dish-note-area, .mc-course-note-area')?.classList.add('mc-note-open');
    el.value = saved.value;
    el.focus({ preventScroll: true });
    if (saved.start !== null) {
      try { el.setSelectionRange(saved.start, saved.end); } catch { /* number inputs */ }
    }
  }

  function render() {
    // A save can finish after the chef has moved to another page.
    if (disposed) return;
    const focused = captureFocus();
    const state = parseMenuState(ctx.menu);
    container.innerHTML = buildMenuBuilderHTML(ctx.menu, state);

    // ---- Wire up events ----
    setupServiceStyleToggle(container, menuId, ctx);
    setupBatchLabelInput(container, menuId, ctx);
    setupEditMenuModal(container, menuId, state.isHouse, ctx);
    setupScheduleDayToggles(container, menuId, state.isHouse, state.scheduleDays, ctx);
    setupAllergyToggles(container, menuId, ctx);
    setupHeaderActions(container, menuId, state.isHouse, ctx);
    setupServingsControls(container, menuId, ctx);
    setupDishNotes(container, menuId, ctx);
    setupDishRowActions(container, menuId, ctx);
    setupCourseManagement(container, menuId, state.courses, state.isCoursed, state.styleLabel, ctx);
    setupDragDrop(container, menuId, ctx);
    restoreFocus(focused);
  }

  // Real-time sync listeners
  const onMenuUpdate = async (e) => {
    if (e.detail && String(e.detail.id) === String(menuId)) {
      try {
        ctx.menu = await getMenu(menuId);
        render();
      } catch { /* ignore */ }
    }
  };
  window.addEventListener('sync:menu_updated', onMenuUpdate);
  const cleanup = () => {
    disposed = true;
    window.removeEventListener('sync:menu_updated', onMenuUpdate);
    window.removeEventListener('hashchange', cleanup);
  };
  window.addEventListener('hashchange', cleanup);

  render();
}
