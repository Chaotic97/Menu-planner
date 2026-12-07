import { uploadChefSheet, getChefSheetHistory, deleteChefSheet } from '../api.js';
import { showToast } from '../components/toast.js';
import { createActionMenu } from '../components/actionMenu.js';
import { escapeHtml } from '../utils/escapeHtml.js';
import { printSheet } from '../utils/printSheet.js';
import { loadingHTML } from '../utils/loadingState.js';
import { todayStr, parseLocalDate } from '../utils/dates.js';

function statusBadge(status) {
  const colors = { pending: '#546e7a', parsed: '#2e7d32', confirmed: '#1565c0', failed: '#c62828' };
  const color = colors[status] || '#546e7a';
  return `<span class="cs-status-badge" style="background: ${color}">${escapeHtml(status)}</span>`;
}

// One page of ruled paper. 24 lines at 8mm fits both Letter and A4.
function buildPrintTemplate() {
  return `
    <div class="ps-head">
      <div class="ps-kind">Write clearly &middot; one item per line</div>
      <div class="ps-title">ChefSheet</div>
    </div>
    <table class="ps-fields"><tbody><tr>
      <td><span class="ps-label">Date</span><div class="ps-field-line">${escapeHtml(todayStr())}</div></td>
      <td><span class="ps-label">Shift</span><div class="ps-field-line"></div></td>
      <td><span class="ps-label">Chef</span><div class="ps-field-line"></div></td>
    </tr></tbody></table>
    ${'<div class="ps-rule"></div>'.repeat(24)}
    <div class="ps-foot">PlateStack ChefSheet &middot; photograph this page in the app to digitise it</div>
  `;
}

export async function renderChefSheet(container) {
  container.innerHTML = `
    <div class="page-header">
      <h1>ChefSheet</h1>
    </div>

    <div class="cs-actions-grid">
      <div class="cs-action-card" id="cs-print-card">
        <div class="cs-action-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" width="40" height="40">
            <polyline points="6 9 6 2 18 2 18 9"/>
            <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/>
            <rect x="6" y="14" width="12" height="8"/>
          </svg>
        </div>
        <h3>Print Template</h3>
        <p>Print a blank ChefSheet to write on during service</p>
      </div>

      <div class="cs-action-card" id="cs-upload-card">
        <div class="cs-action-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" width="40" height="40">
            <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>
            <circle cx="12" cy="13" r="4"/>
          </svg>
        </div>
        <h3>Upload &amp; Scan</h3>
        <p>Take a photo of a completed ChefSheet to digitize it</p>
        <input type="file" id="cs-file-input" accept="image/*" capture="environment" style="display:none">
      </div>
    </div>

    <div id="cs-upload-progress" class="cs-upload-progress" style="display:none">
      <div class="cs-upload-spinner"></div>
      <p>Scanning your ChefSheet...</p>
      <p class="cs-upload-hint">Claude is reading your handwriting. This may take 15–30 seconds.</p>
    </div>

    <div class="cs-history-section">
      <h2>Recent Sheets</h2>
      <div id="cs-history-list">${loadingHTML()}</div>
    </div>
  `;

  // Print template
  container.querySelector('#cs-print-card').addEventListener('click', () => {
    printSheet({ title: 'ChefSheet', body: buildPrintTemplate() });
  });

  // Upload flow
  const uploadCard = container.querySelector('#cs-upload-card');
  const fileInput = container.querySelector('#cs-file-input');
  const progressEl = container.querySelector('#cs-upload-progress');

  uploadCard.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files[0];
    if (!file) return;

    progressEl.style.display = '';
    uploadCard.style.display = 'none';

    try {
      const formData = new FormData();
      formData.append('photo', file);
      const result = await uploadChefSheet(formData);
      window.location.hash = `#/chefsheet/${result.id}`;
    } catch (err) {
      showToast(err.message || 'Upload failed', 'error');
      progressEl.style.display = 'none';
      uploadCard.style.display = '';
    }

    fileInput.value = '';
  });

  // Load history
  await loadHistory(container);

  // Sync cleanup
  const syncHandler = () => loadHistory(container);
  window.addEventListener('sync:chefsheet_parsed', syncHandler);
  window.addEventListener('sync:chefsheet_confirmed', syncHandler);
  const cleanup = () => {
    window.removeEventListener('sync:chefsheet_parsed', syncHandler);
    window.removeEventListener('sync:chefsheet_confirmed', syncHandler);
    window.removeEventListener('hashchange', cleanup);
  };
  window.addEventListener('hashchange', cleanup);
}

async function loadHistory(container) {
  const listEl = container.querySelector('#cs-history-list');
  if (!listEl) return;

  try {
    const sheets = await getChefSheetHistory();
    if (!sheets.length) {
      listEl.innerHTML = '<p class="empty-message">No ChefSheets yet. Print a template and get started!</p>';
      return;
    }

    listEl.innerHTML = sheets.map(s => {
      const date = parseLocalDate(s.sheet_date).toLocaleDateString(undefined, {
        weekday: 'short', month: 'short', day: 'numeric',
      });
      return `
        <div class="cs-history-item" data-id="${s.id}">
          <div class="cs-history-info">
            <span class="cs-history-date">${escapeHtml(date)}</span>
            ${statusBadge(s.status)}
          </div>
          <div class="cs-history-actions">
            ${s.status === 'parsed' ? `<a href="#/chefsheet/${s.id}" class="btn btn-sm btn-primary">Review</a>` : ''}
            ${s.status === 'confirmed' ? `<a href="#/chefsheet/${s.id}" class="btn btn-sm">View</a>` : ''}
          </div>
        </div>
      `;
    }).join('');

    // Add delete via action menu on each item
    listEl.querySelectorAll('.cs-history-item').forEach(item => {
      const id = item.dataset.id;
      const actionsDiv = item.querySelector('.cs-history-actions');
      const menuBtn = createActionMenu([{
        label: 'Delete',
        danger: true,
        onClick: async () => {
          try {
            await deleteChefSheet(id);
            showToast('ChefSheet deleted', 'success');
            loadHistory(container);
          } catch (err) {
            showToast(err.message, 'error');
          }
        },
      }]);
      actionsDiv.appendChild(menuBtn);
    });
  } catch (err) {
    listEl.innerHTML = `<p class="empty-message">Failed to load history</p>`;
  }
}
