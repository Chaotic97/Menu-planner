/**
 * Print system.
 *
 *   printSheet({ title, body })
 *
 * Shows `body` (an HTML fragment built from the `ps-` classes below) as a
 * full-page preview with Close / Print buttons, and prints it.
 *
 * Why it is built this way — every point is an iOS Safari / home-screen-PWA
 * failure that has bitten this app before:
 *
 *  - In-page overlay, never window.open() or an iframe (blocked / prints the
 *    parent page on iOS).
 *  - The overlay is position: static in normal flow and every other child of
 *    <body> is display: none in ALL media, so the document being printed is
 *    the sheet and nothing else. No fixed positioning, no scroll containers.
 *  - On iOS window.print() is only called synchronously from the Print tap.
 *    Printing without a user gesture (e.g. after a fetch) is blocked or
 *    prompts, which is why sheets used to "do nothing" intermittently.
 *  - Nothing ever removes the sheet on a timer or on `afterprint` on iOS:
 *    iOS re-renders the page while the print dialog is open, so the sheet has
 *    to stay until the chef closes it.
 *  - The sheet does not inherit the app's look. `all: revert` strips every app
 *    rule (including dark-mode colours, which used to print as pale text on
 *    white paper) and the sheet is styled only by the ID-scoped rules here.
 *  - Layout is blocks and tables only. WebKit does not paginate flex/grid
 *    containers reliably. Emphasis is rules and weight, never background
 *    fills, because browsers drop backgrounds when printing.
 */
import { escapeHtml } from './escapeHtml.js';

const OVERLAY_ID = 'ps-print-overlay';

const SHEET_CSS = `
  @page { margin: 12mm; }

  body > *:not(#${OVERLAY_ID}) { display: none !important; }

  html.ps-open,
  html.ps-open body {
    height: auto !important;
    min-height: 0 !important;
    overflow: visible !important;
    background: #fff !important;
    padding: 0 !important;
    margin: 0 !important;
  }

  #${OVERLAY_ID} {
    position: static;
    display: block;
    box-sizing: border-box;
    max-width: 190mm;
    margin: 0 auto;
    padding: 0 16px 40px;
    background: #fff;
    color: #111;
    color-scheme: light;
    font-family: 'IBM Plex Sans', -apple-system, 'Helvetica Neue', Arial, sans-serif;
    font-size: 10.5pt;
    font-weight: 400;
    line-height: 1.4;
    font-variant-numeric: tabular-nums;
    text-align: left;
    -webkit-text-size-adjust: 100%;
    transform: none !important;
    contain: none !important;
  }
  #${OVERLAY_ID} * { all: revert; box-sizing: border-box; }

  /* --- Toolbar (screen only) --- */
  #${OVERLAY_ID} .ps-toolbar {
    position: sticky;
    top: 0;
    z-index: 1;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: calc(10px + env(safe-area-inset-top, 0px)) 0 10px;
    margin-bottom: 16px;
    background: #fff;
    border-bottom: 1px solid #d5d2ca;
  }
  #${OVERLAY_ID} .ps-toolbar-title {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 13px;
    color: #555;
  }
  #${OVERLAY_ID} .ps-btn {
    flex: none;
    min-height: 44px;
    padding: 0 20px;
    border-radius: 6px;
    border: 1px solid #111;
    font-family: inherit;
    font-size: 15px;
    font-weight: 600;
    line-height: 1;
    cursor: pointer;
    -webkit-appearance: none;
    appearance: none;
    -webkit-tap-highlight-color: transparent;
  }
  #${OVERLAY_ID} .ps-close-btn { background: #fff; color: #111; border-color: #b5b2aa; }
  #${OVERLAY_ID} .ps-print-btn { background: #111; color: #fff; }
  #${OVERLAY_ID} .ps-unavailable {
    margin: 0 0 16px;
    padding: 8px 10px;
    border: 1px solid #111;
    font-size: 13px;
  }
  #${OVERLAY_ID}.ps-printing .ps-toolbar,
  #${OVERLAY_ID}.ps-printing .ps-unavailable { display: none; }

  /* --- Sheet header --- */
  #${OVERLAY_ID} .ps-head { border-bottom: 1.5pt solid #111; padding-bottom: 6pt; margin-bottom: 10pt; }
  #${OVERLAY_ID} .ps-kind,
  #${OVERLAY_ID} .ps-label,
  #${OVERLAY_ID} .ps-section,
  #${OVERLAY_ID} .ps-pos,
  #${OVERLAY_ID} .ps-chip,
  #${OVERLAY_ID} .ps-table th {
    font-family: 'IBM Plex Mono', ui-monospace, Menlo, Consolas, monospace;
    font-weight: 500;
    text-transform: uppercase;
    letter-spacing: 0.1em;
  }
  #${OVERLAY_ID} .ps-kind { font-size: 7.5pt; color: #444; }
  #${OVERLAY_ID} .ps-date { float: right; }
  #${OVERLAY_ID} .ps-title {
    font-family: 'Fraunces', Georgia, 'Times New Roman', serif;
    font-size: 20pt;
    font-weight: 600;
    line-height: 1.15;
    margin: 3pt 0 2pt;
  }
  #${OVERLAY_ID} .ps-meta { font-size: 9.5pt; color: #333; }
  #${OVERLAY_ID} .ps-meta span + span::before { content: '\\00a0\\00b7\\00a0'; color: #888; font-weight: 400; }
  #${OVERLAY_ID} .ps-strong { font-weight: 600; color: #111; }

  /* --- Blocks --- */
  #${OVERLAY_ID} .ps-alert {
    border: 1.5pt solid #111;
    padding: 5pt 8pt;
    margin: 0 0 10pt;
    font-size: 10.5pt;
    font-weight: 600;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  #${OVERLAY_ID} .ps-label { display: block; font-size: 7pt; color: #555; margin-bottom: 2pt; }
  #${OVERLAY_ID} .ps-section {
    font-size: 8pt;
    color: #111;
    border-bottom: 0.75pt solid #111;
    padding-bottom: 2pt;
    margin: 14pt 0 6pt;
    break-after: avoid;
    page-break-after: avoid;
  }
  #${OVERLAY_ID} .ps-text { margin: 0 0 8pt; }
  #${OVERLAY_ID} .ps-chips { margin: 0 0 6pt; }
  #${OVERLAY_ID} .ps-chip {
    display: inline-block;
    border: 1pt solid #111;
    border-radius: 2pt;
    padding: 1pt 5pt;
    margin: 0 3pt 3pt 0;
    font-size: 7.5pt;
    letter-spacing: 0.06em;
  }
  #${OVERLAY_ID} .ps-note {
    border-left: 2pt solid #111;
    padding: 1pt 0 1pt 8pt;
    margin: 0 0 8pt;
    white-space: pre-line;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  #${OVERLAY_ID} .ps-muted { color: #555; font-size: 8.5pt; }
  #${OVERLAY_ID} .ps-empty { color: #555; font-style: italic; margin: 6pt 0; }
  #${OVERLAY_ID} .ps-list { list-style: none; margin: 0 0 8pt; padding: 0; }
  #${OVERLAY_ID} .ps-list li { padding: 2.5pt 0; border-bottom: 0.5pt solid #bbb; font-weight: 600; }

  /* --- Tables --- */
  #${OVERLAY_ID} .ps-table { width: 100%; border-collapse: collapse; margin: 0 0 10pt; font-size: 10pt; }
  #${OVERLAY_ID} .ps-table thead { display: table-header-group; }
  #${OVERLAY_ID} .ps-table tr { break-inside: avoid; page-break-inside: avoid; }
  #${OVERLAY_ID} .ps-table th {
    text-align: left;
    font-size: 7pt;
    color: #555;
    padding: 3pt 8pt 3pt 0;
    border-bottom: 0.75pt solid #111;
  }
  #${OVERLAY_ID} .ps-table td {
    padding: 3.5pt 8pt 3.5pt 0;
    border-bottom: 0.5pt solid #bbb;
    vertical-align: top;
  }
  #${OVERLAY_ID} .ps-table .ps-num { text-align: right; white-space: nowrap; }
  #${OVERLAY_ID} .ps-table th:last-child,
  #${OVERLAY_ID} .ps-table td:last-child { padding-right: 0; }
  #${OVERLAY_ID} .ps-table .ps-group td { font-weight: 600; padding-top: 9pt; border-bottom: 0.75pt solid #111; }
  #${OVERLAY_ID} .ps-table .ps-total td { font-weight: 600; border-top: 1pt solid #111; border-bottom: 0; }
  #${OVERLAY_ID} .ps-table .ps-check { width: 16pt; }
  #${OVERLAY_ID} .ps-table .ps-name { width: 34%; }
  #${OVERLAY_ID} .ps-box {
    display: inline-block;
    width: 9pt;
    height: 9pt;
    border: 0.75pt solid #111;
    vertical-align: -1pt;
  }

  /* --- Numbered steps --- */
  #${OVERLAY_ID} .ps-steps { width: 100%; border-collapse: collapse; margin: 0 0 8pt; }
  #${OVERLAY_ID} .ps-steps tr { break-inside: avoid; page-break-inside: avoid; }
  #${OVERLAY_ID} .ps-steps td { padding: 2pt 0; vertical-align: top; }
  #${OVERLAY_ID} .ps-steps .ps-step-n { width: 18pt; font-weight: 600; }
  #${OVERLAY_ID} .ps-steps .ps-step-head td { font-weight: 600; padding-top: 7pt; }

  /* --- Menu sheets --- */
  #${OVERLAY_ID} .ps-course {
    font-family: 'Fraunces', Georgia, 'Times New Roman', serif;
    font-size: 13pt;
    font-weight: 600;
    margin: 16pt 0 0;
    padding-bottom: 3pt;
    border-bottom: 1pt solid #111;
    break-after: avoid;
    page-break-after: avoid;
  }
  #${OVERLAY_ID} .ps-course-note { font-style: italic; color: #333; margin: 4pt 0 0; }
  #${OVERLAY_ID} .ps-dish { padding: 8pt 0; border-bottom: 0.5pt solid #999; }
  #${OVERLAY_ID} .ps-dish.ps-keep { break-inside: avoid; page-break-inside: avoid; }
  #${OVERLAY_ID} .ps-pos { font-size: 7pt; color: #555; }
  #${OVERLAY_ID} .ps-dish-name {
    font-family: 'Fraunces', Georgia, 'Times New Roman', serif;
    font-size: 12.5pt;
    font-weight: 600;
    margin: 1pt 0 4pt;
    break-after: avoid;
    page-break-after: avoid;
  }
  #${OVERLAY_ID} .ps-dish-qty { font-family: 'IBM Plex Sans', -apple-system, 'Helvetica Neue', Arial, sans-serif; font-size: 10pt; font-weight: 400; }

  /* --- Sign-off lines, write-in fields, ruled paper --- */
  #${OVERLAY_ID} .ps-sign { margin-top: 26pt; break-inside: avoid; page-break-inside: avoid; }
  #${OVERLAY_ID} .ps-sign-line { margin-bottom: 20pt; }
  #${OVERLAY_ID} .ps-sign-line span { display: inline-block; width: 62mm; margin-left: 6pt; border-bottom: 0.75pt solid #111; }
  #${OVERLAY_ID} .ps-fields { width: 100%; border-collapse: separate; border-spacing: 0; margin: 0 0 4pt; }
  #${OVERLAY_ID} .ps-fields td { width: 33%; padding: 0 10pt 0 0; vertical-align: bottom; }
  #${OVERLAY_ID} .ps-fields td:last-child { padding-right: 0; }
  #${OVERLAY_ID} .ps-field-line { height: 15pt; border-bottom: 0.75pt solid #111; font-size: 11pt; }
  #${OVERLAY_ID} .ps-rule { height: 8mm; border-bottom: 0.5pt solid #999; }
  #${OVERLAY_ID} .ps-foot { margin-top: 10pt; font-size: 8pt; color: #666; text-align: center; }

  @media print {
    #${OVERLAY_ID} { max-width: none; padding: 0; margin: 0; }
    #${OVERLAY_ID} .ps-toolbar,
    #${OVERLAY_ID} .ps-unavailable { display: none !important; }
  }
`;

function isIOSDevice() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

let closeActive = null;

export function printSheet({ title = 'PlateStack', body = '' } = {}) {
  if (closeActive) closeActive();

  const ios = isIOSDevice();
  const canPrint = typeof window.print === 'function';
  const savedScrollX = window.scrollX;
  const savedScrollY = window.scrollY;
  const savedTitle = document.title;

  const style = document.createElement('style');
  style.dataset.ps = 'sheet';
  style.textContent = SHEET_CSS;
  document.head.appendChild(style);

  const overlay = document.createElement('div');
  overlay.id = OVERLAY_ID;
  overlay.innerHTML = `
    <div class="ps-toolbar">
      <button type="button" class="ps-btn ps-close-btn">Close</button>
      <div class="ps-toolbar-title">${escapeHtml(title)}</div>
      ${canPrint ? '<button type="button" class="ps-btn ps-print-btn">Print</button>' : ''}
    </div>
    ${canPrint ? '' : '<div class="ps-unavailable">Printing is not available in this browser. Open PlateStack in Safari or Chrome to print this sheet.</div>'}
    <div class="ps-doc">${body}</div>
  `;
  document.body.appendChild(overlay);
  document.documentElement.classList.add('ps-open');

  // The document title becomes the print job / PDF file name.
  document.title = title;
  window.scrollTo(0, 0);

  // Back (button or swipe) closes the preview instead of leaving the page
  // underneath it.
  let pushedState = false;
  try {
    window.history.pushState({ psPrint: true }, '');
    pushedState = true;
  } catch { /* history unavailable — Close button still works */ }

  let closed = false;
  function close(viaHistory) {
    if (closed) return;
    closed = true;
    closeActive = null;
    window.removeEventListener('popstate', onPopState);
    window.removeEventListener('hashchange', onHashChange);
    window.removeEventListener('afterprint', onAfterPrint);
    document.removeEventListener('keydown', onKeyDown);
    disarmToolbarRestore();
    overlay.remove();
    style.remove();
    document.documentElement.classList.remove('ps-open');
    document.title = savedTitle;
    window.scrollTo(savedScrollX, savedScrollY);
    if (!viaHistory && pushedState && window.history.state && window.history.state.psPrint) {
      window.history.back();
    }
  }
  closeActive = () => close(false);

  function onPopState() { close(true); }
  function onHashChange() { close(true); }
  function onKeyDown(e) { if (e.key === 'Escape') close(false); }

  // Desktop browsers block inside window.print() and then fire afterprint, so
  // the preview can put itself away. iOS fires afterprint before the chef has
  // picked a printer, so there the sheet stays until Close.
  function onAfterPrint() {
    if (ios) return;
    setTimeout(() => close(false), 300);
  }

  // While printing, the toolbar is removed by class as well as by @media
  // print (iOS has been seen to snapshot with screen styles). The next touch
  // on the page brings it back; no touch can reach the page while the print
  // dialog is up.
  const restoreEvents = ['pointerdown', 'touchstart', 'scroll'];
  function restoreToolbar() {
    overlay.classList.remove('ps-printing');
    disarmToolbarRestore();
  }
  function disarmToolbarRestore() {
    for (const evt of restoreEvents) window.removeEventListener(evt, restoreToolbar, true);
  }

  function doPrint() {
    if (closed || !canPrint) return;
    overlay.classList.add('ps-printing');
    void overlay.offsetHeight; // commit layout before the print snapshot
    try {
      window.print();
    } finally {
      if (ios) {
        for (const evt of restoreEvents) window.addEventListener(evt, restoreToolbar, true);
      } else {
        overlay.classList.remove('ps-printing');
      }
    }
  }

  overlay.querySelector('.ps-close-btn').addEventListener('click', () => close(false));
  overlay.querySelector('.ps-print-btn')?.addEventListener('click', doPrint);
  window.addEventListener('popstate', onPopState);
  window.addEventListener('hashchange', onHashChange);
  window.addEventListener('afterprint', onAfterPrint);
  document.addEventListener('keydown', onKeyDown);

  // Desktop: open the print dialog straight away, once fonts and layout have
  // settled. iOS: wait for the Print tap (see header comment).
  if (!ios && canPrint) {
    const fontsReady = document.fonts && document.fonts.ready
      ? Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 800))])
      : Promise.resolve();
    fontsReady.then(() => {
      requestAnimationFrame(() => requestAnimationFrame(doPrint));
    });
  }
}

/* ---------- Building blocks (all return HTML strings) ---------- */

export function printedDate() {
  return new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

/**
 * Sheet header. `kind` and `title` are plain text; `meta` is an array of HTML
 * snippets (escape user text before passing it in).
 */
export function sheetHead({ kind, title, meta = [] }) {
  const items = meta.filter(Boolean);
  return `
    <div class="ps-head">
      <div class="ps-kind"><span class="ps-date">${escapeHtml(printedDate())}</span>${escapeHtml(kind)}</div>
      <div class="ps-title">${escapeHtml(title)}</div>
      ${items.length ? `<div class="ps-meta">${items.map((m) => `<span>${m}</span>`).join('')}</div>` : ''}
    </div>`;
}

export function sheetSection(label) {
  return `<div class="ps-section">${escapeHtml(label)}</div>`;
}

export function sheetChips(labels) {
  // Accepts plain strings or allergen rows ({ allergen, source }).
  const names = (labels || [])
    .map((a) => (a && typeof a === 'object' ? a.allergen : a))
    .filter(Boolean);
  if (!names.length) return '';
  return `<div class="ps-chips">${names.map((a) => `<span class="ps-chip">${escapeHtml(a)}</span>`).join('')}</div>`;
}

/** Numbered steps from direction rows ({ type: 'step' | 'section', text }). */
export function sheetSteps(directions) {
  if (!directions || !directions.length) return '';
  let n = 0;
  const rows = directions.map((d) => {
    if (d.type === 'section') {
      return `<tr class="ps-step-head"><td colspan="2">${escapeHtml(d.text)}</td></tr>`;
    }
    n++;
    return `<tr><td class="ps-step-n">${n}.</td><td>${escapeHtml(d.text)}</td></tr>`;
  });
  return `<table class="ps-steps"><tbody>${rows.join('')}</tbody></table>`;
}

export function sheetSubstitutions(subs) {
  if (!subs || !subs.length) return '';
  return `<div class="ps-note">${subs.map((s) =>
    `<span class="ps-strong">${escapeHtml(s.allergen)}:</span> ${escapeHtml(s.original_ingredient)} &rarr; ${escapeHtml(s.substitute_ingredient)}${s.notes ? ` (${escapeHtml(s.notes)})` : ''}`
  ).join('\n')}</div>`;
}

const money = (n) => (n === null || n === undefined ? '' : `$${Number(n).toFixed(2)}`);
const titleCase = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : '');

/**
 * "1.6 kg" — plus any amounts in units that could not be added to the total
 * ("1.6 kg + 2 bunch"), so nothing drops off the order. Plain text.
 */
export function shoppingQty(item) {
  const parts = [`${item.total_quantity} ${item.unit || ''}`.trim()];
  for (const m of item.mixed_units || []) parts.push(`${m.quantity} ${m.unit || ''}`.trim());
  return parts.join(' + ');
}

/**
 * Shopping table from generateShoppingList() groups.
 *   checks  — leading tick-box column (for walking the store room / market)
 *   usedIn  — trailing "used in" column (headed `usedInLabel`)
 *   total   — estimated total row (number) or null to omit
 */
export function shoppingTable(groups, { checks = false, usedIn = false, usedInLabel = 'Used in', total = null } = {}) {
  const cols = (checks ? 1 : 0) + 3 + (usedIn ? 1 : 0);
  let rows = '';
  for (const g of groups) {
    if (!g.items.length) continue;
    rows += `<tr class="ps-group"><td colspan="${cols}">${escapeHtml(titleCase(g.category))}</td></tr>`;
    for (const item of g.items) {
      rows += `<tr>
        ${checks ? '<td class="ps-check"><span class="ps-box"></span></td>' : ''}
        <td class="ps-name">${escapeHtml(item.ingredient)}</td>
        <td class="ps-num">${escapeHtml(shoppingQty(item))}</td>
        <td class="ps-num">${item.estimated_cost !== null && item.estimated_cost !== undefined ? money(item.estimated_cost) : '&mdash;'}</td>
        ${usedIn ? `<td class="ps-muted">${escapeHtml((item.used_in || []).join(', '))}</td>` : ''}
      </tr>`;
    }
  }
  if (!rows) return '<div class="ps-empty">No items.</div>';
  const totalRow = total === null ? '' : `<tr class="ps-total">
      <td colspan="${checks ? 3 : 2}">Estimated total</td>
      <td class="ps-num">${money(total)}</td>
      ${usedIn ? '<td></td>' : ''}
    </tr>`;
  return `<table class="ps-table">
    <thead><tr>
      ${checks ? '<th class="ps-check"></th>' : ''}
      <th>Ingredient</th><th class="ps-num">Qty</th><th class="ps-num">Est. cost</th>
      ${usedIn ? `<th>${escapeHtml(usedInLabel)}</th>` : ''}
    </tr></thead>
    <tbody>${rows}${totalRow}</tbody>
  </table>`;
}
