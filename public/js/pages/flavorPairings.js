import { FLAVOR_PAIRINGS, CATEGORIES } from '../data/flavorPairings.js';

export function renderFlavorPairings(container) {
  let selectedItem = null;
  let filterCategory = '';
  let searchQuery = '';
  let navHistory = [];

  container.innerHTML = `
    <div class="page-header">
      <h1>Flavor Pairings</h1>
    </div>
    <p class="fp-subtitle">
      Based on general culinary knowledge and classic flavor principles.
      Use alongside resources like <em>The Flavor Bible</em> for deeper exploration.
    </p>

    <div class="fp-controls">
      <input type="text" id="fp-search" class="input" placeholder="Search ingredients...">
      <div class="fp-category-bar" id="fp-categories">
        <button class="fp-cat-btn active" data-cat="">All</button>
        ${CATEGORIES.map(c => `<button class="fp-cat-btn" data-cat="${c}">${c}</button>`).join('')}
      </div>
    </div>

    <div class="fp-ingredient-strip" id="fp-strip"></div>

    <div class="fp-detail" id="fp-detail">
      <div class="fp-detail-placeholder">
        <p>Pick an ingredient above to see what it pairs with.</p>
      </div>
    </div>
  `;

  const stripEl = container.querySelector('#fp-strip');
  const detailEl = container.querySelector('#fp-detail');

  // Convert vertical scroll to horizontal scroll when hovering the strip
  stripEl.addEventListener('wheel', (e) => {
    if (e.deltaY !== 0) {
      e.preventDefault();
      stripEl.scrollLeft += e.deltaY;
    }
  }, { passive: false });

  // ── Ingredient strip ─────────────────────────────────────────────────────────

  function ingredientChipHtml(item) {
    const isActive = selectedItem?.id === item.id;
    return `<button
      class="fp-ingredient-chip${isActive ? ' active' : ''}"
      data-id="${item.id}"
      aria-pressed="${isActive}"
    >${item.name}</button>`;
  }

  function renderStrip() {
    let items = FLAVOR_PAIRINGS;
    if (filterCategory) items = items.filter(p => p.category === filterCategory);
    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      items = items.filter(p =>
        p.name.toLowerCase().includes(q) ||
        p.pairings.some(pair => pair.toLowerCase().includes(q))
      );
    }

    if (!items.length) {
      stripEl.innerHTML = '<div class="fp-empty">No results found.</div>';
      return;
    }

    if (!filterCategory && !searchQuery) {
      // Grouped by category — each group gets a label + a row of chips
      const grouped = {};
      for (const item of items) {
        if (!grouped[item.category]) grouped[item.category] = [];
        grouped[item.category].push(item);
      }
      stripEl.innerHTML = Object.entries(grouped).map(([cat, catItems]) => `
        <div class="fp-strip-group">
          <div class="fp-strip-label">${cat}</div>
          <div class="fp-strip-chips">
            ${catItems.map(item => ingredientChipHtml(item)).join('')}
          </div>
        </div>
      `).join('');
    } else {
      // Flat chip row for filtered / search results
      stripEl.innerHTML = `<div class="fp-strip-group-flat">
        ${items.map(item => ingredientChipHtml(item)).join('')}
      </div>`;
    }

    stripEl.querySelectorAll('.fp-ingredient-chip').forEach(btn => {
      btn.addEventListener('click', () => {
        navHistory = [];
        selectedItem = FLAVOR_PAIRINGS.find(p => p.id === btn.dataset.id);
        updateActiveChips();
        renderDetail();
        // Scroll detail panel into view smoothly
        detailEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });
    });
  }

  function updateActiveChips() {
    stripEl.querySelectorAll('.fp-ingredient-chip').forEach(btn => {
      const isActive = btn.dataset.id === selectedItem?.id;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-pressed', String(isActive));
    });
  }

  // ── Detail panel ─────────────────────────────────────────────────────────────

  function renderDetail() {
    if (!selectedItem) {
      detailEl.innerHTML = `
        <div class="fp-detail-placeholder">
          <p>Pick an ingredient above to see what it pairs with.</p>
        </div>`;
      return;
    }

    const item = selectedItem;
    const prevItem = navHistory.length ? navHistory[navHistory.length - 1] : null;

    detailEl.innerHTML = `
      ${prevItem ? `
        <div class="fp-breadcrumb">
          <button class="fp-back-btn" id="fp-back-btn">← Back to ${prevItem.name}</button>
        </div>
      ` : ''}

      <div class="fp-detail-header">
        <div class="fp-detail-cat">${item.category}</div>
        <div class="fp-detail-name">${item.name}</div>
      </div>

      ${item.flavor_profile?.length ? `
        <div class="fp-section">
          <h3>Flavor Profile</h3>
          <div class="fp-flavor-tags">
            ${item.flavor_profile.map(f => `
              <span class="fp-flavor-tag">${f}</span>
            `).join('')}
          </div>
        </div>
      ` : ''}

      ${item.notes ? `
        <div class="fp-section">
          <p class="fp-notes">${item.notes}</p>
        </div>
      ` : ''}

      <div class="fp-section">
        <h3>Pairs Well With</h3>
        <div class="fp-pairings-grid">
          ${item.pairings.map(pair => {
            const linked = FLAVOR_PAIRINGS.find(p =>
              p.name.toLowerCase() === pair.toLowerCase() ||
              p.id === pair.toLowerCase().replace(/\s+/g, '-')
            );
            return `<button
              class="fp-pairing-chip${linked ? ' has-detail' : ''}"
              data-id="${linked?.id || ''}"
              ${linked ? '' : 'disabled'}
            >${pair}${linked ? '<span class="fp-chip-arrow">→</span>' : ''}</button>`;
          }).join('')}
        </div>
      </div>
    `;

    detailEl.querySelector('#fp-back-btn')?.addEventListener('click', () => {
      selectedItem = navHistory.pop();
      updateActiveChips();
      renderDetail();
    });

    detailEl.querySelectorAll('.fp-pairing-chip.has-detail').forEach(chip => {
      chip.addEventListener('click', () => {
        const next = FLAVOR_PAIRINGS.find(p => p.id === chip.dataset.id);
        if (!next) return;
        navHistory.push(item);
        selectedItem = next;
        updateActiveChips();
        renderDetail();
        detailEl.scrollTop = 0;
      });
    });
  }

  // ── Events ───────────────────────────────────────────────────────────────────

  container.querySelector('#fp-search').addEventListener('input', (e) => {
    searchQuery = e.target.value;
    renderStrip();
  });

  container.querySelector('#fp-categories').addEventListener('click', (e) => {
    const btn = e.target.closest('.fp-cat-btn');
    if (!btn) return;
    filterCategory = btn.dataset.cat;
    container.querySelectorAll('.fp-cat-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    renderStrip();
  });

  renderStrip();
  renderDetail();
}
