# Collector 1.2.0 / CRM audit handoff

Full issue register, per-phase status, reproductions, rollout steps and live-scroll
checklist: sibling `mtkcodex/docs/2026-12-16-COLLECTOR-CRM-AUDIT.md`.

## Implemented in this scoped update

- Shared System/Light/Dark and Teal/Blue/Violet appearance on dashboard, sidepanel,
  imports; compact checkbox/radio layout; clearer empty charts.
- Explicit 45-file runtime allowlist and byte-for-byte CRM snapshot generation.
- Source, snapshot and CRM Collector version **1.2.0**.
- Business source and family header; CRM family-aware version warnings keep the
  separate MTK Capture admin extension distinct.
- CRM review-first geography: Pakistan / International / Unknown-country Raw Leads
  views and scoped review counts. Qualify does not auto-promote; Add to CRM carries
  structured country/city/region into existing Leads filters.
- CRM migration **0041_collector_geography.sql** is added, **not applied**.

## Follow-up fixes (after 4754b75)

- **A09 scrolling (likely cause found, live check still needed):** worker tabs were opened
  with `active: false` in the person's window. Chrome pauses rendering in background tabs,
  so Maps never loads the next group; the list looked settled and the job ended as
  `done` with the first ~20 results. Now each worker tab opens as the active tab of its
  own unfocused window (`openWorkerTab`), the content script scrolls whichever element
  really overflows (feed or nearest scrollable ancestor) and reports `moved`, `atBottom`
  and page visibility, and the feed loop never settles on a hidden page or a box that
  could not move: it first tries to un-minimize the window, then pauses the job as
  `feed_tab_hidden` or `feed_scroll_stuck` with an event. "Go to blocked tab" and the new
  "Show Maps window" button bring the window forward, not only the tab.
- **A06:** confirmed suggestions keep source, offering_id, purpose, pack_id/pack_version and
  query_id (`MTK.jobFromSuggestion`); leads inherit offering_id and purpose. The note now
  reports new, already-queued and skipped counts.
- **A05:** website lookups refuse IP literals, local/private names (localhost, .local,
  .internal, .lan, .home.arpa …), non-443 ports and credentials, at the start, on every
  redirect and for contact pages (`MTK.isUnsafeFetchUrl`). DNS rebinding to a private
  address cannot be checked from an extension.
- **A12:** website bodies are streamed with a hard byte cap and the download is cancelled
  past it; every CRM call has a 30 s deadline that reports `timeout`.
- Pacing breather drew two different random numbers and could reach 120.999 s; it now
  draws once (logged length = wait served, 60–120 s). This was the intermittent
  `phase4c` breather test failure.
- Side panel: plain-language job problems, Retry for paused jobs, Continue for partial
  jobs; the job list scrolls in its own box. Dashboard tab bar scrolls sideways on narrow
  windows, the evidence drawer scrolls and locks the page behind it, long text and pre
  views are bounded, and the import preview table scrolls in its own box.

## Remaining issues — no error-free claim

- A02/A04: full evidence/license/purpose persistence, per-item revision receipts,
  protected refreshes in CRM incomplete.
- A09: fix above targets the background-tab cause; confirm in live Chrome. If a job still
  pauses as `feed_scroll_stuck`, copy diagnostics (scroll_top, scrollable) from the event log.
- A10: normal completion/Stop/Cancel already close owned tabs, but live/restart
  cleanup needs verification. Keep human challenge/diagnostic tabs intentionally;
  never close unrelated tabs or disguise parser failure as completion.
- A11: dedicated detail tab pending. Panel pacing can cause visible pauses, not a
  proven diagnosis of the reported live failure.
- A13/Phase 9: approvals/referrals, full accessibility, real worker-kill/download
  drills and live accuracy/pilot/release validation pending.

## Validation

- Collector Node: **180 passed, 0 failed** (after the follow-up fixes; 168 at 4754b75).
- CRM Vitest: **1,115 passed / 139 files**; TypeScript no errors.
- Native Chrome 159 localhost fixture smoke passed: migration/10k paging/filtering,
  keyboard/focus, views, themes, Search DOM and import replay. Latest page-read p95
  **35.1 ms**, 20 samples. Not live Google/CRM or MV3 worker-lifecycle verification.
- Snapshot: **45 runtime files, zero differences**.
- No production SQL migration, deployment, outreach or live capture performed.

Update canonical source first; regenerate the CRM snapshot second. Never package
`.git`, tests, private files or node_modules. Stop/back up before Chrome reload.
