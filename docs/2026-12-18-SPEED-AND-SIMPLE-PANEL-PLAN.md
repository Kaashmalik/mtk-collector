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
- [x] **2. Multi-tab**: tab-count setting (1–3, default 2); each search keeps its own unfocused window
      (Maps stops loading in hidden tabs) and its detail tab sits inside that window.
- [x] **3. Robustness**: recover-before-pause ladder (re-scroll, reload, reopen) for
      not-ready/stuck/hidden.
- [x] **4. Accuracy**: skip places already collected in earlier jobs before opening them;
      per-lead quality badge (complete / partial / review).
- [x] **5. Automation**: auto-expand related searches from packs (panel), auto CRM sync when connected
      (Settings switch, on by default), finish notification with counts.
- [ ] **7. Release**: tests ✓ (195), README ✓, CRM snapshot ✓ (`5679f5f`); **left: live comparison against
      Eclair on 3 searches** (dentists in Lahore, salons in Dubai, plumbers in Manchester).

## Log
- 2026-12-18: Phase 1 shipped (1.3.0 in progress). 184 tests pass.
- 2026-12-18: Phase 6 shipped: three-card panel, settings.html, `parseQuickQuery`/`relatedKeywords`/`quickJobs`/`countryFromTimezone` in lib/queue.js, `settings.maxTabs` honoured. 191 tests pass.
- 2026-12-18: Phases 3 and 4 shipped: two automatic reloads before a pause; places checked in the last 30 days are not reopened and keep `fresh`. 193 tests pass.
- 2026-12-18: Phases 2 and 5 shipped: tab setting, auto CRM sync per finished job, finish notification. 195 tests pass.
- 2026-12-18: README and CRM snapshot updated to 1.3.0. Live Chrome run not done yet.
- 2026-12-18: 1.3.1: several business types × several cities per Start (up to 20 × 10, max 40 searches), MTK Codex city dropdown grouped by country plus "Other city" with a country, typed "How many" (1–300), the chosen lists are remembered. 197 tests pass.
- 2026-12-18: 1.3.2 from the first live run log (Lahore, 2 tabs): a solved CAPTCHA now shortens the 15 min cooldown to a 2 min settle and resumes on its own at a slower pace (heat ≥ 2); an unsolved block keeps the full cooldown, and the second block of the day still stops until tomorrow. In-list panel clicks (10 s timeouts in a hidden Maps window, 35 in one run) stop after two failures per search, keeping card details. The detail lane now logs why it stops. Yelp was considered and dropped: the lead-engine plan excludes it and it has no Pakistan/Gulf coverage. 201 tests pass.
- 2026-12-18: 1.4.0 (client acquisition plan): campaigns.json lanes are side-panel buttons (`MTK.laneDraft`), new **Gulf SMEs** lane (Dubai, Abu Dhabi, Riyadh, Jeddah), and an email-first nudge (`MTK.needsWebsiteEmails`) that turns on website lookups for UK/US/CA with one click. Send to CRM now previews before sending (selected rows, all rows matching the filters, or the side panel's "Send N new leads"), with skip reasons; the filter matcher is shared with the table (`MTK.leadMatches`). 209 tests pass. Live Eclair comparison still pending.
