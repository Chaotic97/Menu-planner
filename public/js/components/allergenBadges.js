import { ALLERGEN_INFO } from '../data/allergenKeywords.js';
import { escapeHtml } from '../utils/escapeHtml.js';

export function renderAllergenBadges(allergens, compact = false) {
  if (!allergens || !allergens.length) return '';

  const items = allergens.map(a => {
    const name = typeof a === 'string' ? a : a.allergen;
    const info = ALLERGEN_INFO[name] || { label: name, color: '#999' };
    const source = typeof a === 'object' ? a.source : null;
    // 'ai' = suggested by Claude through the connector, not yet confirmed by the chef
    const cls = `allergen-badge${compact ? ' compact' : ''}${source === 'ai' ? ' allergen-badge--ai' : ''}`;
    const label = escapeHtml(info.label);
    const note = source === 'manual' ? ' (manual)' : source === 'ai' ? ' (suggested by Claude, not yet confirmed)' : '';
    return `<span class="${cls} allergen-${name}" title="${label}${note}">${label}${source === 'ai' ? '<span class="allergen-badge-ai" aria-hidden="true">?</span>' : ''}</span>`;
  });

  return `<div class="allergen-badges">${items.join('')}</div>`;
}
