# MTK Collector — Browser-Only Lead Engine · Build Plan

**Date:** 13 December 2026 · **Owner:** MTK Codex · **Status:** plan, not built
**Works like Fudge:** a Chrome extension that browses Google in your own Chrome,
reads business listings, saves them locally and exports them. **No API keys, no
Zyte, no Google Places API, no paid anything.**

This file is written for an AI coding agent (GPT, GLM or similar). It is
self-contained. Read it fully before writing code. Build **one phase at a time**,
prove each phase's **Done when** list with real command/test output, then stop.

---

## 0. Rules for the agent (read first)

1. **No APIs, no keys, no paid services.** The extension only drives normal web pages
   in the user's Chrome. Never call `api.zyte.com`, `places.googleapis.com`, OpenAI,
   or any service that needs a key. (Optional Google Sheets sync uses the user's own
   Apps Script web app, exactly like Fudge — no key.)
2. **Do not edit `D:\MalikTech\Fudge`.** It is the same owner's working product. Copy
   code *out of it* into the new repo; never change it in place.
3. **Never bypass a CAPTCHA, "unusual traffic" page, consent wall or rate limit.**
   Detect → pause → cool down → let the human solve it. No proxies, no fingerprint
   spoofing, no stealth plugins.
4. **Do not scrape** Facebook, Instagram, LinkedIn, WhatsApp, X, the DRAP drug/price
   index, or anything behind a login. Business contact details only — no personal data.
5. **No secrets in the extension.** It holds no keys at all.
6. **Every change has a test.** Zero-dependency Node tests (`node --test`) using the
   fake-chrome + `vm` harness copied from Fudge. The count only goes up.
7. **Small commits**, one concern each, message says *why*.
8. **If unsure, stop and ask.** Report test results exactly, including failures.

---

## 1. What exists (verified 13 Dec 2026)

| Thing | Path | Use |
|---|---|---|
| **Fudge** (same owner) | `D:\MalikTech\Fudge` — `background.js` (947 lines), `content.js` (1,094), `shared.js` (887), `sheets.js` (1,412), `apps-script.gs`, `tests/` (smoke/backend/setup/versions), `RELIABILITY-AUDIT.md` §A–R | **Source of the engine.** Copy, strip the review parts |
| Python lead engine | `C:\Users\DELL\leads\lahore_leads` | Scoring rules (`classify.py`, `config/mtkcodex.yml`), outreach gate, 6,233 existing leads. Port the **scoring rules** to JS; nothing else needed |
| Node OSM CLI | `D:\MalikTech\mtk-leads` | `config-locations.mjs` (6 markets, 24 cities) and `config-industries.mjs` (12 industries → MTK products + pitch text). **Port both configs** |
| CRM | `D:\MalikTech\mtk-codex` | Imports the CSV below with `scripts/import-leads.mjs`. Don't edit mtk-codex |
| CSV contract (export format) | header of `mtk-leads/data/run-*/…_mtkcodex_leads.csv` | `lead_id,icp,name,business_type,category,area,area_section,area_cluster,area_tier,address,city,region,country,lat,lon,phone,phone_e164,whatsapp_link,email,website,instagram_url,facebook_url,services,has_website,has_online_booking,booking_provider,uses_blusha,uses_competitor,description_short,review_quotes,google_rating,google_review_count,five_star_review_count,latest_review_date,review_activity,growth_score,growth_level,lead_score,lead_tier,priority,recommended_pitch,place_id,google_maps_url,source_link,first_seen,last_seen,enrichment_status,last_contacted,next_followup` |

Done already (13 Dec 2026): Facebook page fetching removed from
`lahore_leads/spiders/enrich.py` with a regression test (300 tests pass). Backup of
`lahore_leads`: `C:\Users\DELL\leads\lahore_leads-backup-2026-12-13.tgz`.

---

## 2. How it works (one picture)

```
 Side panel: Start / Stop, queue, live counts, health, export
        │
 background.js (service worker, woken every 30 s by chrome.alarms)
   ├─ Scheduler: picks next job  keyword × city × country  (lease + heartbeat)
   ├─ Tab pool: 1–3 tabs (default 2), orphan reaper, crash/discard recovery
   ├─ Guard: block detection → cooldown ladder 15→30→60→120 min, daily caps
   └─ Store: IndexedDB (leads, jobs, checkpoints, events) — write-ahead, every lead saved at once
        │
 content.js (in the Google tab)
   ├─ Stage 1  CARDS: read result cards (name, category, rating, reviews, address, phone if shown, place id)
   ├─ Stage 2  PANEL: open a business only if phone/website missing and lead is worth it
   └─ Pagination + checkpoint after every page
        │
 offscreen.html (DOMParser) — Stage 3  WEBSITE: fetch the business's own site
   (homepage + ≤2 contact pages) → email, wa.me, socials, booking tools, "no website"
        │
 Exports: CSV (CRM contract) · JSON · optional Google Sheet via Apps Script (Fudge-style)
```

No servers. Everything runs in Chrome. Data lives in the extension's IndexedDB and in
the files/Sheet the user exports to.

---

## 3. What it collects, from where (all free, no API)

| Stage | Page | Fields | Notes |
|---|---|---|---|
| 1 Cards | `https://www.google.com/search?q=<keyword>+in+<city>&udm=local&hl=en&gl=<cc>` | name, category, rating, review count, address snippet, phone (often shown), place id / cid, sponsored flag, "Website" button present | Fast. Most leads finish here |
| 2 Panel | Click card → right-hand panel (or `google.com/maps` place page) | full address, phone, website, hours, "Permanently closed", plus code | Only when needed (rules in §6) |
| 3 Website | The business's own site (fetched by the extension) | emails, `wa.me` links, social links (URLs only), JSON-LD `LocalBusiness`, booking/ordering providers, CMS hints | Respect `robots.txt`; ≤ 3 pages; 1 req/s per domain |
| 4 Recheck | Revisit a saved lead by its place/cid URL | still open? phone/website unchanged? | Keeps data fresh (§8) |

Optional, also free and keyless (Phase 6): OpenStreetMap Overpass import for a
city as a cross-check. Not required.

**`gl`/`hl` caveat:** results are localised mainly by the PC's IP. `gl=AE` from a
Pakistani IP gives *approximately* Dubai results. Store `collected_from_country`
(the PC's country, a setting) on every lead. Good enough for lead gen; not
identical to a local's view.

---

## 4. Repository layout

New repo `D:\MalikTech\mtk-collector\` (own git, never inside Fudge):

```
mtk-collector/
├── manifest.json            MV3; permissions: storage, alarms, tabs, scripting,
│                            sidePanel, offscreen, downloads, unlimitedStorage
│                            host: https://www.google.com/*, https://google.com/*
│                            optional host: https://*/*  (website stage, asked once)
├── background.js            scheduler, leases, tab pool, guard, message router
├── content.js               card/panel reading, pagination, block detection
├── offscreen.html/.js       DOMParser for website pages
├── lib/
│   ├── store.js             IndexedDB wrapper (leads, jobs, checkpoints, events, seen)
│   ├── selectors.js         versioned selector sets + fallbacks (§7)
│   ├── parse-card.js        pure functions: DOM → card record
│   ├── parse-panel.js       pure functions: DOM → panel record
│   ├── parse-website.js     pure functions: HTML → contacts/signals
│   ├── normalize.js         Unicode names, phones (E.164 per country), URLs
│   ├── phone-rules.js       PK/AE/SA/GB/US/CA rules incl. PK UAN 111 numbers
│   ├── dedupe.js            place id → cid → phone → domain → name+distance
│   ├── score.js             MTK ICP scoring (ported from lahore_leads/classify.py)
│   ├── queue.js             keyword × city × country, stable shuffle, deficits
│   ├── guard.js             block detection, cooldown ladder, caps, pacing
│   └── export.js            CSV (contract §1), JSON, Sheets outbox
├── config/
│   ├── locations.json       ported from mtk-leads/config-locations.mjs
│   └── industries.json      ported from mtk-leads/config-industries.mjs
├── sidepanel.html/.js/.css  Start/Stop, queue editor, health, export
├── apps-script.gs           optional Sheet receiver (Fudge pattern, new tabs)
├── tests/
│   ├── harness.js           fake chrome + vm loader (copied from Fudge tests)
│   ├── fixtures/<cc>/*.html saved Google pages per country (§10)
│   └── *.test.js
└── docs/RELIABILITY.md      Fudge §A–R lessons, kept up to date
```

---

## 5. Data model (IndexedDB)

**leads** (key `lead_key`)
```
lead_key        "pid:<place_id>" | "cid:<cid>" | "h:<sha1(norm name|norm address)>"
place_id, cid   from Google (either may be missing)
name            original text (never normalised for display)
name_norm       Unicode-normalised for matching (§9)
category, address, city, region, country_code, lat, lon
phone, phone_e164, phone_type (mobile|fixed|uan|unknown)
website, website_alive (yes|no|unknown), email, email_list[], whatsapp_link
social_links    {instagram, facebook, tiktok, youtube, linkedin} — URLs from the business's own site only
rating, review_count, closed (yes|no|unknown), sponsored (bool)
industry, products[]     (meds, dairy, edu, tijarat, instalease, alertpro, ssl, procurement, laraib, radar, codex)
lead_score, lead_tier (A|B|C|D), recommended_pitch
field_sources   {phone:{v,src:"card|panel|website",at,conf}, …}
query           {keyword, city, cc, page}
collected_from_country, first_seen, last_seen, last_verified_at
freshness       fresh|recent|stale|expired|unverified
confidence      0–1
stages          {cards:"done", panel:"skipped|done|failed", website:"…"}
```
**jobs**: `job_key = keyword|city|CC`, status, target, collected, page, last_place,
lease_owner, lease_expires_at, attempts, strikes, last_error, updated_at.
**checkpoints**: per job, monotonic (page, index) — never moves backward.
**events**: append-only log (start/stop, block, cooldown, parse drift, errors) — last
5,000 kept; shown in the health view and copied by "Copy diagnostics".
**seen**: place ids already saved (replaces Fudge's "|"-joined cell; scales to millions).

Leads are written **the moment they are read** (write-ahead). A crash loses at most
the card being read.

---

## 6. Collection rules

- **Card-first.** Stage 1 for every result. Skip sponsored results (flag, don't save
  unless setting allows).
- **Open the panel (Stage 2) only if:** phone *or* website missing **and** the lead's
  pre-score ≥ B-tier threshold, **or** the card shows no address. Cap panels per page
  (default 8).
- **Website stage (Stage 3) only if:** website known **and** no email yet. ≤ 3 pages,
  15 s timeout, ≤ 2 MB, `robots.txt` respected, skip social/directory domains.
- **No website** → `has_website=no` (that's a strong MTK Codex pitch), no further work.
- Target per job (default 60 leads) — job finishes when the target is reached, the
  results end, or 3 pages in a row add nothing new.
- **Excluded:** software houses, IT companies, SEO/digital agencies (score capped at
  25, as in `classify.py`).

---

## 7. Robustness design (the important part)

Each item names the failure it prevents. Most come from Fudge's
`RELIABILITY-AUDIT.md` §A–R — read that file before Phase 1.

| # | Failure | Design |
|---|---|---|
| R1 | MV3 service worker killed mid-job (§A, J) | No in-memory state. Everything in IndexedDB/`chrome.storage`. `chrome.alarms` every 30 s re-drives work. No long `setTimeout` loops |
| R2 | Job dies silently, stays "running" forever | Lease + heartbeat every 45 s; lease expires at 2 min → job re-queued with `attempts+1`; after 3 → `failed` with reason |
| R3 | Two workers grab the same job | Lease written with compare-and-set inside one IndexedDB transaction; owner id per tab |
| R4 | Orphan / crashed / discarded tabs (§I) | Tab ids stored; on alarm, reap tabs not in the pool; handle `tabs.onRemoved`, `onReplaced`, renderer crash → requeue job at its checkpoint |
| R5 | "Receiving end does not exist" / async-response errors (§L, M) | Every message handler always responds; 20 s timeout per message; on failure re-inject content script via `chrome.scripting` once, then fail the step with a reason |
| R6 | Swallowed clicks (§A) | After every click, verify the expected change (panel title = card name, URL change) within 8 s; retry with keyboard/`dispatchEvent`; else skip that card, log it |
| R7 | Google changes its HTML → parser returns nothing, job marked "done" wrongly | **Parser-drift guard:** a results page that has a results container but yields 0 cards, or < 50% of cards with a name, raises `parser_drift` → job paused, global warning shown, **never** marked done. Selector sets are versioned (`selectors.js`), each field has 2–4 fallbacks (ARIA role/label → `data-*` attribute → structural → text pattern) and logs which fallback won |
| R8 | Block / CAPTCHA / unusual traffic (§B) | Detect: URL contains `/sorry/`, reCAPTCHA iframe, "unusual traffic" text, HTTP 429 page, `consent.google.com`. Action: pause all tabs, show "Solve it in this tab" with 2-min grace, then cooldown ladder 15 → 30 → 60 → 120 min; 2 blocks in a day → stop for the day. Never auto-solve |
| R9 | Moving backward / re-reading the same pages (§O) | Monotonic checkpoints (page, index); stable-shuffle city order so the same city isn't hammered; `seen` set skips known place ids |
| R10 | Results reorder between pages | Track place ids per page; if a page repeats ≥ 70% of the previous page's ids, treat as end-of-results |
| R11 | Duplicates | Dedup order: place id → cid → phone_e164 → website domain → `name_norm` similarity ≥ 0.88 within 75 m. Merge never overwrites a fresher/higher-confidence field |
| R12 | Lost data on crash / browser close | Write-ahead saves; daily automatic backup export (`chrome.downloads`, JSON) to `Downloads/mtk-collector/`; import of a backup restores everything |
| R13 | Quiet failures (§E, K) | Every failure becomes an `events` row with a reason; side-panel health tiles: last success, leads/hour, parse rate, blocks today, drift warnings; "Copy diagnostics" |
| R14 | Start/Stop confusion (§N, Q) | One global switch. Stop = finish the current card, release leases, close pool tabs. Side panel always rebuilds state from storage on open |
| R15 | Non-English pages break text matching | Force `hl=en` on every URL; matching prefers attributes over text; text patterns live in one table per language for later |
| R16 | Sheets sync races / double rows (Fudge sheets lessons) | Outbox in IndexedDB with immutable idempotency keys (`lead_key|last_seen`), batches ≤ 100, backoff with jitter; Sheet side upserts by `lead_key` |
| R17 | Too fast → banned | Pacing defaults: 2 tabs, 4–9 s random gap between actions, scroll like a person, 300 leads/day cap, quiet hours setting, jitter on everything |
| R18 | Account risk | Docs + first-run card: use a **separate Chrome profile not signed in to Google** |

---

## 8. Freshness and accuracy

- `last_verified_at` updated when a recheck (Stage 4) confirms the lead.
- freshness: **fresh** ≤ 7 days · **recent** ≤ 30 · **stale** ≤ 90 · **expired** > 90 · **unverified**.
- Recheck queue runs in idle time: A-tier every 30 days, B every 60, others 90.
  "Permanently closed" → `closed=yes`, lead drops out of exports.
- Website liveness checked during Stage 3/4 (status, final URL).
- Confidence: 0.95 card+panel+website agree · 0.85 card+panel · 0.75 card with phone ·
  0.5 name+address only · −0.3 if closed · −0.2 if website dead.
- **Export gate for CRM:** name · country · valid phone *or* email · not closed ·
  fresh/recent · tier A/B · not in the do-not-contact list (import
  `lahore_leads/data/do_not_contact.txt` into settings).

---

## 9. Normalisation rules

```js
export function normText(v) {
  return String(v ?? "")
    .normalize("NFKC").toLocaleLowerCase()
    .normalize("NFKD").replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
}
```
Tests: Arabic `صيدلية النهدي`, Urdu `میڈیکل سٹور`, accented `Pâtisserie Café`.

Phones → E.164 per country (`phone-rules.js`, no library needed): PK mobile `03xx`,
PK landline with city code `042…`, **PK UAN `111-xxx-xxx` / `042111…`** (today's
Python engine drops these — fix here), AE `05x`, SA `05x`, GB, NANP (US/CA). Unknown
format → keep raw, `phone_type=unknown`, never guess.

---

## 10. Testing

- Copy Fudge's fake-chrome + `vm` harness; tests load the real source files.
- **Golden fixtures:** save real Google pages (Save As → HTML) for PK, AE, GB at
  least: results page, panel page, no-results page, `/sorry/` block page, consent page.
  Store under `tests/fixtures/<cc>/`. Parser tests run against them.
- Required test groups: parsers (card/panel/website), normalise + phones, dedupe,
  scoring, queue/checkpoints (never backward), lease expiry, block → cooldown ladder,
  parser-drift guard, export CSV header equals the §1 contract exactly, outbox
  idempotency.
- When Google changes HTML: save the new page as a fixture first, make the test fail,
  then fix the selector. Never fix blind.

---

## 11. Phases

### Phase 0 — Repo + harness (1 day)
1. Create `D:\MalikTech\mtk-collector`, `git init`, `.gitignore` (`node_modules/`,
   `*.zip`, `backups/`).
2. Copy Fudge's test harness and the generic parts of `background.js`/`content.js`/
   `shared.js` into the new layout. Delete everything about reviews, photos, OpenAI,
   Drive, QC, review Sheets tabs, five-star logic.
3. Port `config/locations.json` and `config/industries.json` from mtk-leads.
4. New name, icons, manifest (§4). Loads unpacked with no errors.

Done when: `node --test` passes; extension loads in `chrome://extensions` with zero
errors; `grep -ri "review\|openai\|drive" lib background.js content.js` finds no
leftover review logic.

### Phase 1 — Cards collector (4–6 days)
`store.js`, `queue.js`, `parse-card.js`, `normalize.js`, `phone-rules.js`,
`dedupe.js`, `guard.js`, side panel Start/Stop + queue editor + live counts. Stage 1
only, pagination, checkpoints, R1–R14, R17–R18.

Done when: fixtures parse with ≥ 95% field accuracy (name, category, rating, reviews,
address); running "pharmacy × Lahore × PK" live saves ≥ 40 leads with 0 duplicates on
a second run; killing the service worker (chrome://serviceworker-internals → Stop)
mid-job and waiting resumes at the checkpoint; the `/sorry/` fixture triggers pause +
cooldown, never "done".

### Phase 2 — Panel + website enrichment (4–6 days)
`parse-panel.js`, offscreen document + `parse-website.js`, rules in §6, field
sources, confidence.

Done when: on a live 60-lead Lahore run ≥ 60% have a phone and the report shows how
many got email/website (real numbers, not estimates); a lead with no website is marked
`has_website=no`; website stage obeys robots.txt (test).

### Phase 3 — Scoring, export, CRM (3–4 days)
`score.js` ported from `lahore_leads/classify.py` + `config/mtkcodex.yml`; pitch text
from industries config; CSV export exactly the §1 header; JSON backup/restore; daily
auto-backup; export gate (§8).

Done when: exported CSV passes `node D:\MalikTech\mtk-codex\scripts\import-leads.mjs <csv>`
dry run with no errors; restore from backup gives identical lead counts.

### Phase 4 — Freshness + health (3 days)
Recheck queue (Stage 4), freshness states, closed detection, health tiles, Copy
diagnostics, parser-drift warning.

Done when: a fixture of a "Permanently closed" panel flips `closed=yes` and removes it
from export; health view shows today's leads/hour, blocks, drift.

### Phase 5 — Optional Google Sheet sync (2–3 days)
Fudge's Apps Script transport, new tabs: **Leads**, **Queue**, **Progress**,
**Events**. Outbox + idempotent upsert by `lead_key` (R16). Off by default.

Done when: syncing the same 200 leads twice leaves exactly 200 Sheet rows.

### Phase 6 — Campaigns + countries (ongoing)
Campaign presets per product: **MTK Meds** (pharmacy, medical store, chemist, clinic)
→ Edu → Dairy → Tijarat/InstalEase → others. Countries PK → AE → SA → GB → US → CA,
each only after its fixtures pass. Optional: OpenStreetMap cross-check import.

Done when (per country): fixtures pass; one 3-city pilot run has 0 duplicates and a
report.

**Total:** about 3–4 weeks of agent work with your review between phases.

---

## 12. Honest limits

- One IP, polite pace: ~200–500 businesses/hour, ~300/day by default. Raise slowly; a
  block costs hours.
- Against Google's terms (same as Fudge). Mitigation: human pace, no evasion, separate
  profile, stop on blocks. The user accepts this risk.
- Google changes HTML a few times a year → the drift guard stops bad data; fixing
  means saving a new fixture and updating `selectors.js` (hours, not days).
- Country accuracy depends on IP (§3 caveat).

---

## 13. Prompts for the coding agent

**Phase prompt** (change N):
> Read `C:\Users\DELL\leads\lahore_leads\MTK_LEAD_ENGINE_BUILD_PLAN.md` completely,
> then read `D:\MalikTech\Fudge\RELIABILITY-AUDIT.md`. Follow §0 rules strictly. Do
> **Phase N only**. Before coding, list the files you will create or change and wait
> for my OK. Run tests before and after. At the end, show each "Done when" item with
> the exact command and its real output. Then stop.

**Review prompt** (give to the *other* model after each phase):
> Review Phase N of `MTK_LEAD_ENGINE_BUILD_PLAN.md` in `D:\MalikTech\mtk-collector`.
> Read the plan, then `git log -p` for this phase. Check: every "Done when" item truly
> met; §0 rules (no API keys/paid calls, no CAPTCHA bypass, no social scraping, Fudge
> untouched); the robustness table §7 for this phase's code; silent failures; missing
> tests. List findings by severity with file:line. Don't edit code.
