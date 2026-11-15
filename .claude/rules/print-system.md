---
globs: ["public/js/utils/printSheet.js", "public/js/pages/dishView.js", "public/js/pages/menuBuilder.js", "public/js/pages/shoppingList.js", "public/js/pages/chefsheet.js"]
---
# Print System — iOS-Critical Rules

Printing is used daily in a professional kitchen. `printSheet({ title, body })` (`public/js/utils/printSheet.js`) shows `body` as an in-page preview with Close / Print buttons, hides everything else, and prints. **Any change must be tested on a real iOS device** (Safari and the home-screen PWA).

## iOS constraints (non-negotiable)
1. **NEVER `position: fixed`** on the print overlay. Use `position: static` in normal flow.
2. **NEVER `overflow: auto/scroll`** on the overlay or anything inside it. iOS clips to the scroll viewport.
3. **NEVER rely solely on `@media print`**. The toolbar is hidden by the `.ps-printing` class as well as by `@media print`.
4. **Always hide siblings unconditionally** — `body > *:not(#ps-print-overlay) { display: none !important; }` in all media.
5. **On iOS, call `window.print()` only synchronously inside the Print tap handler.** No `await`, timer or `requestAnimationFrame` between the tap and the call — a print without a user gesture is blocked or prompts. Desktop auto-opens the dialog; iOS waits for the tap.
6. **NEVER remove the overlay on a timer or on `afterprint` on iOS.** iOS re-renders the page while the print dialog is open; if the sheet is gone it prints the app. The sheet stays until Close (or Back).
7. **NEVER use `window.open()` or an iframe** for print — blocked / prints the parent page in iOS Safari and the PWA.
8. **Scroll to top** before showing the overlay.

## Sheet content
- Pages build an HTML **fragment** from the shared `ps-` classes and helpers exported by `printSheet.js` (`sheetHead`, `sheetSection`, `sheetChips`, `sheetSteps`, `sheetSubstitutions`, `shoppingTable`). Do not pass a full HTML document or a `<style>` block.
- The overlay applies `all: revert` to everything inside it, so **no app CSS reaches a sheet** (including dark-mode colours). Style sheets only through the ID-scoped `ps-` rules in `SHEET_CSS`; add a new `ps-` class there if a sheet needs one.
- Layout is **blocks and tables only** — no flex or grid inside a sheet (WebKit does not paginate them reliably).
- Emphasis is **rules and font weight, never background fills** (browsers drop backgrounds when printing). Sizes are in `pt`/`mm`.
- Only font weights that ship in `public/fonts` (Plex Sans 400/500/600, Plex Mono 500, Fraunces variable).
- Do not set `@page { size }` — kitchens print on both Letter and A4.
- `escapeHtml()` every user string, as everywhere else. `sheetHead`'s `kind`/`title` are escaped for you; its `meta` entries are HTML.
