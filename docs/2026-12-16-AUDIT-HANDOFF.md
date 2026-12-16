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

## Remaining issues — no error-free claim

- A02/A04: full evidence/license/purpose persistence, per-item revision receipts,
  protected refreshes in CRM incomplete.
- A05: reject private/local/reserved HTTPS destinations and unsafe ports before fetch.
- A06: campaign confirmation loses source/offering/pack/query/purpose; collection
  modes are not fully connected to suggestion modes.
- A09: user reports live installed Chrome does not scroll. No connected live Chrome
  access; no live diagnosis or fix is claimed. Obtain redacted diagnostics first.
- A10: normal completion/Stop/Cancel already close owned tabs, but live/restart
  cleanup needs verification. Keep human challenge/diagnostic tabs intentionally;
  never close unrelated tabs or disguise parser failure as completion.
- A11: dedicated detail tab pending. Panel pacing can cause visible pauses, not a
  proven diagnosis of the reported live failure.
- A12: streamed response limits and explicit sync deadlines outstanding.
- A13/Phase 9: approvals/referrals, full accessibility, real worker-kill/download
  drills and live accuracy/pilot/release validation pending.

## Validation

- Collector Node: **168 passed, 0 failed**.
- CRM Vitest: **1,115 passed / 139 files**; TypeScript no errors.
- Native Chrome 159 localhost fixture smoke passed: migration/10k paging/filtering,
  keyboard/focus, views, themes, Search DOM and import replay. Latest page-read p95
  **35.1 ms**, 20 samples. Not live Google/CRM or MV3 worker-lifecycle verification.
- Snapshot: **45 runtime files, zero differences**.
- No production SQL migration, deployment, outreach or live capture performed.

Update canonical source first; regenerate the CRM snapshot second. Never package
`.git`, tests, private files or node_modules. Stop/back up before Chrome reload.
