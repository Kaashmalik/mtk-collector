# Golden fixtures

Real captured Google pages that the parsers must read correctly before any selector change
ships. When a parse breaks in the wild: **save a new fixture first, make the test fail, then
fix the selector.**

## How to capture (per market)

1. Use the dedicated, **not signed-in** Chrome profile the collector runs under.
2. Open the URL pattern for the market, e.g.
   `https://www.google.com/search?q=pharmacy in Lahore&udm=local&hl=en&gl=PK`
3. Wait for results to render fully (scroll once so cards render).
4. Save the complete page: Ctrl+S → "Webpage, Single File" (or right-click → Save as),
   or open DevTools → Elements → right-click `<html>` → Copy → Copy outerHTML and paste
   into a new file.
5. Save as `tests/fixtures/<cc>-results.html`. Also capture the failure variants when you
   meet them: `<cc>-no-results.html`, `<cc>-sorry.html` (the unusual-traffic page), and a
   place side panel as `<cc>-panel.html`.
6. Scrub: remove nothing structural; feel free to delete tracking pixels/scripts only if the
   file is huge. Do not reformat.

## Current contents

| File | Status | Notes |
|---|---|---|
| `pk-results.html` | **SYNTHETIC — replace with a real capture** | Hand-written to the documented `udm=local` card structure (feed/article cards, `data-item-id` fields, `!8m2!3d!4d` coordinates). Structure-accurate but not a substitute for a live capture; the parse test validates the parser contract against it. |

## Fixture test rules

- Fixtures are parsed by `tests/fixture-dom.js` (minimal DOM shim, no dependencies).
- Field accuracy target: **≥95 %** of fixture-encoded fields per page.
- A fixture that encodes N businesses must yield N records with matching name, phone,
  coordinates, review count, and category.

## Capture checklist for the first live run

- [ ] PK results (pharmacy, Lahore)
- [ ] PK results (tailor, Lahore — Urdu-heavy names)
- [ ] AE results (salon, Dubai)
- [ ] GB results (dental clinic, London)
- [ ] `/sorry/` unusual-traffic page (any market)
- [ ] consent.google.com interstitial (any market)
- [ ] no-results page for a nonsense keyword
