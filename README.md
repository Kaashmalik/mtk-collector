# 🧭 MTK Collector

**A browser-only Chrome extension for collecting public Google Maps business data, reviewing it in a local dashboard, and handing qualified leads to the MTK Codex CRM.**

MTK Collector runs in the user's Chrome profile, stores records locally in IndexedDB, and never talks to any paid API. It is built for careful, human-supervised use: no API keys, no proxies, no stealth, and no automated challenge solving — a detected block always pauses for a human.

> **Project status:** v1.0.0. Phases A–E of the v2 plan ([MTK_COLLECTOR_V2_PLAN.md](MTK_COLLECTOR_V2_PLAN.md)) are implemented: collection unblocked and fixture-tested, Eclair-grade challenge UX and pacing, a full review dashboard, CRM sync through capture tokens, and zip distribution from the CRM. Live Chrome pilot validation remains pending manual runs (see *Roadmap*).

## ✨ What it does

- 🧾 Reads public Google Maps result cards and business panels with a selector engine that survives markup drift (fallback selectors, drift tracking, fixture-tested).
- 🏪 Optionally enriches records from a business's own HTTPS website: off by default, optional host permission, `robots.txt` respected, at most three pages per site. The never-visit blocklist (socials, platforms, directories, search/mail families, `wa.me`, DRAP) is one shared, fail-safe config ([lib/compliance.js](lib/compliance.js)).
- 🧠 Scores leads against the MTK Codex industry rules (mirrored in [config/scoring.json](config/scoring.json), re-checked by the CRM) and builds a recommended pitch.
- 📊 Dashboard: health tiles, filters, sortable table, per-lead provenance drawer, activity log, and copyable diagnostics ([dashboard.html](dashboard.html)).
- 📤 CSV export with Eclair-grade quoting (UTF-8 BOM, CRLF, formula guard), gated exports, "export selected", JSON backup/restore, and a local do-not-contact list that is never waived.
- 🔄 **CRM sync** via per-person capture tokens (see below) — an offline-tolerant outbox with exponential backoff and idempotent resends.
- 🛑 Detects CAPTCHA, consent, rate-limit, and unusual-traffic pages; pauses collection and walks a human through solving, instead of trying to bypass anything.

## 🔄 CRM sync (capture tokens)

No secrets ship with the extension. Each person pastes their own **capture token** (CRM: Admin → Raw leads → Capture tokens) and the CRM address into the side panel:

- **Test** does a `GET /api/capture` handshake and shows who the token belongs to.
- **Send to CRM** (dashboard, per selection) or **Sync all leads now** (side panel) queues leads into a local outbox and drains it in batches of ≤10 to `POST /api/capture`.
- `client_ref` = the collector's `lead_key`, so **resending the same lead is a no-op upsert** — on both sides.
- Failures back off exponentially (5 min → 12 h cap; a 429 doubles the wait); a 401/403 parks entries as `auth_error` until the human fixes the token. Payloads are snapshotted at queue time, and re-queueing never resets the backoff ladder.
- Leads land in the CRM's **Admin → Raw leads** as Maps rows (tier/score/rating carried as collected facts, review-first) — never straight into `leads`, and WhatsApp sending stays CRM-side.

## 🌍 Market and campaign configuration

Six country codes and 24 cities ([config/locations.json](config/locations.json)): 🇵🇰 Pakistan, 🇦🇪 UAE, 🇸🇦 Saudi Arabia, 🇬🇧 UK, 🇺🇸 US, 🇨🇦 Canada. [config/campaigns.json](config/campaigns.json) encodes the three acquisition lanes as presets:

1. **Lahore SMEs** — the core Maps lane (health, fashion, food, education, commerce, agriculture).
2. **UK boutique agencies** — white-label *partner* prospects; reviewed with the partner angle, never the product pitch.
3. **UK/US founders** — not Maps-collectible by nature; the panel shows a hand-off note pointing to mtk-capture instead of pretending Maps can find them.

## 🛡️ Safety and collection limits

- Use a **separate Chrome profile that is not signed in to Google**.
- Defaults: **2 tabs**, humanized scrolling, randomized **4–9 s** panel gaps / **5–10 s** page gaps, and a **60–120 s breather every 25–40 panels** (re-rolled each cycle), plus quiet hours as an active-collection window.
- A detected block applies a **15 → 30 → 60 → 120 min** cooldown. Two block pages in one day stop collection for that day. The watcher only clears a challenge after **two consecutive clean polls** (3 s apart), and resuming never reloads a solved page. Hidden captcha widgets don't count as blocks.
- The service worker stays alive through long runs via a content-script keep-alive ping; STOP cancels within a breath via abortable sleeps.
- Data remains in the browser until the user exports, backs up, or sends it to the CRM. Protect downloaded exports as business data.

## 🧩 How it fits together

```text
Side panel                      Dashboard
  ├─ campaign + preset jobs       ├─ health tiles, filters, charts
  ├─ job queue cards              ├─ provenance drawer per lead
  ├─ CRM connection card         ├─ export selected / send to CRM
  └─ quiet hours, enrichment, DNC └─ activity log, diagnostics
           │                              │
           ▼                              ▼
Background service worker ── scheduler, leases, pacing, cooldowns, sync outbox
  ├─ Content script ── cards, panels, pagination, challenge classification
  ├─ IndexedDB ──────── leads, jobs, checkpoints, events, seen, outbox (v4)
  └─ Offscreen parser ─ business-site HTML, safe downloads
```

### Repository map

```text
manifest.json        Chrome MV3 config (v1.0.0; CRM origin is an optional host permission)
background.js        Scheduler, tab coordination, message handlers, CRM outbox drain
content.js           Result/panel reading, block detection, challenge watch
dashboard.*          Review dashboard (tiles, table, drawer, diagnostics)
sidepanel.*          Jobs, presets, CRM connection, settings
lib/compliance.js    The shared never-visit blocklist (fail-safe)
lib/sync.js          Capture-token client: handshake, maps items, batches, backoff
lib/store.js         IndexedDB (DB v4): leads, jobs, events, seen, outbox
lib/                 Parsers, normalization, scoring, guard, export logic
config/              Locations, industries, scoring (CRM-mirrored), campaigns
tests/               67 zero-dependency Node tests + fake-Chrome/fake-IDB harness
docs/RELIABILITY.md  Reliability invariants and validation notes
```

## 🚀 Install

1. Download the zip from the CRM (Admin → Raw leads → *Download collector*; the manifest is pre-set to that CRM origin) or clone this repository.
2. Open `chrome://extensions`, turn on **Developer mode**, and **Load unpacked** the `mtk-collector` folder.
3. Open the side panel, pick a campaign lane (or a preset), add a small test job, and start with a fresh, unsigned-in profile.
4. For CRM sync: paste the CRM address and your capture token, press **Test**, then **Sync all leads now** whenever you like — the outbox keeps retrying on its own.

## 🧪 Tests

No npm packages are required. Run from the repository root:

```sh
node --test
```

Current checked result: **67 passed, 0 failed** (parser fixtures, challenge flow, pacing, store/outbox, sync batching and backoff, export gates, compliance list, campaign config, manifest/handshake parity). Passing tests do not establish live Google parser accuracy or live collection results.

## 📌 Roadmap and known gaps

- ✅ Phases A–E: collection pipeline, robustness (challenge UX, pacing, keep-alive, store performance), dashboard/sidepanel v2, CRM sync + campaigns + compliance unification, packaging and version handshake.
- ⏳ **Live validation:** real saved-page fixtures beyond the synthetic set, a 40-lead pilot, worker-kill recovery, and country pilots remain pending manual Chrome runs.
- ⏭️ Optional later: OSM cross-check (Phase 6 option), a second source (deferred by decision), a Sheet mirror of the outbox (dropped unless wanted).
- Excluded on purpose: proxy/session rotation, social-network scraping, DRAP, login-required pages, any automated challenge solving, and any secret embedded in the extension.

## ⚖️ License

No `LICENSE` file or license grant is present in this repository. MTK Codex is a separate product; its license is not established here and is not assumed to apply to MTK Collector. Please obtain permission from the project owner before reusing, modifying, or redistributing this code.
