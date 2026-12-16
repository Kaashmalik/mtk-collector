# MTK Collector v2 — "Eclair-Grade" Upgrade Plan

**Date:** 16 Dec 2026 · **Owner:** MTK Codex · **Status:** Proposed
**Inputs:** Full technical audits of (1) Eclair extension v1.3.3, (2) mtk-collector @ `0d97e21` (Phases 0–3), (3) mtkcodex platform (Netlify CRM + mtk-capture extension + 39 Supabase migrations).

---

## 0. Executive summary

mtk-collector already has the **durability core Eclair lacks** (IndexedDB, leases, checkpoints,
monotonic resume, write-ahead saves, drift guard, scoring, 49-column CRM contract). Eclair has the
**operational excellence mtk-collector lacks** (challenge UX, humanized pacing, resilient tab
orchestration, rich dashboard, exports, 25+ integration tests). mtkcodex has a **token-authed
ingestion API** (`/api/capture`, `client_ref` idempotency) that removes our Phase-3 blocker.

**Strategy: keep the safety philosophy (detect → pause → human), port Eclair's engineering
excellence, fix the export deadlock, and wire direct CRM sync.**

The single most important fact from the audit: **live-collected leads can currently never be
exported** (`freshness` is stuck at `'unverified'`; the gate requires `fresh/recent`). Everything
else is secondary to fixing that.

---

## 1. What we inherit from each side

| Capability | Eclair | mtk-collector today | v2 target |
|---|---|---|---|
| Durability (SW-kill survival, leases, checkpoints) | ✗ | ✓ | keep |
| Storage at scale | ✗ (chrome.storage, full rewrite/save, no quota mgmt) | ✓ (IndexedDB, but O(n) scans) | fix scans |
| Anti-block philosophy | evade (proxies, rotation) | pause + human | keep pause+human (§6-D1) |
| Challenge UX (notifications, badge, countdown, "I solved it") | ✓ | minimal | **port** |
| Humanized scrolling + jittered pacing | ✓ (4–9 s, cooldowns 60–120 s) | partial (4–9 s gaps only) | **port** |
| Captcha detection quality (visible-widget filter, double-check post-scroll) | ✓ | basic | **port** |
| SW keep-alive, worker-driven timing (escapes tab throttling) | ✓ | alarms only | **port** |
| Tab pool, retries, orphan reaping | ✓ | ✓ (already) | keep |
| Rich dashboard (table, search, per-row actions, export, theme) | ✓ | ✗ | **build + exceed** (charts, health tiles, diagnostics) |
| Exports | CSV (BOM/CRLF/formula-guard) — no JSON/XLSX in reality | CSV + JSON backup | add BOM + formula-guard to CSV |
| Scoring, DNC, CRM contract, robots-honoring enrichment | ✗ | ✓ | keep |
| CRM integration | ✗ | CSV only | **token API sync** |
| Fixtures / live validation | ✗ | ✗ | **build** (first time) |

---

## 2. Phase A — Unblock the pipeline (P0, ~2 days)

### A1. Freshness promotion → fixes the export deadlock
- A **panel read (Stage 2) with verified name match counts as verification**: set
  `freshness:'fresh'`, `last_verified_at:now` on every field-merge from the panel.
- A **website fetch (Stage 3) that returns `website_alive:true` also promotes** to `fresh`
  (the site itself is evidence the business exists).
- Card-only leads stay `'unverified'`; sidepanel gets an **"Include phone-confirmed unverified"**
  export toggle that emits them with `enrichment_status=unverified_card` so the CRM human-review
  lane can triage them (mirrors raw_leads → promote flow).
- `lib/export.js` gate updated accordingly + tests for each branch.

### A2. Collect `lat/lon` (dead CSV columns + dead geo-dedupe branch come alive)
- Google place-panel URLs carry `!3d<lat>!4d<lon>`; card hrefs often carry `!8m2!3d..!4d..`.
- Add to `parse-panel.js` (URL regex) and `parse-card.js` (href regex), stamped via
  `field_sources{src,conf}`. The 75 m geo-dedupe branch in `findDuplicate` then works.

### A3. Bug fixes from the audit
- `resumeAfterHuman` requeues **all** `paused + last_error='block_detected'` jobs (not just `[0]`).
- **Website guard isolation:** a 403/429/challenge on a third-party business site no longer fires
  the full Google cooldown ladder — separate `websiteGuard` with its own soft counters; only
  repeated website blocks (≥3 in a run) pause website enrichment globally.
- Remove the double `updateJob` write in `collectPage` (lines 267/281).
- Fix malformed `offscreen.html`; delete dead code (`shared.js MTK.sendResponse`, `activeDay`).
- `booking provider 'square'` substring false positives → match on host/link href, not text.
- Review-count regex: constrain to the rating/aria label, not whole-card text.

### A4. Selector engine v2 (R7 done properly)
- `selectors.js` v2: **2–4 layered fallbacks per field** (ARIA/role → `data-*` → structural →
  text-heuristic), frozen with `version:2`; every parse logs **which fallback won** into the
  event log (`selector_fallback` telemetry) so drift is visible before it breaks.
- Keep the drift guard; wire `selector_fallback` stats into health tiles (Phase C).

### A5. Golden fixtures (first live validation ever)
- `tests/fixtures/<cc>/{results,panel,no-results,sorry,consent}.html` captured from a real
  unsigned-in profile, one per market starting with PK.
- Fixture-driven parser tests: ≥95 % field accuracy required (Phase-1 acceptance finally met).
- Rule from the build plan honored: "save a new fixture first, make the test fail, then fix
  the selector."

**Acceptance:** export produces non-empty, gated, correct CSV from a live 40-lead Lahore run;
`node --test` green with fixture tests.

---

## 3. Phase B — Eclair-grade robustness (P0, ~3 days)

### B1. Challenge UX engine (port from Eclair `anti_block.js`)
- **Desktop notification** on block: buttons "Open tab" / "Skip for now", context message with
  counts and time; toolbar badge `!` amber.
- **Sidepanel banner:** countdown, "Go to tab", "I solved it", "Skip" — same pattern as
  `renderChallenges` in Eclair popup.
- **Poll loop every 3 s** while the challenge is open; "solved" requires **2 consecutive clean
  polls** or explicit human confirmation; if the human claims solved but the widget is still
  visible, the claim is revoked (port Eclair's exact logic — it prevents false resumes).
- **Never reload a solved page** — the run reads the page the human just unlocked.
- Challenge log (last 100) persisted; surfaced in dashboard.
- **Detection quality:** visible-only widget check (computed style + client rects — hidden
  captchas don't count), double-check **after load AND after scrolling** (Google can swap in a
  block page after JS loads), classify `captcha` vs `hard_block` vs `consent` separately.

### B2. Humanized behavior layer
- `humanizePage(tab)`: scroll 4–7 steps, 50–90 % viewport each, 400–1100 ms apart before reads
  (instant behavior; smooth scroll doesn't animate in background tabs).
- Pacing profile (Eclair constants, adapted to our 2-tab polite defaults):
  - listing/panel gap 4–9 s (existing) + **cooldown 60–120 s every 25–40 panels**
  - page gap 5–10 s
  - **quiet hours** setting (default off) — collection window e.g. 09:00–20:00 local

### B3. Service-worker resilience
- **Keep-alive ping every 20 s** during active runs (complements the 30 s alarm backstop).
- **Abortable pacing:** every sleep resolves early if `running` flips false (stop is instant).
- Worker-driven timing only (content scripts do single-shot work per message — already true).
- Tab-drag resilience: retry tab mutations up to N× (Eclair's `tabsCall` pattern).

### B4. Store performance (unblocks scale)
- `events` trimming: `count()` + openCursor-from-end delete (no `getAll` per write).
- `findDuplicate`: index-only path (place_id → cid → phone → domain); drop the O(n) `getAll`
  fallback or run it only at export time.
- Lead counts for UI via `count()`, never `getAll`.
- Batch panel-field merges: one `put` per record is fine, but drop the redundant second job write.

**Acceptance:** forced `/sorry/` fixture run → notification + banner + resume flow works;
stop mid-run is instant; store ops stay O(log n) with 10k leads in a test.

---

## 4. Phase C — Rich UI: dashboard + sidepanel v2 (P1, ~3 days)

### C1. `dashboard.html` — full-page lead browser (Eclair parity, then exceed)
- Eclair has: view tabs, live counts, search filter, per-row delete, copy table, export
  selected, status badge, activity log, theme toggle. We build all of that, plus:
  - **Lead detail drawer:** all fields, `field_sources` provenance, `stages`, confidence,
    score breakdown (`fit_reasons`), pitch preview.
  - **Health tiles:** leads/hour, parse success rate, blocks today, cooldown remaining,
    panels opened, enrichment hit-rate, selector-fallback warnings.
  - **Charts (no deps, inline SVG):** leads/day, score-tier distribution, per-industry counts.
  - **Copy diagnostics** button (structured summary for a support conversation).
  - **Event log view** with filter.
- Filters: country/city, industry, tier, freshness, DNC-hit, search.
- Theme: light/dark (localStorage, shared with sidepanel).

### C2. Sidepanel v2
- **Job queue card:** per-job progress (collected/target, page, status, attempts), cancel,
  retry-failed.
- Guard status card: blocks today, cooldown countdown, stop-for-day state.
- Campaign presets (quick add): pick industry + city → prefilled job.
- `collected_from_country` setting (currently read but not settable).
- Icons 16/32/48/128 + `minimum_chrome_version: 114`.

### C3. Export polish
- CSV: **UTF-8 BOM, CRLF, full quoting, formula-injection guard** (`=`/`@`/`+`/`-` prefix
  escape — port Eclair's `export_utils.js` behavior).
- "Export selected (filtered view)" vs "Export all gated" both available.

**Acceptance:** browse 10k leads with search + filters without jank; export selected matches
filter; diagnostics copy is complete.

---

## 5. Phase D — mtkcodex smartness (P1, ~3–4 days)

### D1. CRM sync via capture tokens (kills the Supabase-credential blocker)
- Add "Send to CRM" (per-lead and bulk) using the existing **`POST /api/capture`** contract:
  - `Authorization: Bearer <token>` issued in Admin → Raw leads → Capture tokens (no secrets
    in the extension, per-person revocable — same as mtk-capture).
  - New `capture_kind: 'maps'` on the CRM side (small migration `0040`, mirrors 0017):
    payload = lead fields + `google_maps_url, rating, review_count, recommended_pitch,
    lead_score, lead_tier` — all already columns in `leads` (0001).
  - `client_ref = lead_key` → **retry-safe upsert idempotency**.
- **Local outbox** (IndexedDB store `outbox`): status pending/sent/failed, exponential backoff,
  survives SW restarts, batch sends (≤10/request), "sync now" button, per-lead sync badge in
  the dashboard. Mirrors the Sheets-outbox design (R16) but targets the CRM API first.
- `GET /api/capture` handshake on token save: connection test + version display.
- CRM-side: raw_leads staging → human qualify → promote (the CRM's existing discipline; we
  never write straight into `leads`).

### D2. Scoring parity
- Mirror `src/lib/raw-leads.ts` triage weights into `lib/score.js` config so the preview score
  equals the CRM re-score (Eclair's `shared.js` pattern: "extension mirrors, CRM re-checks").
- Version-tag the scoring config (`scoring.json` gets `version` + `mirror_of: raw-leads.ts@<rev>`).

### D3. ICP lanes encoded (`config/campaigns.json`)
From the 2026-12-15 acquisition plan — three lanes, shipped as presets:
1. **Lahore SMEs** (core Maps lane): tailoring (LaraibCreative), clinics, salons, dairy
   (MTK Dairy), retail, education (MTK Edu), restaurants — keyword packs per city.
2. **UK boutique agencies** (white-label lane): marketing/digital/web agency keywords in
   GB markets, partner_angle pitch variant.
3. **UK/US founders** (Rescue lane): not Maps-collectible by nature — the dashboard offers
   a hand-off note instead of pretending Maps can find them.
- Each preset: keywords, cities, pitch variant, product code mapping (already in
  `PRODUCT_CODES`).

### D4. Compliance inheritance from mtk-capture
- Unify the **never-visit host blocklist** with mtk-capture's `businessUrl()` guard (google.*,
  linkedin, upwork, reddit, facebook, instagram, x, whatsapp, nextdoor, clutch, designrush,
  yelp, trustpilot + our existing directory/social/wa.me/DRAP list) into one shared config.
- WhatsApp/SMS: we only **record** `whatsapp_link`; sending stays in the CRM where the 20/day,
  20-hour lock, opt-in and timezone-window rules live. Never automated from the extension.

### D5. CRM-side (mtkcodex repo, separate PRs)
- Migration `0040_capture_maps.sql` (raw_leads: maps kind + columns) + `/api/capture` route
  extension + Admin raw-leads view shows maps leads with tier/score.
- Add mtk-collector to `/api/admin/extension` zip distribution (outputFileTracingIncludes).

**Acceptance:** lead collected → appears in Admin → Raw leads within one "Sync now"; resend of
the same lead_key is a no-op; disconnect network → outbox retries with backoff, no data loss.

---

## 6. Decision points — RESOLVED 16 Dec 2026

1. **Proxy/session rotation:** **NO.** Keep detect → pause → human; Eclair-grade challenge UX
   on top (Phase B1). Build-plan §0 rule preserved.
2. **Second source (Bing/OSM):** deferred; OSM cross-check stays a Phase-6 option.
3. **CRM sync direction:** **capture-token API** (`POST /api/capture`, `client_ref`
   idempotency). Sheets outbox dropped unless a sheet-mirror is later wanted.
4. **Distribution:** **internal only.** No license UI; the CRM capture token doubles as the
   access gate if distribution ever happens.

---

## 7. Order of work & estimates

| # | Phase | Days | Ships |
|---|---|---|---|
| 1 | A — Unblock (freshness, lat/lon, bugs, selectors v2, fixtures) | 2 | working export |
| 2 | B — Robustness (challenge UX, humanize, keep-alive, store perf) | 3 | reliable runs |
| 3 | C — UI (dashboard, sidepanel v2, export polish) | 3 | rich UX |
| 4 | D — CRM sync + parity + campaigns (+ CRM-side PRs) | 3–4 | integrated pipeline |
| 5 | E — Packaging (icons, zip distribution, version handshake) | 1 | shippable |

~12–13 working days total. Each phase lands as small commits with `node --test` green
(zero dependencies, fake-chrome + fake-IDB harness already in place; challenge-flow tests
modeled on Eclair's `background.test.js` suite).

---

## 8. Test additions per phase

- **A:** fixture parser accuracy ≥95 %; export-gate branches (fresh/recent/unverified-toggle);
  lat/lon regex; resume-all-paused; website-guard isolation.
- **B:** challenge flow (notification payload, badge, okStreak=2, solved-page-not-reloaded,
  revoked false claim), humanize step math, abortable pacing, event trim at 5k, duplicate via
  index-only path.
- **C:** export-selected respects filter; BOM/CRLF/formula-guard; diagnostics completeness.
- **D:** outbox idempotency (`client_ref`), backoff schedule, batch chunking, token handshake
  failure handling, scoring-parity snapshot test against a frozen `raw-leads` fixture.
