# Collector 1.3.0: Eclair speed, multi-tab, simple side panel (approved 2026-12-18)

Goal: collect as fast as Eclair, stay accurate, and make the side panel one field + Start.

## Why 1.2.0 was slow
- 4–9 s random gap before every panel read and every scroll (Eclair: 1.2 s).
- Panel reads clicked cards in the search tab, up to 8 per step, so the list waited 40–100 s per step.
- A forced 60–120 s breather every 25–40 panels, even when Google was calm.
- Max 2 search tabs and no separate detail tab.
- Several storage reads per lead (guard check per record).

## Targets
- 60 leads from one search in under 3 minutes; ~150 leads in 5 minutes with parallel searches.
- At least 90% of leads with a verified phone and full address; zero cross-job duplicates.
- Side panel: three cards (Start, Live, Latest leads); everything else on a Settings page.

## Decisions (owner approved the recommended options)
- Eclair pace with automatic slow-down ("heat"); blocks still pause for a human, never bypassed.
- Default 2 search tabs (setting 1–3).
- Remove "Suggest searches / Depth" and "Manual query source"; one-field start + auto-expand replace them.

## Phases
- [x] **1. Speed**: adaptive heat pacing (`lib/guard.js` `nextHeat`, `paceBounds`), detail lane
      (second tab reads place pages from a queue, falls back to in-tab clicks after 3 failures),
      one guard check per step.
- [x] **6. Simple side panel**: one-field start ("dentists in Lahore"), chips, How many, Live tab
      rows, Latest leads, Settings page for everything else; from-country auto from timezone.
- [ ] **2. Multi-tab**: tab-count setting (1–3, default 2) ✓ done with phase 6; tidy worker windows/tab group.
- [x] **3. Robustness**: recover-before-pause ladder (re-scroll, reload, reopen) for
      not-ready/stuck/hidden.
- [x] **4. Accuracy**: skip places already collected in earlier jobs before opening them;
      per-lead quality badge (complete / partial / review).
- [ ] **5. Automation**: auto-expand related searches from packs, auto CRM sync when connected,
      finish notification with counts.
- [ ] **7. Release**: tests, live comparison against Eclair on 3 searches, README, CRM snapshot.

## Log
- 2026-12-18: Phase 1 shipped (1.3.0 in progress). 184 tests pass.
- 2026-12-18: Phase 6 shipped: three-card panel, settings.html, `parseQuickQuery`/`relatedKeywords`/`quickJobs`/`countryFromTimezone` in lib/queue.js, `settings.maxTabs` honoured. 191 tests pass.
- 2026-12-18: Phases 3 and 4 shipped: two automatic reloads before a pause; places checked in the last 30 days are not reopened and keep `fresh`. 193 tests pass.
