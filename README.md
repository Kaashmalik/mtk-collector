# 🧭 MTK Collector

**A browser-only Chrome extension for collecting public Google Maps business data, reviewing it in a local dashboard, and handing qualified leads to the MTK Codex CRM.**

MTK Collector runs in the user's Chrome profile, stores records locally in IndexedDB, and never talks to any paid API. It is built for careful, human-supervised use: no API keys, no proxies, no stealth, and no automated challenge solving — a detected block always pauses for a human.

> **Project status:** v1.4.0: one-tap **acquisition lanes** in the side panel (Lahore SMEs, Gulf SMEs, UK agencies, founders hand-off) and a prompt to turn on website emails for email-first countries (UK, US, Canada). v1.3.0: Eclair-speed collection with automatic slow-down, a detail tab for place pages, a one-field side panel and a Settings page ([plan](docs/2026-12-18-SPEED-AND-SIMPLE-PANEL-PLAN.md)). Earlier: v1.1.0. Phases A–E of the v2 plan ([MTK_COLLECTOR_V2_PLAN.md](MTK_COLLECTOR_V2_PLAN.md)) are implemented, plus the Eclair-verified **Maps feed loop** (v1.1.0): collection drives the real `google.com/maps/search` feed from the service worker — extract before scrolling, scroll the feed container, never the window. Live Chrome pilot validation remains pending manual runs (see *Roadmap*).

The dated [lead-engine upgrade plan](docs/2026-12-16-MTKCODEX-LEAD-ENGINE-PLAN.md#155-implementation-log) now has extension-side Phase 1 correctness/data-safety changes Phase 2 durable-engine changes (run fencing, per-commit daily cap, restart reconciliation) and Phase 3 enrichment changes (bounded website queue with cache and retries, final-extraction readiness, branch-safe identity), each with regression tests. Real Chrome acceptance and CRM-side work remain pending; this is not a new release.

## ✨ What it does

- 🧾 Opens the real Google Maps search feed (`google.com/maps/search/<query>`) and reads business cards with a selector engine that survives markup drift (ARIA-first fallbacks, drift tracking, fixture-tested — including Eclair's verified feed markers `.hfpxzc`, `.qBF1Pd`, `.MW4etd`, `.UY7F9`, `.W4Efsd`, `.UsdlK`). Ad (`/aclk`) website redirects are dropped, never stored.
- 🏪 Optionally enriches records from a business's own HTTPS website: off by default, optional host permission, `robots.txt` respected, at most three pages per site. The never-visit blocklist (socials, platforms, directories, search/mail families, `wa.me`, DRAP) is one shared, fail-safe config ([lib/compliance.js](lib/compliance.js)).
- 🧠 Scores leads against the MTK Codex industry rules (mirrored in [config/scoring.json](config/scoring.json), re-checked by the CRM) and builds a recommended pitch.
- 📊 Dashboard: health tiles, filters, sortable table, per-lead provenance drawer, activity log, and copyable diagnostics ([dashboard.html](dashboard.html)).
- 📤 CSV export with Eclair-grade quoting (UTF-8 BOM, CRLF, formula guard), gated exports, "export selected", JSON backup/restore, and a local do-not-contact list that is never waived.
- 🔄 **CRM sync** via per-person capture tokens (see below) — an offline-tolerant outbox with exponential backoff and idempotent resends.
- 🛑 Detects CAPTCHA, consent, rate-limit, and unusual-traffic pages; pauses collection and walks a human through solving, instead of trying to bypass anything.

## 🔄 CRM sync (capture tokens)

No secrets ship with the extension. Each person pastes their own **capture token** (CRM: Admin → Raw leads → Capture tokens) and the CRM address on the Settings page (⚙ in the side panel):

- **Test** does a `GET /api/capture` handshake and shows who the token belongs to.
- **Send to CRM** (1.4.0) always previews first: how many leads go and how many are held back, with the reason (already in the CRM, no phone or email, do-not-contact, rejected before, search rows awaiting review). Dashboard: **Send N selected to CRM** or **Send all matching filters** (every page, exactly what the filters show), then one **Send** button and a link to Raw leads. Side panel: **Send N new leads to CRM** for everything never sent. The send re-checks the plan, so a stale preview cannot send a lead that became do-not-contact.
- **Sync all leads now** (Settings) queues leads, and each finished search queues its own leads automatically (1.3.0), into a local outbox and drains it in batches of ≤10 to `POST /api/capture`.
- `client_ref` = the collector's `lead_key`, so **resending the same lead is a no-op upsert** — on both sides.
- Failures back off exponentially (5 min → 12 h cap; a 429 doubles the wait); a 401/403 parks entries as `auth_error` until the human fixes the token. Payloads are snapshotted at queue time, and re-queueing never resets the backoff ladder.
- Leads land in the CRM's **Admin → Raw leads** as Maps rows (tier/score/rating carried as collected facts, review-first) — never straight into `leads`, and WhatsApp sending stays CRM-side.

## 🌍 Market and campaign configuration

Six country codes and 24 cities ([config/locations.json](config/locations.json)): 🇵🇰 Pakistan, 🇦🇪 UAE, 🇸🇦 Saudi Arabia, 🇬🇧 UK, 🇺🇸 US, 🇨🇦 Canada. [config/campaigns.json](config/campaigns.json) encodes the four acquisition lanes. Since 1.4.0 they are buttons at the top of the side panel: one tap fills that lane's business types and cities (unknown city names are dropped, never guessed).

1. **Lahore SMEs** — the core Maps lane (pharmacy, tailor, restaurant, school, cosmetics shop, dairy farm).
2. **Gulf SMEs** — Dubai, Abu Dhabi, Riyadh, Jeddah (dental clinic, beauty salon, real estate agency, restaurant, gym). WhatsApp-first markets, but WhatsApp only with opt-in or when they wrote first.
3. **UK agencies** — white-label *partner* prospects (web design / digital marketing agencies); reviewed with the partner angle, never the product pitch. The CRM tags them `lane:agencies`.
4. **UK/US founders** — not Maps-collectible by nature; the button only shows a hand-off note pointing to MTK Capture.

**Website emails:** UK, US and Canada are email-first (`whatsapp_primary: false` in locations.json), and a published email only comes from the business's own website. When the chosen cities include one of them and website lookups are off, the panel shows **Turn on website emails**, which asks Chrome for the optional host permission (the same switch as in Settings).

## 🛡️ Safety and collection limits

- Use a **separate Chrome profile that is not signed in to Google**.
- Defaults (1.3.0): **2 search tabs** (1–3 in the side panel), Eclair pace while Google answers normally: **0.9–2 s** between detail reads and **1.2–2.2 s** between scrolls. Warning signs (a list slow to appear, a spinner that will not finish, detail reads failing) raise a "heat" level that stretches every gap up to 5× and brings back the **60–120 s breather every 25–40 panels**; five clean steps lower it again. Quiet hours remain an optional collection window.
- A list that never appears, keeps spinning or stops moving is **reloaded up to twice on its own** before the job pauses with a plain reason.
- A detected block applies a **15 → 30 → 60 → 120 min** cooldown. Two block pages in one day stop collection for that day. The watcher only clears a challenge after **two consecutive clean polls** (3 s apart), and resuming never reloads a solved page. Hidden captcha widgets don't count as blocks.
- The service worker stays alive through long runs via a content-script keep-alive ping; STOP cancels within a breath via abortable sleeps.
- Data remains in the browser until the user exports, backs up, or sends it to the CRM. Protect downloaded exports as business data.
- Backups exclude CRM tokens. Restore preserves this browser's current CRM connection and every unresolved outbox item; a new browser must reconnect. Stop collection and let sync finish first. Restore validates record keys, starts a secret-free safety backup download, and replaces the database in one transaction. Pending outbox payloads remain local, not portable in the backup file.
- If an older backup contained a capture token, revoke/rotate it in CRM and protect or remove those older files; new redaction cannot secure copies already shared.

## 🧩 How it fits together

```text
Side panel (1.3.0)              Settings page          Dashboard
  ├─ "dentists in Lahore" + Start ├─ CRM + auto-send      ├─ health tiles, filters, charts
  ├─ Live: jobs, CAPTCHA banner   ├─ website details      ├─ provenance drawer per lead
  └─ Latest leads, export, CRM    ├─ web results, hours   ├─ export selected / send to CRM
                                  └─ backup, DNC, theme   └─ activity log, diagnostics
           │                              │
           ▼                              ▼
Background service worker ── feed loop, leases, pacing, cooldowns, sync outbox
  ├─ FEED_STEP / FEED_SCROLL ─ extract the rendered feed window, then nudge it one
  │                             screenful (worker-side timing; tabs never run timers)
  ├─ IndexedDB ──────── leads, jobs, checkpoints, events, seen, outbox (v4)
  └─ Offscreen parser ─ business-site HTML, safe downloads
```

### The feed loop (how collection actually runs)

Each iteration, entirely in the service worker (Chrome throttles in-page timers in
background tabs, so the tab only ever acts when told):

1. **FEED_STEP** — the content script reads the currently rendered cards **before**
   anything scrolls, because Maps virtualises off-screen cards away. The step reports
   new records plus feed metrics (height, loading, end-of-list marker).
2. Save the new leads (dedupe, phone parsing, provenance). Cards worth enriching that
   carry a place link go to the **detail lane**: a second tab in the same worker window
   opens each place page from a queue while the list keeps scrolling (Eclair's design).
   Three failed place reads in a row switch the job back to clicking cards in the list.
   Places checked in the last 30 days are not reopened.
3. **FEED_SCROLL** — the `div[role="feed"]` container is nudged one screenful
   (window scrolling does nothing on the Maps SPA).
4. Termination: the target is reached, Google renders its *"You've reached the end of
   the list"* marker, three consecutive steps settle with no new cards and no height
   change, a 300-step hard cap hits, or a challenge page pauses everything for a human.
   A feed that never renders pauses the job as `feed_not_ready` after ~20 s rather than
   spinning.

Step gaps follow the adaptive heat described above, and STOP is honored between every
step and every detail read.

### Repository map

```text
manifest.json        Chrome MV3 config (v1.3.0; CRM origin is an optional host permission)
background.js        Feed loop, leases, pacing, cooldowns, message handlers, CRM outbox drain
content.js           FEED_STEP/FEED_SCROLL, card/panel reading, block detection, challenge watch
dashboard.*          Review dashboard (tiles, table, drawer, diagnostics)
sidepanel.*          One-field start, live jobs, latest leads
settings.*           CRM connection and auto-send, enrichment, sources, hours, backup, DNC, theme
lib/compliance.js    The shared never-visit blocklist (fail-safe)
lib/sync.js          Capture-token client: handshake, maps items, batches, backoff
lib/store.js         IndexedDB (DB v4): leads, jobs, events, seen, outbox
lib/                 Parsers, normalization, scoring, guard, export logic
config/              Locations, industries, scoring (CRM-mirrored), campaigns
tests/               Zero-dependency Node tests + fake-Chrome/fake-IDB harness
docs/RELIABILITY.md  Reliability invariants and validation notes
```

## 🚀 Install

1. Download the zip from the CRM (Admin → Raw leads → *Download collector*; the manifest is pre-set to that CRM origin) or clone this repository.
2. Open `chrome://extensions`, turn on **Developer mode**, and **Load unpacked** the `mtk-collector` folder.
3. Open the side panel, type a search such as `dentists in Lahore` (or tap a quick pick), and press **Start** in a fresh, unsigned-in profile.
4. For CRM sync: open **⚙ Settings**, paste the CRM address and your capture token, press **Test**. Each finished search then sends its leads on its own (switch in Settings); **Sync all leads now** is still there, and the outbox keeps retrying.

## 🧪 Tests

No npm packages are required. Run from the repository root:

```sh
node --test
```

Current checked result: **195 passed, 0 failed** on Node v24.19.0 (1.3.0 adds `tests/speed.test.js` and `tests/quick-start.test.js`). Suites cover safety, durable execution, enrichment, catalog/campaigns, CRM receipts, organic Search, approved-list imports, cursor-based dashboard paging, appearance preferences and the live-use robustness fixes (hidden/stuck Maps lists, worker windows, private-address blocking, size caps, sync deadlines). Passing tests do not establish live Google parser accuracy or live collection results.

### Optional native-browser fixture smoke

`scripts/browser-smoke.cjs` uses `playwright-core` (optional development-only dependency)
and an installed Chrome executable. Install the dependency in a temporary directory,
set `PLAYWRIGHT_MODULE` to its module path, then run `node scripts/browser-smoke.cjs`.
Set `CHROME_PATH` if Chrome is not at the standard Windows location. The script uses
a fresh headless profile and localhost fixtures, never your personal browser profile,
Google or the CRM.

Checked on Chrome **159.0.8154.59**: native v6→v7 IndexedDB migration, 10,000 seeded
leads with 100-row pages, non-overlapping cursors, location filtering, keyboard
drawer/focus return, saved filters, theme switching, native-DOM organic parsing
(synthetic fixture), and native reviewed-import receipt/replay. Latest recorded
first-page-after-open p95: **59.9 ms** over 20 samples (10,001 rows after the
import check). This is a local fixture measurement, not a field-pilot result.

### New source and dashboard controls

- Organic Search: turn on **Google web results** in Settings; each Start then also
  queues one web search for the same words. Snippet observations remain unverified and review-first.
- Approved lists: open **Review and import an approved CSV list**. The registry
  `config/sources.json` ships empty; no external source has been approved.
- Dashboard: filters run in the worker; each indexed page returns at most 100 rows.
  Sparse filters may need additional bounded scan segments. Saved views are local
  filter templates. Changed data invalidates old cursors and returns to page one.
- Selection/export: select-all means **this page only**; selections across pages
  are explicitly counted. Export previews state whether the scope is all stored
  rows or selected keys, show exclusion reasons, and never bypass DNC. Charts and
  lead-derived tiles are explicitly page-scoped, not global totals.

## 📌 Roadmap and known gaps

- **1.2.0 update:** shared system/light/dark themes and teal/blue/violet accents;
  compact checkboxes; generated runtime snapshot; review-first CRM country routing
  (requires migration 0041). See [audit handoff](docs/2026-12-16-AUDIT-HANDOFF.md)
  for all unresolved findings, including the unverified live-Chrome scrolling report.

- ✅ Phases A–E: collection pipeline, robustness (challenge UX, pacing, keep-alive, store performance), dashboard/sidepanel v2, CRM sync + campaigns + compliance unification, packaging and version handshake.
- ⏳ **Live validation:** real saved-page fixtures beyond the synthetic set, a 40-lead pilot, worker-kill recovery, and country pilots remain pending manual Chrome runs.
- ✅ Dated lead-engine plan: extension-side Phases 1–8 implemented; CRM-side receipt persistence, promotion, source administration and referral work remain in mtkcodex.
- ⏭️ Optional later: OSM cross-check and a Sheet mirror (only if separately approved). Phase 9 live pilots/release/migration rehearsal are not part of this implementation run.
- Excluded on purpose: proxy/session rotation, social-network scraping, DRAP, login-required pages, any automated challenge solving, and any secret embedded in the extension.

## ⚖️ License

No `LICENSE` file or license grant is present in this repository. MTK Codex is a separate product; its license is not established here and is not assumed to apply to MTK Collector. Please obtain permission from the project owner before reusing, modifying, or redistributing this code.
