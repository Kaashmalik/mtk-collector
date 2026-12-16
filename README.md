# 🧭 MTK Collector

**A browser-only Chrome extension for collecting and organizing public business listing data.**

MTK Collector runs in the user's Chrome profile, stores records locally, and exports eligible leads. It is designed for careful, human-supervised use: no API keys, paid data services, proxies, stealth, or automated challenge solving.

> **Project status:** Phases 0–3 have implementation in the repository. Phase 3's CRM-importer acceptance check is unresolved because the external importer requires Supabase credentials even for a dry run. Phases 4–6 are not implemented. Live Chrome collection and acceptance checks have not been run.

## ✨ What it does today

- 🧾 Reads public Google business result cards and, when needed, matching business panels.
- 🏪 Optionally enriches records from a business's own HTTPS website. This is off by default, requires optional host permission, checks `robots.txt`, and limits requests to three pages per site.
- 💾 Stores leads and job progress in local IndexedDB, with queued jobs, checkpoints, and expiring worker leases.
- 🧹 Normalizes Unicode text and phone numbers for supported markets; unknown phone formats are kept rather than guessed.
- 🧠 Scores leads against the ported MTK Codex industry rules and builds a recommended pitch.
- 📤 Exports eligible records as a CRM-contract CSV, applies a local do-not-contact list, and supports JSON backup/restore.
- 🛑 Detects CAPTCHA, consent, rate-limit, and unusual-traffic pages; pauses collection for a human instead of trying to bypass them.

## 🌍 Current market configuration

The included configuration covers six country codes and 24 cities:

| Country | Included cities |
|---|---|
| 🇵🇰 Pakistan | Lahore, Karachi, Islamabad, Faisalabad, Rawalpindi, Multan |
| 🇦🇪 United Arab Emirates | Dubai, Abu Dhabi, Sharjah, Ajman |
| 🇸🇦 Saudi Arabia | Riyadh, Jeddah, Dammam |
| 🇬🇧 United Kingdom | London, Bradford, Birmingham, Manchester, Glasgow |
| 🇺🇸 United States | New York, Houston, Chicago, Dallas |
| 🇨🇦 Canada | Toronto, Vancouver |

Industries and recommended pitches are defined in [`config/industries.json`](config/industries.json); locations are in [`config/locations.json`](config/locations.json).

## 🛡️ Safety and collection limits

- Use a **separate Chrome profile that is not signed in to Google**.
- Defaults are **2 tabs**, randomized **4–9 second** action gaps, and a **300-lead daily cap**.
- A detected block applies a **15 → 30 → 60 → 120 minute** cooldown. Two block pages in one day stop collection for that day. A human must resolve a page and explicitly resume; never automate a CAPTCHA or retry around a block.
- Website enrichment visits only the business's own public HTTPS site. Social links may be recorded if found there, but social networks are never visited to collect data.
- Do not use this extension to collect data from login-required pages or Facebook, Instagram, LinkedIn, WhatsApp, X, or the DRAP index.
- Data remains in the browser until exported or backed up by the user. Protect downloaded exports and backups as business data.

## 🧩 How it fits together

```text
Chrome side panel
  ├─ Start / Stop and collection queue
  ├─ Live collection counts and block status
  ├─ Optional website enrichment controls
  └─ CSV export, JSON backup/restore, do-not-contact import
          │
          ▼
Background service worker ── scheduler, leases, pacing, cooldowns
          │
          ├─ Content script ── result cards, business panels, pagination
          ├─ IndexedDB ──────── leads, jobs, checkpoints, events, seen IDs
          └─ Offscreen parser ─ business-site HTML and safe exports
```

### Repository map

```text
manifest.json       Chrome Manifest V3 configuration
background.js       Scheduler, tab coordination, state and message handling
content.js          Google result/panel reading and block detection
offscreen.html/.js  Website parsing and download operations
sidepanel.*         Queue, controls, counts, settings and exports
lib/                Storage, parsing, normalization, scoring, guard and export logic
config/             Location, industry and scoring configuration
tests/              Zero-dependency Node tests and fake-Chrome harness
docs/RELIABILITY.md Reliability invariants and validation notes
```

## 🚀 Install for local testing

1. Download or clone this repository.
2. Open `chrome://extensions` in Chrome and turn on **Developer mode**.
3. Choose **Load unpacked** and select the repository directory.
4. Pin/open MTK Collector's side panel, review the safety notes, and add a small test job.
5. Keep website enrichment off unless you need it and approve Chrome's optional HTTPS host permission.

The extension has not yet been verified in a live Chrome profile. Start with fixtures and a separate, unsigned-in profile; stop if Chrome displays a CAPTCHA, consent wall, rate-limit, or unusual-traffic page.

## 🧪 Tests

No npm packages are required for the test suite. With a supported Node.js installation, run from the repository root:

```sh
node --test
```

Current checked result: **26 passed, 0 failed**. The suite uses Node's built-in test runner and a fake-Chrome/VM harness. Passing tests do not establish live Google parser accuracy or live collection results.

## 📌 Roadmap and known gaps

- ✅ Phases 0–3: extension shell, card collection, panel/website enrichment, scoring, gated CSV export, and backup/restore are implemented.
- ⏳ Phase 3 acceptance: the external MTK Codex importer dry run has not been performed because it requires keyed Supabase credentials, which are not permitted for this project.
- ⏳ Phase 4: freshness rechecks and health/diagnostics view.
- ⏳ Phase 5: optional Apps Script sync is blocked pending an explicitly approved design that does not store or embed a secret in the extension.
- ⏳ Phase 6: campaign presets and further country rollout; each requires fixtures and manual pilot validation.
- ⏳ Live validation: separate-profile Chrome checks, real saved-page fixtures, worker-restart recovery, block handling, and country pilots remain pending.

The current implementation does **not** provide the later-phase freshness/health features or Apps Script sync. Optional OpenStreetMap/Overpass import is intentionally excluded.

## ⚖️ License

No `LICENSE` file or license grant is present in this repository. MTK Codex is a separate product; its license is not established here and is not assumed to apply to MTK Collector. Please obtain permission from the project owner before reusing, modifying, or redistributing this code.
