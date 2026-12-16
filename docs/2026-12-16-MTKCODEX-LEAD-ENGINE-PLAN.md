# MTK Codex Smart Lead Engine — Full Upgrade Plan

**Date:** 16 December 2026 (2026-12-16)
**Owner:** MTK Codex
**Status:** Partial implementation with source regressions through Phase 8; not complete acceptance or release approval. See [current audit and remaining issues](2026-12-16-AUDIT-HANDOFF.md), including live Chrome scrolling/cleanup, CRM receipt/evidence and security gaps.
**Core stack:** Google Maps + Google Search + first-party business websites + approved industry lists + CRM referrals.

## Contents

1. [Executive direction and scope](#1-executive-direction-and-scope)
2. [Evidence and critical findings](#2-evidence-current-state-and-critical-findings)
3. [Source strategy and approval policy](#3-source-strategy-and-approval-policy)
4. [Product, service, and audience catalog](#4-product-service-and-audience-catalog)
5. [Automatic keyword and campaign intelligence](#5-automatic-keyword-and-campaign-intelligence)
6. [User experience, dashboard, and icons](#6-user-experience-dashboard-and-icons)
7. [Durable execution and performance](#7-durable-execution-and-performance-architecture)
8. [Identity, enrichment, evidence, and scoring](#8-lead-identity-enrichment-evidence-and-scoring)
9. [CRM contract and safe updates](#9-crm-contract-acknowledgements-and-safe-updates)
10. [Security and operating boundaries](#10-security-privacy-and-operating-boundaries)
11. [Data model and file map](#11-data-model-and-proposed-file-map)
12. [Delivery phases and acceptance gates](#12-delivery-phases-and-acceptance-gates)
13. [Testing, measurement, and pilots](#13-testing-measurement-and-live-pilots)
14. [Release, migration, rollback, and operations](#14-release-migration-rollback-and-operations)
15. [Decisions, risks, and checklist](#15-decisions-risks-and-implementation-checklist)
16. [References](#16-references)

## 1. Executive direction and scope

### 1.1 Outcome

Build a reliable, fast, evidence-led acquisition workspace for MTK Codex. The user chooses an MTK offering and market; the collector suggests relevant searches, collects permitted public business facts, enriches selected prospects, and hands them to CRM review without losing data or inventing buying intent.

**Success means more human-qualified prospects and useful conversations, not merely more scraped rows.**

The agreed stack is:

1. **Google Maps:** local-business discovery and place details.
2. **Google Search:** organic discovery of business websites.
3. **First-party websites:** bounded public-business contact and workflow observations.
4. **Approved industry lists:** permitted association, institutional, and exhibitor lists, initially through reviewed imports.
5. **CRM referrals:** permission-aware introductions and existing-customer opportunities, recorded through CRM workflows rather than scraping.

This document specifies the next upgrade. It does not claim all five lanes are implemented, approve a particular third-party website, or authorize a live collection run.

### 1.2 Project responsibilities

| Project | Responsibility |
|---|---|
| MTK Collector | Public-business discovery, local durability, enrichment, campaigns, exports, and acknowledged CRM delivery |
| mtkcodex | Approved offering catalog, source approvals, review, ownership, suppression, referrals, promotion, and downstream sales workflow |
| Eclair | Read-only reference for collection mechanics, search-pair UX, progress, detail-tab separation, and challenge handling |

Do not modify Eclair, copy its branding/license catalog, or introduce its proxy/session-evasion features. Retain the collector's IndexedDB foundation rather than copying whole-state storage rewrites.

### 1.3 Paths and precedence

| Alias | Absolute path |
|---|---|
| `COLLECTOR/` | `C:\Users\Kashif\Documents\Kashif\Documentations\mtk-capture\mtk-collector` |
| `CRM/` | `C:\Users\Kashif\Documents\Kashif\Documentations\mtkcodex` |
| `ECLAIR/` | `C:\Users\Kashif\Downloads\Eclair (1)\Eclair` |

This is the canonical dated plan in `COLLECTOR/docs/`. Read it with `MTK_COLLECTOR_V2_PLAN.md`, `MTK_LEAD_ENGINE_BUILD_PLAN.md`, and `docs/RELIABILITY.md`.

- Existing safeguards remain in force.
- This plan extends the earlier Maps-only strategy with **proposed** organic Search, source-approved lists, and referrals; it does not permit arbitrary directory/social scraping.
- Concrete findings and acceptance gates below take precedence over earlier blanket completeness claims.
- Implementation remains phase-by-phase with approval before code changes. This documentation request does not authorize implementation, deployment, commit, or push.

## 2. Evidence, current state, and critical findings

### 2.1 Audited baseline

Source inspection and test execution in this conversation established:

- Collector v1.1.0 at `3b1f6b7`: **72/72 Node tests passed**.
- CRM at `17fd385`: **1110/1110 Vitest tests passed**.
- Eclair manifest v1.3.3 inspected as reference, not live-tested for this plan.
- No real Chrome accuracy benchmark or five-source production validation completed.
- Collector synthetic HTML fixtures/custom DOM shim are not substitutes for actual browser behavior.

These are the audit baseline, not a claim that tests were rerun whenever this document is opened.

### 2.2 Prioritized findings

| ID | Priority | Evidence at audited baseline | Required correction |
|---|---|---|---|
| F01 | P0 | `COLLECTOR/lib/parse-card.js:52` compares `tagName === 'span'`; `tests/fixture-dom.js:29` supplies lowercase, whereas Chrome HTML nodes use uppercase | Browser-correct parsing and tests. Controlled reproduction extracted category/address with `span` but returned empty fields with `SPAN` |
| F02 | P0 | `background.js:641-645` skips workers with persisted `scanning: true` | Recover stale execution ownership; a persistent busy flag cannot be the lock |
| F03 | P0 | `background.js:37-42` backs up all settings, including configured CRM credentials | Exclude tokens from backup/diagnostics/export; reconnect after restore |
| F04 | P0 | `lib/store.js:153-162` trims outbox rows without checking status | Never evict pending, failed, or auth-blocked work; trim acknowledged history only |
| F05 | P0 | `offscreen.js:128` calls `chrome.downloads` in the offscreen document | Offscreen creates Blob URLs; worker performs downloads through messaging; verify in real extension contexts |
| F06 | P1 | `background.js:579-590` performs panels/website work inside discovery | Separate enrichment tasks; slow websites must not block feed capture |
| F07 | P1 | `background.js:595-619` uses database additions/height and may finish on a post-scroll marker before another extraction; loading is unused | Encountered identities/signatures, loading waits, final extraction, partial-limit states |
| F08 | P1 | `lib/dedupe.js:64` merges provenance independently from winning values | Merge value and evidence together. Reproduction retained one phone but attached another phone's source |
| F09 | P1 | `lib/store.js:99-106` accepts phone/domain matches without rejecting conflicting place identities | Preserve branches sharing a switchboard/domain; ambiguous cases require review |
| F10 | P1 | `CRM/src/lib/raw-leads.ts:728-729` integer-parses coordinates; `raw-leads-store.ts` stores only a subset of Maps facts | Preserve fractional coordinates and structured facts through promotion |
| F11 | P1 | `raw-leads-store.ts:265-295` ignores duplicate captures; `COLLECTOR/background.js:254-257` marks whole successful batches sent | Safe revision-aware updates and per-item acknowledgements, including skipped/rejected items |
| F12 | P1 | Created jobs omit campaign purpose; `lib/sync.js:145` hardcodes client capture; scoring can penalize agencies | Persist offering/purpose and route partners to separate scoring/review |
| F13 | P1 | `background.js:667-729` awaits long scans while coordinating; caps are not consistently enforced inside work | Bounded scheduling, concurrency guard, durable counters, in-run checks and cancellation fencing |
| F14 | P2 | `dashboard.js:39-47,435-438` reloads all leads; `LIST_LEADS` materializes the store | Indexed pagination, incremental invalidation, bounded refresh |

Line numbers will move. Keep regression tests for the behaviors, not tests pinned to these locations.

### 2.3 Eclair patterns: adopt selectively

Adopt reusable category/area rows, immediate progress, dedicated detail navigation, found/new/already-saved counts, cleanup-before-restart, idempotent injection, content signatures, and bounded loading/settling.

Some Eclair readiness helpers are not used by its active worker loop. A helper's presence does not prove runtime correctness; implement one tested MTK readiness contract.

## 3. Source strategy and approval policy

### 3.1 Source matrix

| Lane | Current status | Proposed data | Default |
|---|---|---|---|
| Maps feed | Implemented; hardening needed | Name, category, public phone/site, address snippet, rating/count, listing identity/link, coordinates when present | Core discovery |
| Maps detail | Implemented inline; queue redesign needed | Fuller address, contacts, hours, permanent-closure signal, identity | Selective enrichment in reusable tab |
| Google Search | Organic discovery not implemented | Organic title, business destination URL, location/category context, bounded snippet evidence | Optional and explicitly selected |
| First-party website | Optional enrichment implemented; hardening needed | Public business contacts, contact/WhatsApp links, booking/technology observations, structured business facts | Permission required; bounded public pages |
| Industry lists | Approved-list workflow not implemented | Company/category, business website/location, source reference | Reviewed import first |
| CRM referrals | Not a collector scraping source | Referred business, relationship, permission/context note, owner, next action | CRM entry/import; no automatic communication |

Maps/Search discover businesses; websites enrich evidence; lists supplement coverage; referrals are relationship data. They are not interchangeable scrapers.

### 3.2 Maps method

1. Open the real Maps search surface with selected keyword/location and English UI.
2. Classify feed, single-place result, no-results, consent, CAPTCHA and hard block separately.
3. Read rendered cards before scrolling; persist immediately.
4. Enqueue detail work by saved listing identity/URL, not transient card index.
5. Scroll the feed container; observe loading/signatures with bounded waits.
6. Extract again before finishing; distinguish exhaustion, limits, drift and timeouts.

Store requested geography separately from observed geography. Query text and `gl` are hints, not proof that a result belongs to that market.

### 3.3 Google Search method

- Normal public organic results only; no private endpoints or paid search API.
- Separate parser, identity, drift fixtures, verified pagination, budget and checkpoint.
- Ignore ads, unsafe schemes, login-only links and prohibited destinations.
- Canonicalize business URLs and validate redirects before enrichment.
- Preserve original query/source page. Snippets are lower-confidence observations.
- A snippet phone is not automatically the selected business's phone; prefer identity-supported first-party evidence.
- Start with business-category/location queries. Optional contact-focused variants belong to Search, not Maps.
- Share the Google action budget and block/cooldown state with Maps. Adapter switching must never evade a block.

### 3.4 First-party website method

- Public business pages only; explicit permission and source policy.
- At most three HTML pages per task: selected/home page plus up to two useful contact/about pages, excluding a separately bounded robots request.
- Respect robots, minimum one-second domain spacing, task deadline, redirect limit and streamed response-size limits.
- Coordinate domain pacing across workers. A per-task in-memory timer is insufficient.
- Check content type, URL, login paths/forms, challenge pages and prohibited hosts.
- Prefer business mailto/tel and JSON-LD evidence before loose text patterns.
- Record social URLs without visiting them.
- Cache successful results/robots decisions with version, timestamp and expiry; overlapping searches should reuse recent work.
- One timeout does not prove a site is permanently dead. Homepage reachability does not verify every listing fact.

### 3.5 Approved industry lists

Candidates: trade associations, chambers, exhibition exhibitors, institutional/club directories, supplier/distributor lists that permit the intended use.

**No particular external list has been approved or validated by this document.**

Source registry:

| Field | Meaning |
|---|---|
| ID, label, owner | Stable administrative identity |
| Domains/paths and method | Exact scope: manual entry, file import or bounded adapter |
| Permission/terms/license reference | Evidence and conditions of permitted use |
| Approved fields and purpose | Organisational facts, offering/market, data minimisation |
| Approver/date, review due, status | Pending, approved, suspended or expired |
| Retention/attribution | Source-specific obligations |
| Robots/action limits | Constraints for any approved adapter |

Initial flow: select approved source -> upload reviewed CSV -> map columns -> preview -> normalize -> duplicate review -> confirm -> stage. Keep per-row errors visible.

Later adapters need individual approval, tests, rate policy, kill switch and parser. Do not weaken the first-party enrichment blocklist for arbitrary directory fetching. Source approvals cannot enable prohibited platforms.

### 3.6 CRM referrals

- Record referred business, introducer/relationship reference, owner, permission/context, offering and next action.
- Prefer introductions where appropriate; a referral is not automatic marketing consent.
- Check existing leads/customers, suppression and ownership before creating another prospect.
- Referral relationship/contact history stays CRM-side by default.
- Never browse private accounts/inboxes or overwrite customer/deal records with scraped observations.

### 3.7 Exclusions and deferred options

Yelp, Clutch, social networks, login-only platforms, DRAP, proxy rotation and automated messaging remain excluded. A directory's relevance does not override prohibited status.

OpenStreetMap may later supplement coverage through an approved licensed import with attribution. Bing/other general directories are deferred until incremental qualified yield justifies maintenance.

## 4. Product, service, and audience catalog

### 4.1 Single approved catalog

Business inputs: `CRM/src/data/products.ts`, `src/data/services.ts`, `src/lib/product-offer.ts`, and `docs/CLAIMS_REGISTER.md`. Generate a validated collector snapshot, not another manually maintained price list.

Entries include:

- Canonical offering ID/name/family and approved icon/accent.
- Kind: SaaS, configurable solution, custom service, reference project, or partner program.
- Status, sales eligibility, markets/languages, reviewed audiences.
- Suitable sources and unsupported-source explanations.
- Approved features, pricing reference, demo/contact URL and review date.
- Qualification questions, exclusions and recommendation rules.
- Catalog/schema/rules versions and stale-data behavior.

Not every portfolio project is an off-the-shelf SaaS. A `Live` label alone does not validate a disabled public URL. MTK Download Manager can remain informational unless a credible reviewed prospecting pack is approved.

### 4.2 Product/audience packs

These are audience hypotheses, not proof of individual purchase need.

| Offering | Initial keyword families | Fit checks/exclusions |
|---|---|---|
| MTK Meds | Pharmacy, medical store, chemist, independent pharmacy | Counter/inventory/expiry workflow; clinics and supply wholesalers need different qualification |
| MTK Dairy | Dairy farm, cattle farm, dairy cooperative | Herd/milk/breeding operations; milk retail is not automatically suitable |
| MTK Edu | Private school, tuition centre, academy, training institute | Separate school-management, admissions/fees and learning-platform needs |
| InstalEase | Installment shop, appliance dealer, electronics/furniture retailer | Confirm installment sales rather than assuming from category |
| MTK Tijarat | Boutique, cosmetics/gift shop, online retailer, restaurant | Separate retail/COD and food-ordering packs; approved Beta/pilot claims |
| LaraibCreative-style solutions | Fashion brand, bridal boutique, made-to-measure brand | Custom storefront/measurement/order reference, not another brand's storefront subscription |
| Laraib Creative Tailoring-style solutions | Tailoring house, ladies tailor, stitching service | Pickup/measurements/capacity/delivery workflow; custom implementation positioning |
| Shakir Super League | Cricket club, academy, league/tournament organiser | Cricket operations; generic gyms need a different offer |
| MTK Procurely | Wholesaler, distributor, procurement company, relevant logistics | Vendor/order/approval workflow; Beta pilots, not an unqualified mature subscription |
| MTK AlertPro | CCTV installer, security integrator, relevant facilities businesses | Customer versus implementation/reseller partner; no inferred vulnerabilities |
| MTK Radar AI | Content studio, publisher, relevant marketing agency | Publishing workflow; review client/partner purpose and current status |

### 4.3 Service coverage

Every catalog service needs a reviewed audience pack or an honest "Maps is a poor source" explanation.

| Service family | Discovery and qualification |
|---|---|
| Custom software, web apps, mobile apps, desktop apps | Relevant operating businesses via Search/Maps/lists; confirm workflow need rather than treating category as a project brief |
| Ready-made SaaS/white-label | Product audiences or agency-partner packs; preserve purpose |
| CRM/business automation | Reviewed estate agency, recruitment, distribution, travel and other packs; confirm pipeline/integration pain |
| AI integration | Relevant document/contact/operations workflows; industry alone does not imply AI need |
| Call-centre/dialer analytics | Published BPO/call-centre operations; no recordings/private dialer access |
| AI attendance | Relevant organisational buyers; no biometric collection in collector |
| Chrome extensions | Workflow/integration buyers and partners; Search/referrals may fit better |
| Web scraping/data extraction | Explicit public data needs, permitted research and referrals; safeguards still apply |
| Maintenance, modernisation, audits, bug fixing | Public explicit need, referral or human-reviewed opportunity; never infer technical faults from listing |
| AI-built app rescue | Explicit help requests/inbound/referrals; manual/mtk-capture hand-off, not invented Maps-founder searches |

### 4.4 Market and claims correctness

- Separate SME clients, agency partners and founder/rescue lanes.
- Curate local terminology: pharmacy/chemist/medical store; academy/tuition centre.
- Local-language packs require human review; preserve Unicode, do not promise unsupported translation.
- Respect regional prices, product status, trial and demo links.
- At audit time, `product-offer.ts` contains specific PKR offers for Meds/Tijarat and quoted Procurely pilots; old collector dollar-pitch strings are a drift risk.
- Never invent universal trials, production readiness, compliance guarantees or live demo availability.

## 5. Automatic keyword and campaign intelligence

### 5.1 Guided flow

1. Choose SaaS customers, custom-service prospects or white-label partners.
2. Choose primary offering and optional relevant secondary offers.
3. Choose country/city, reviewed neighbourhoods, language and source lanes.
4. Select Discover/Balanced/Deep and visible resource limits.
5. Click **Suggest searches**.
6. Review editable keywords, exclusions, query count, scope and reasons.
7. Confirm campaign; only then may execution start.

Generation is local deterministic logic by default, not paid AI/API use. Do not label it AI generation.

### 5.2 Pack schema

Include pack ID/version, offering/audience IDs, purpose, market/language, primary categories, related categories, local synonyms, exclusions, source-specific templates, priority/reason, review owner/date and maximum expansion.

Use reviewed neighbourhood data. Never fabricate boundaries, radius coverage or location precision from a city name.

```json
{
  "pack_id": "pk-pharmacy-independent",
  "offering_id": "mtk-meds",
  "purpose": "client",
  "language": "en",
  "primary": ["pharmacy", "medical store"],
  "related": ["chemist"],
  "sources": ["maps", "google_search"],
  "qualification": ["Current POS?", "Number of counters?", "Expiry tracking?"]
}
```

### 5.3 Generation rules

- Direct categories first; ambiguous/related categories optional.
- Small keyword x location combinations within a user-approved cap.
- Deduplicate case/spacing/Unicode equivalents without losing meaningful local terms.
- Warn about overlapping searches and expected business duplicates.
- Apply exclusions as fit filters where the source does not reliably support negative query terms.
- Preserve query ID, original/normalized text, pack version, offering, purpose, location and source.
- Do not automatically expand to all synonyms/neighbourhoods or repeat jobs to evade limits.

```text
Goal: SaaS customers       Offering: MTK Meds
Market: Lahore            Mode: Balanced

[x] pharmacy in Lahore
[x] medical store in Lahore
[ ] pharmacy in Gulberg Lahore
[ ] pharmacy in Johar Town Lahore

Why: possible pharmacy counter, inventory and expiry workflows.
Unknown: current software, decision-maker, buying intent and consent.

[Edit keywords] [Save template] [Confirm campaign]
```

### 5.4 Outcome-driven suggestions

Show query-level unique prospects, duplicates, irrelevant results, reviewed qualification, and meetings/conversions when attributable.

- Use reviewed outcomes, not collector score alone.
- Display sample size/time window and insufficient-data states.
- Use minimum samples/smoothed comparisons instead of one-result rankings.
- Do not exclusively credit the last source for a multi-source conversion.
- Recommend changes, but require approval for changes to live scope.
- Never redirect work to another source to bypass a block.

### 5.5 Catalog delivery

Bundle an offline snapshot. Optionally refresh schema-validated versioned **data** through authenticated CRM with expiry/compatibility checks.

No remote executable code, arbitrary selectors, unrestricted permissions or editable safety policy. Valid approved templates work offline; expired offers/approvals are not silently reused.

## 6. User experience, dashboard, and icons

### 6.1 Principles and side panel

Plain language, visible state, reversible edits, explicit scope, progressive disclosure, keyboard access and fast feedback.

- Offering cards: audience, product status, approved icon and concise benefit.
- Four steps: offering -> market -> suggested searches -> review/start.
- Editable keyword chips, exclusions, multi-row keyword/area editor, templates and duplicate-campaign action.
- **Discover:** cards/results only. **Balanced (default):** selectively enrich useful missing fields. **Deep:** add bounded first-party website observations.
- Start acknowledges queueing promptly; it does not hold the UI request open for the whole run.
- Separate discovery/detail/website/delivery counters, current business/action, last success and next eligible time.
- Distinct pause collection, stop all work, cancel campaign, retry task and resume-after-human actions with documented semantics.
- Challenge and parser-drift banners are different; show open-tab, cooldown and useful failure reasons.
- Partial results remain available after stop, timeout or budget exhaustion.
- Keep advanced settings collapsed and avoid decorative animation.

### 6.2 Dashboard

Tabs: Campaigns, Leads, Enrichment, CRM delivery, Activity/health. Source approvals belong in CRM administration.

- Indexed cursor pagination, 100-row default pages, debounced search, bounded rendering.
- Saved filters: offering, purpose, source, campaign, location, evidence age, contact availability, DNC, review and delivery state.
- Incremental invalidation/change notifications; refresh affected pages/aggregates rather than shipping the whole database every 30 seconds.
- Reconcile durable state if notifications are missed; notifications are not the database.
- Evidence drawer: value/source URL/type, observed time, confidence rationale, conflict, score explanation and permitted CRM link.
- Duplicate review displays branch identities and conflicting facts; merging is deliberate and auditable.
- Export preview explains exclusion reasons. Hidden selections must not masquerade as "export filtered."
- Use non-blocking status/toasts for routine actions; confirmations for destructive or scope-expanding actions.

### 6.3 Icon and visual system

Locally bundled SVGs, consistent with the CRM's existing icon style. No icon CDN, emoji-only controls, arbitrary remote artwork or untrusted SVG injection. Preserve required license attribution.

| Purpose | Suggested token |
|---|---|
| Campaign / suggested searches | Target / Search |
| Maps / websites / approved lists | MapPin / Globe / ListChecks |
| Referrals / partners | Users / Handshake |
| Meds / Dairy / Edu | Pill / Milk / GraduationCap |
| Retail / installments / tailoring | Store / CreditCard / Shirt |
| Cricket / security / automation | Trophy / ShieldCheck / Workflow |
| Evidence / CRM delivery / retry | ClipboardCheck / CloudUpload / RefreshCw |
| Waiting / warning / stopped | Clock / TriangleAlert / Square |

Generate toolbar artwork at 16/32/48/128 with readable small-size rendering. Product accents must not conflict with error/success colors.

Every icon-only control needs an accessible name. Include light/dark themes, visible focus, reduced motion, WCAG AA contrast, comfortable targets and plain-language tooltips. Never convey status through color alone.

### 6.4 Onboarding

Explain the separate unsigned-in Chrome profile recommendation, collection limitations, local data, safe backups, permissions, credential handling and human review. Offer a small first campaign and an offline sample walkthrough.

## 7. Durable execution and performance architecture

### 7.1 Target pipeline

```text
Approved catalog + user-confirmed campaign
                    |
          Persistent coordinator
                    |
      +-------------+--------------+
      |             |              |
 Maps/Search    Detail queue    Website queue
 discovery      reusable tab    first-party only
      |             |              |
      +----- committed facts/evidence ----+
                         |
                  Revisioned outbox
                         |
                 Per-item CRM receipts
                         |
              Raw review -> human promotion

Approved lists -> import preview/confirmation -> same fact pipeline
CRM referrals -> private CRM relationship/review workflow, not scraping
```

### 7.2 Persistent short actions

Use run IDs/generations, task IDs, expiring ownership and atomic claim/commit checks. Task states: queued, leased, waiting, paused, done, partial, cancelled, failed. Store machine-readable reasons separately.

- One in-process coordinator prevents overlapping drives; transaction-level ownership protects durable work.
- Each drive performs bounded actions and yields instead of awaiting a whole long campaign.
- Persist `next_action_at`; alarms are the recovery backstop and short timers are responsiveness optimizations.
- Reconcile tabs, expired leases and pending receipts on restart; never trust persisted `scanning`.
- Check run/task ownership before acting and committing. Old async work cannot revive cancelled jobs, close new-run tabs or overwrite new state.
- Versioned idempotent injection prevents duplicate listeners/keep-alive intervals.
- Browser sleep/throttling is expected. Do not claim pings prevent all termination or worker timing is guaranteed.
- Select/document a supported Chrome baseline and feature-detect offscreen/context APIs and alarm behavior rather than trusting stubs.

### 7.3 Initial resource budgets

Conservative Balanced profile:

- At most two Google tabs total: one discovery and one reusable detail tab.
- Maps and Search alternate within the same Google action budget.
- Website queue initially processes one task at a time; any increase needs measurement and domain-safe pacing.
- Keep existing polite gaps and panel-streak cooldowns until pilots justify changes; do not copy shorter Eclair delays as a speed guarantee.
- Keep the existing 300-new-leads/day ceiling, with atomic durable counters/reservations enforced during work. Lower campaign limits win.
- Independently bound queries, encountered listings, new records, Google actions, website pages, wall time, queue depth and sync attempts.
- Apply backpressure when enrichment/delivery falls behind; never create an unbounded promise chain.

Count progress when facts commit, not only when a job finishes. A repeat campaign must not falsely appear exhausted because listings already exist globally.

### 7.4 Readiness, recovery and completion

Use loading state, listing-key signatures, quiet intervals and bounded retries; height alone is insufficient.

- End marker plus final successful extraction -> exhausted.
- Repeated unchanged signatures after settled non-loading waits -> likely exhausted with reason.
- Confirm no-results even without a feed; route single-place results to detail parsing.
- Stuck spinner, missing feed or parser drift -> diagnostic pause/failure, not successful completion.
- Step/action/time/queue cap -> partial with continuation choices.
- Saved pixel/card index cannot reliably resume a virtualized feed. Recover through safe replay plus identity dedupe and encountered-key checkpoints.
- A blocked Google detail task uses the same guard as Google discovery.

### 7.5 Storage and performance

- Index tasks by state/due time/campaign and outbox by due status; index lead update time for incremental views.
- Retrieve selected keys directly rather than all records.
- Wait for IDB transaction completion, not just request success, before acknowledging durability.
- Use narrow multi-store transactions for facts, task progress, counters and delivery intent where required; no network inside an IDB transaction.
- Separate first-discovered, re-seen, enriched, acknowledged and reviewed aggregates.
- Batch compatible writes/UI notifications without delaying initial durability.
- Measure CPU/memory, latency, writes per lead and duplicate enrichment requests before and after changes.

## 8. Lead identity, enrichment, evidence, and scoring

### 8.1 Identity and branches

Preserve original/canonical listing URL, real place ID/CID, normalized name/address, business URL and market. Prefer a genuine saved listing URL over a fabricated place-ID search string for navigation.

1. Same trustworthy place identity -> same branch/listing.
2. Conflicting place identities -> do not merge merely because phone/domain matches.
3. Shared domain/switchboard -> company-relationship candidate, not proof of duplicate branch.
4. Secondary matching needs compatible name/location and sufficient evidence.
5. Ambiguous candidates go to review.

Stable record IDs and aliases survive stronger identifiers arriving later. Do not truncate arbitrary identity strings to fit wire fields. Use bounded versioned canonical IDs/hashes with namespace/migration tests.

### 8.2 Evidence and safe merges

Each observation includes field/value, source kind/URL, observed time, extractor/rules version and bounded confidence/rationale.

- Merge winning value and provenance together; retain useful conflicts.
- Protect human-corrected fields.
- Distinguish `observed`, `not_observed` and `unknown`.
- Missing website/booking link does not establish absence.
- "Closed now" is not permanently closed.
- Published contact/valid phone format does not verify ownership or consent.
- Technology hints are observations, not a security/code audit.

Reuse compatible concepts from `CRM/src/lib/business-prospect.ts`. Extend schemas deliberately for collector evidence; do not pretend a website observation has a Maps source URL.

### 8.3 Enrichment policy

After initial save and preliminary fit:

- Queue detail work if identity/address/contact verification is useful.
- Queue website work for permitted known sites missing public contact or relevant workflow observations.
- Reuse recent completed work for the same identity/site/rules version.
- Retry transient failures with limits; do not repeatedly retry prohibited, login-only or robots-disallowed tasks.
- Prioritize valuable aging prospects for recheck rather than indiscriminate repeat collection.
- Detail work uses saved identity/URL, not an unstable feed-card index.

### 8.4 Scores and freshness

| Concept | Meaning |
|---|---|
| Fit | Match between observed business and selected offering/purpose |
| Evidence completeness/confidence | Amount, recency and identity support of useful data |
| Buying intent | Explicit current need when actually observed; usually unknown for Maps |

Share versioned tested pure rules/generated snapshots between preview and CRM validation. The audited CRM largely trusts Maps score/tier and routes rows to review; server-side rule validation is a proposed upgrade, not existing parity.

Partner rules differ from SME competitor exclusions. Not every agency is a competitor, and not every development shop is a qualified partner.

Calculate freshness from evidence dates at read/export time: proposed fresh <=7 days, recent <=30, stale <=90, expired >90, otherwise unverified. Show per-field age. Recheck scheduling is best effort while the browser can run, not a guarantee when Chrome is closed.

Recommendations suggest solutions and questions. Never invent budget, software faults, staff size, decision-makers, consent or buying intent.

## 9. CRM contract, acknowledgements, and safe updates

### 9.1 Additive versioned contract

Extend the existing capture-token pathway rather than embedding database credentials or creating an unrelated ingest service.

Negotiate client family (`collector`/`capture`), extension/payload version, sources, catalog/rules versions and per-item receipt support. Fix collector-version reporting end to end; do not compare the two extensions against the wrong product version.

Proposed observation envelope:

```text
schema_version, client_family, record_id, revision, campaign_id, query_id
source_kind, source_reference, observed_at, offering_ids[], purpose
business identity, structured address/location, fractional coordinates
public contacts, evidence[], stages, freshness basis
fit score and rules version
```

Strictly validate sizes/types and source policy. Industry records need approval/import lineage; referral details use CRM-side permissions.

### 9.2 Persistence and promotion

Inspect migration numbering before choosing the next additive migration. Preserve identity, address/city/region/country, fractional lat/lon, evidence/freshness, product/purpose/campaign/source metadata and rules version.

- Typed columns for frequent filters; validated bounded JSON for detailed observations where appropriate.
- Keep raw review separate from sales leads.
- Preserve supported structured fields through promotion, not just notes.
- Migrate lead storage/types where needed instead of silently discarding facts.
- Existing CRM role, review and outreach controls remain authoritative.

### 9.3 Per-item delivery receipts

Receipt identity: record/client reference + revision + permitted CRM reference/link.

Outcomes: `created`, `updated`, `already_current`, `rejected`, `retryable_failure`.

- Only an acknowledged revision becomes sent; HTTP 200 is insufficient.
- Show rejection reasons; retry retryable items only.
- Later edits create new immutable revisions; old in-flight acknowledgements cannot mark newer data synced.
- Serialize outbox draining; server writes are idempotent under parallel/replayed requests.
- Retry a response lost after server commit safely.
- Bound requests/attempts; honor `Retry-After`, auth parking and exponential backoff with jitter.
- Manual retry must not bypass server-directed cooldowns.
- Never trim pending work; retain bounded acknowledged history per revision.
- For old servers, show explicit compatibility status rather than pretending skipped rows were saved.

### 9.4 Safe updates and review

Refresh only permitted newer/stronger machine observations. Preserve human edits, ownership, review/rejection, DNC, communication history, deal state and customer relationships.

Cross-user dedupe must not leak other owners' details or transfer ownership. Return minimal permitted "exists/review required" information.

CRM views cover business/Maps prospects, organic website prospects, approved lists, partners, and permission-aware referrals. Show evidence age/completeness, product fit, conflicts, attribution and receipt/rejection state.

Promotion stays explicit and review-first. The collector never sends messages, creates opt-in or overrides suppression.

## 10. Security, privacy, and operating boundaries

1. No paid scraping services, third-party keys, private Google endpoints, proxies, stealth, fingerprint spoofing, CAPTCHA automation or rate-limit bypass. Existing authenticated **internal CRM API** is the approved integration exception.
2. Challenge -> pause Google work -> notify human -> cooldown -> deliberate verified resume; do not reload solved pages unnecessarily.
3. No social/DRAP/login/inbox/personal-profile scraping. Minimize personal information; collect public organisational contacts only.
4. Source permissions/terms review remains necessary; robots compliance is not blanket authorization.
5. Restrict token access to trusted extension contexts where supported; validate CRM origins, redact logs and prevent credential forwarding to arbitrary redirects.
6. No credentials in backups, diagnostics, exports, examples or repository artifacts. If prior backups exposed a token, recommend owner-controlled rotation; redaction cannot secure old copies.
7. Restore via validated staging/confirmation and a secret-free pre-restore backup. Restore or explicitly preserve pending delivery intents; never silently clear them. Failure must leave recoverable state.
8. Block loopback/private/link-local IP literals, local/reserved hostnames, unsupported ports, URL credentials, unsafe schemes/paths. Validate redirects. Host filtering alone does not solve every DNS-rebinding/private-resolution risk; document residual limits.
9. Enforce streamed byte caps, deadlines, content type, page limits and cancellation. Coordinate offscreen creation so concurrent tasks cannot create duplicate documents.
10. Sanitize displayed text/links. Use field-aware CSV formula/control-character defenses while preserving validated E.164 numbers; quoting alone is insufficient.
11. CRM DNC is authoritative. Any limited suppression feedback requires permissions/minimal data; do not replicate CRM history into the extension.
12. No external telemetry by default. Diagnostics are bounded, redacted and user-initiated.

## 11. Data model and proposed file map

These names are proposals to refine during phase scoping, not existing implementations.

### 11.1 Durable entities

| Entity | Essential fields |
|---|---|
| Campaign | ID, offering/purpose, source scope, markets, approved queries, mode, budgets, catalog version, status |
| Query | Stable ID, source, original/normalized text, location, pack version, reason and limits |
| Run/task | Run/generation, task ID/type, campaign/listing/site identity, lease, heartbeat, next action, attempts, result/reason |
| Lead/identity | Stable record ID, branch/company relation, aliases, normalized facts, first/last observed |
| Observation | Field/value, source URL/type, timestamp, confidence/rationale, extractor version |
| Outbox/receipt | Record + revision, frozen payload, status, attempts, next attempt, receipt/reject reason |
| Import | Approval/source reference, lineage, mapping, row errors, preview/confirmation |
| Event/aggregate | Bounded logs and durable campaign/source/period counters |

CRM additionally owns source approvals, referrals, permission notes, review outcomes, suppression, relationships and sales links.

### 11.2 Collector file map

| Existing/proposed path | Responsibility |
|---|---|
| `background.js` | Thin event/message entrypoint, scheduler bootstrap, permission-aware routing |
| `content.js`, `lib/parse-card.js`, `lib/parse-panel.js` | Idempotent Maps handlers and browser-correct parsing |
| `lib/scheduler.js`, `lib/tasks.js` (new) | Durable coordination, leases, run fencing, budgets, cancellation |
| `lib/sources/maps.js`, `google-search.js`, `industry-list.js` (new) | Explicit source adapters/contracts |
| `lib/parse-search.js` (new) | Organic-result parser, canonical URLs, drift reporting |
| `lib/catalog.js`, `lib/keywords.js`, `lib/campaigns.js` (new) | Offering validation, packs, preview/generation |
| `lib/store.js`, `dedupe.js`, `score.js`, `sync.js`, `export.js` | Transaction completion, identity/evidence merging, scores, revisioned delivery, safe export |
| `offscreen.js` | DOM/Blob work; worker owns extension API actions |
| `config/offerings.json`, `keyword-packs.json`, `source-policy.json` (new) | Approved data snapshots; safety policy not user-editable |
| `sidepanel.*`, `dashboard.*`, `icons/` | Guided setup, incremental views, evidence/delivery UX, local icons |
| `scripts/` | Deterministic catalog/snapshot generation and validation |
| `tests/` | Unit, failure-injection, scale and browser fixtures |

Extract modules incrementally; do not rewrite the whole extension before reproducing P0 failures.

### 11.3 CRM file map

Read relevant installed Next.js documentation before writing code, as required by `CRM/AGENTS.md`.

- `src/data/products.ts`, `services.ts`, `src/lib/product-offer.ts`: source-of-truth business inputs; do not change claims without approval.
- New catalog/keyword-pack export and source-approval modules, following existing structure.
- `src/app/api/capture/route.ts`, `src/lib/raw-leads.ts`, `raw-leads-store.ts`: negotiation, receipts, validation and safe persistence.
- `src/lib/business-prospect.ts`, lead types/storage: compatible evidence and structured promotion.
- `src/components/admin/RawLeadsBoard.tsx`: prospect/source/product views, evidence, partner handling.
- Referral/source-approval UI/APIs consistent with existing CRM permissions.
- Additive `supabase/migrations/<next>_...sql` and matching file-storage fallback.
- `extension/mtk-collector/`: generated runtime snapshot, never an independently hand-edited fork.

## 12. Delivery phases and acceptance gates

Each phase starts with exact file scope, risks and tests. Obtain approval, add failing regressions, implement narrowly, prove acceptance, update docs, then stop for review. Estimate effort after scoping; do not invent completion dates.

| Phase | Scope | Acceptance / stop gate |
|---|---|---|
| 0 — Baseline/design fixtures | Reproduce browser mismatches; catalog/source schemas; benchmark baseline | Known P0 failures reproduced; fixture provenance and baseline recorded |
| 1 — Correctness/data safety | F01-F05, evidence merge, precise coordinates, secret-free backup/restore, capability checks | Correct browser fields; real Chrome download; protected pending work; consistent evidence; no exported credentials |
| 2 — Durable engine | Coordinator/tasks, stale-lock recovery, run fencing, bounded actions, caps/quiet hours | Kill/restart/tab-close/cancel/stop-start tests cannot lose committed data, revive cancelled work or act under stale ownership |
| 3 — Enrichment/performance | Dedicated detail tab, website queue/cache, readiness/final extraction, branch-safe identity, backpressure | Slow sites do not stall discovery; distinct branches survive; no false completion; bounded resources |
| 4 — Catalog/smart campaigns | Approved offerings, local keyword generation, purpose persistence, previews, icon tokens | Reviewed pack or unsupported explanation per selectable offer; bounded editable queries; correct claims/links |
| 5 — CRM fidelity | Additive schema, capabilities, per-item receipts, safe updates, promotion and partner lane | Capture-to-promotion facts preserved; safe retries; ownership/DNC protected; no false sync badges |
| 6 — Organic Search | Adapter/parser, checkpoints, ad/host filters, shared Google guard | Browser fixtures pass; no ads/prohibited visits; verified paging/recovery; review-first staging |
| 7 — Lists/referrals | Source registry, reviewed import preview, attribution, CRM referral flow | Unapproved/expired lists blocked; row errors visible; license/context retained; no invented consent/outreach |
| 8 — Rich UX/scale | Incremental dashboard, saved views/templates, evidence/conflict drawer, accessible icons | Measured responsive 10k-lead dataset; accurate counts/filter/export; keyboard/theme checks |
| 9 — Pilot/release | Controlled markets/offers, recovery exercises, migration rehearsal, generated zip | Accuracy/reliability/qualified-yield report; package and rollback validated |

Thin previews/onboarding can land with earlier phases, but polish must not delay P0 fixes. Phase 5 depends on the agreed catalog/identity contract. New adapters use the durable engine, not another standalone loop.

## 13. Testing, measurement, and live pilots

### 13.1 Automated test matrix

| Area | Required scenarios |
|---|---|
| Browser parsing | Uppercase tag names, real selectors, text/ARIA fallback, visible loading, single-place/no-results/end-marker |
| Search | Organic/ads separation, canonical redirects, wrong-business snippet phones, paging drift, Unicode/local terms |
| Execution | Worker dies after save/before checkpoint; stale lock; lease expiry; parallel drives; cancelled commit; stop/start race; discarded/replaced tab; duplicate injection; browser sleep |
| Feed | Constant height/new listings; stuck spinner; delayed final cards; globally known businesses; zero parse with rendered cards; partial caps |
| Data | Fractional coordinates; branch/domain conflicts; aliases; evidence/value consistency; protected human edits; unknown/absent; aging evidence |
| Storage | Request succeeds then transaction aborts; quota errors; schema/blocked upgrade; index migration; bounded logs; unsent retention; secret-free restore of pending work |
| Sync | Partial receipt/rejection; response lost after commit; old/new revisions; parallel alarm/manual drain; 401/403; 429/Retry-After; timeout; old server; ownership privacy |
| Catalog/keywords | Deterministic bounded output; market variants; dedupe; unsupported offers; stale claims; partner purpose; no policy override |
| Security | Private/local URLs; credentials/ports/path guards; redirects; prohibited hosts; robots; streamed size/deadline; cancellation; HTML/URL/CSV injection |
| UI | Filters/hidden selections; page-cursor consistency; incremental reconciliation; honest partial/error states; keyboard/theme/accessibility |

Keep lightweight Node tests, correcting unrealistic stubs. Add a development-only real Chromium fixture/extension smoke layer; do not ship browser-test dependencies in the extension. Automated browser tests use local fixtures first. Live third-party runs need separate approval and budgets.

### 13.2 Proposed performance budgets

These are targets to measure on documented hardware, not present performance claims.

| Metric | Target |
|---|---|
| Committed-save to visible update with dashboard open | p95 <=1 second on recorded pilot hardware |
| First-page interaction on 10k local leads | p95 <=1 second after DB open on pilot hardware |
| Routine sidepanel state | No full lead/evidence-table materialization |
| Stop | Prompt UI acknowledgement; no new action after cancellation observed; abort in-flight requests where supported |
| Recovery loss | Zero loss of committed facts or pending delivery intent in interruption tests |
| Queue/memory | Bounded by configured limits; no unlimited promise growth |
| Duplicate enrichment | Reuse recent identity/site/rules results unless explicit recheck requested |

Record cold/warm behavior, OS/Chrome, hardware, dataset, p50/p95, memory sampling, network and mode. Do not promise leads/hour or a percentage speedup without comparable runs. Removing responsible delays is not a performance optimization.

### 13.3 Pilot sequence

1. Offline Chrome smoke: fixtures, permissions, Blob/download, injection, worker restart.
2. Small approved Lahore pharmacy campaign, target 10 new records; manually compare observable fields.
3. Two contrasting packs, e.g. tailoring/custom solutions and dairy farms; validate exclusions.
4. Small approved agency-partner pilot; verify scoring and CRM routing.
5. Organic Search pilot only after adapter gates pass.
6. One approved industry-list import and CRM referral, without automated follow-up.
7. Another country only after local terminology/phone fixtures and a small approved pilot.

Require at least **95% accuracy on observable core fields** in a manually labelled sample. Report sample size, source-missing fields, false positives and denominator. Synthetic accuracy is not live accuracy.

After each recovery exercise, reconcile final durable state. Compare capture -> sync -> review -> promotion for identity, contacts, geography, evidence, offering/purpose and protected human fields.

### 13.4 Business metrics

Per source/pack: completed/partial queries, encountered listings, new prospects, updates, duplicate/irrelevant ratio, usable public contacts, evidence age, reviewed qualification, meetings and attributed customers.

Separate "new this hour" from "re-seen this hour." Listing reviews are not verified buying intent. Show insufficient-data and attribution limitations.

### 13.5 Existing validation commands

```powershell
# COLLECTOR/
node --test

# CRM/ — direct Node invocations work around PowerShell wrapper restrictions
node node_modules\vitest\vitest.mjs run
node node_modules\typescript\bin\tsc --noEmit
```

Add browser/build commands after tool selection. Never report a command as passed without actual execution/output for that phase.

## 14. Release, migration, rollback, and operations

1. Deploy additive CRM storage/capabilities before collector changes that require them.
2. Test Supabase migrations and file-storage fallback in staging.
3. Upgrade local IDB without deleting leads, aliases, pending work or safe settings. Explain blocked upgrades and closing other extension pages.
4. Keep new adapters off until approved/enabled; default to a conservative Balanced Maps campaign.
5. Select release version at implementation time; update manifest, handshake, tests, runtime snapshot and package together.
6. Generate snapshot from an explicit runtime manifest; validate file parity, imports/assets, icons and exclusion of tests/private files from zip.
7. Diagnostics include schema/catalog/rules/source versions but no tokens or unnecessary contacts.
8. Separate kill switches for discovery/enrichment/list adapters/delivery. Google block still stops all Google adapters.
9. Rollback disables new actions first and preserves records/revisions. Never blindly downgrade incompatible IDB or destructively reverse migrations.
10. Document compatibility ranges, recovery, approval renewal, token revocation and restore. An old release may require a forward-compatible patch, not blind reinstall.

Warnings: parser drift, feed timeout, growing enrichment queue, oldest pending age, token rejection, schema mismatch, approval expiry, stale catalog, quota pressure and repeated website failures.

## 15. Decisions, risks, and implementation checklist

### 15.1 Recorded decisions

- Five-source stack; existing Maps/website foundation is hardened, not discarded.
- Organic Search is proposed and optional, not already shipped.
- Lists use reviewed imports first; adapters need individual approval.
- Referrals are CRM relationship data, not scraping targets.
- Local deterministic keyword intelligence; no paid AI/API requirement.
- Offering-first UX with distinct SaaS/custom-service/partner purposes.
- Local accessible icons, honest progress, review-first promotion.
- No proxy/evasion, social/login scraping, DRAP, Yelp or automated messaging.

### 15.2 Confirm during phase scoping

- First pilot offering/market and budgets.
- A specific permitted list/license, if any.
- Reviewed local-language/country keyword packs.
- Chrome baseline and development-only browser-test runner.
- Concurrency changes, only after measurement.
- Sales-enabled products and approved claims/demo/pricing references.
- Attribution and minimal suppression-feedback permissions.
- Retention for rejected evidence, imports and acknowledged history.

### 15.3 Principal risks

| Risk | Mitigation |
|---|---|
| Markup/terms change | Browser fixtures, drift stop, approval review, no bypass |
| Keyword volume creates noise | Small reviewed packs, branch-safe identity, qualification feedback |
| Enrichment consumes resources | Durable bounded queues, backpressure, cache |
| Sync overwrites sales work | Field ownership, revision receipts, protected edits |
| Broad permission reaches unsafe URLs | Destination guards, source scope, bounded requests |
| Product/price claims drift | Generated approved catalog and parity tests |
| Harness differs from browser | Chromium smoke/fixtures and interruption pilots |
| Source expansion becomes scope creep | Source gates and incremental qualified-yield measurement |

### 15.4 Build checklist

- [x] Approve extension Phase 1 scope; reproduce critical collector failures.
- [ ] Correct browser parsing, download, backup and pending-work safety. *(Extension changes and Node tests implemented; real Chrome acceptance pending, see §15.5.)*
- [ ] Prove ownership/restart/cancellation recovery. *(Durable engine with run fencing implemented and covered by Node regressions, see §15.5; real-Chrome restart/worker-kill acceptance pending.)*
- [ ] Separate discovery/enrichment with resource bounds. *(Website queue, cache, backpressure, readiness and branch-safe identity implemented with Node regressions, see §15.5; dedicated detail tab and real-Chrome slow-site/stuck-spinner drills pending.)*
- [ ] Approve catalog, keyword packs, source scope and UI terminology. *(Validated catalog snapshot, reviewed audience packs, deterministic bounded suggestions and the sidepanel suggestion flow implemented with Node regressions, see §15.5; final terminology/claims sign-off remains an owner approval.)*
- [ ] Preserve structured evidence and client/partner purpose through CRM. *(Extension-side fidelity implemented with Node regressions — versioned envelope, per-item receipts, rejection/review routing, honest counts, see §15.5; CRM-side persistence, promotion and board work remains pending in mtkcodex.)*
- [ ] Add revision acknowledgements and protected updates. *(Extension-side receipt/revision protocol implemented with Node regressions, see §15.5: per-lead data revisions on the wire, only acknowledged revisions marked sent, stale-revision/protected-field rejections routed to review instead of retry, Retry-After cooldowns manual drains cannot bypass; CRM-side safe-update logic remains pending in mtkcodex.)*
- [ ] Add organic Search only after parser/safety gates. *(Implemented and covered by Node regressions, see §15.5: `lib/parse-search.js` separates organic results from ads/prohibited/login/unsafe/internal destinations with per-reason drop counts, `/url` unwrap and tracking-param canonicalization; verified Next-cursor paging persists `next_start`/`search_pages` and resumes at the saved cursor; search rides the same durable engine and shares the Google guard with Maps (a block on either lane parks both); rows stage review-first (`needs_review`, snippet evidence only, snippet phones never parsed, never auto-sent to the CRM) and the whole source is off until enabled in the sidepanel. Live Chrome validation of the parser against today's real result markup — and periodic re-validation — remains pending: the fixtures are hand-built, so selectors need the real-page drill before trusting live runs.)*
- [ ] Add approved list imports and CRM referrals without prohibited scraping. *(Extension list pipeline implemented and Node-tested; no sources approved by default. Owner licensing approvals, real-browser import drill and CRM referral flow remain pending.)*
- [ ] Prove dashboard scale/accessibility and correct exports. *(Extension Phase 8 implemented: bounded indexed paging, saved filter templates, evidence/conflict drawer, explicit export scopes and local accessible icon tokens. Native Chrome fixture checks passed on 10k seeded leads, including v6→v7 migration and keyboard/theme smoke; broader screen-reader/contrast audit and representative field-pilot measurements remain pending, see §15.5.)*
- [ ] Complete measured pilots and migration/rollback rehearsal.
- [ ] Obtain separate approval for implementation, live runs, release, commit/push and deployment.

### 15.5 Implementation log

**16 December 2026 — extension-side Phase 1, local working-tree implementation.**
Reviewed `phase1-correctness-data-safety.txt` and implemented all its collector
behaviors, tightening the scan-lock race, restore failure handling and stale-reply
checks rather than applying those portions verbatim. No release, commit, push,
deployment or live collection is implied by these edits.

Baseline: `node --test` **72 passed, 0 failed**. Before production edits, the
targeted regression run (`node --test tests/plan-phase1.test.js tests/phase3.test.js
tests/phase4a.test.js`) reported **17 passed, 13 failed**, exposing the existing
parser, backup, outbox, download, merge, identity and sync failures. After changes,
`node --test`: **97 passed, 0 failed** on Windows / Node **v24.19.0**.

| Finding | Implemented behavior |
|---|---|
| F01 | Case-insensitive feed span detection; fixture DOM exposes Chrome-style `tagName`/`localName` |
| F02 | Process-local scan lock acquired before any await; persisted stale flags recover with an event |
| F03 | Allowlisted portable settings; tokens excluded on backup/legacy import; existing local connection preserved or reconnection requested |
| F04 / §10.7 | Only sent history may be trimmed; all unresolved outbox entries stay in place during atomic database restore |
| F05 | Offscreen creates Blob URLs; worker downloads and releases them; serialized creation and capability fallbacks |
| F08 | Value and winning provenance move together, including panel merges; unrelated/losing sources do not overwrite evidence |
| F09 | Conflicting place ID/CID rejects a duplicate match; non-unique indexes continue through sibling hits |
| §9.3 (partial) | Serialized drains, unique local snapshot IDs and transactional compare-and-update reject stale successes/failures; counters reflect applied updates |
| §7.5 / §10.7 | Writes await transaction completion; restore validates keys, requires idle execution and starts a safety backup; aborted replacement rolls back database changes |

Coverage is in `tests/plan-phase1.test.js` plus updated existing fixture/export
tests. The IDB harness now models transaction completion/abort/rollback but is
not a full browser implementation.

**Remaining acceptance:** offline real-Chrome parsing/download/context checks and
worker-kill exercises; fractional coordinates through CRM (F10); complete per-item
receipts/server revision semantics (F11, Phase 5); broader ownership/cancellation
fencing (Phase 2). Settings and IndexedDB are separate storage systems; the
pre-restore backup remains the recovery path for a later settings-write failure.
Backup files do not transfer pending payloads to another browser; restore preserves
the current browser's unresolved queue. Rotate/revoke tokens exposed in old backups.

**16 December 2026 — extension-side Phase 2 (durable engine with run fencing),
local working-tree implementation.** Reviewed `phase2-durable-engine.txt` and
implemented its run generations, fenced compare-and-update job mutations,
single-flight scheduling, in-run quiet-hours parking, restart reconciliation and
owner-checked tab handling — with deliberate deviations where the supplied patch
had data-safety gaps, rather than applying it verbatim. No release, commit, push,
deployment or live collection is implied by these edits.

Baseline before Phase 2 edits: `node --test` **97 passed, 0 failed**. The Phase 2
acceptance suite (`tests/plan-phase2.test.js`) was written first and reproduced
the gaps on that baseline. After changes, `node --test`: **117 passed, 0 failed**
on Windows / Node **v24.19.0**, including 20 Phase 2 tests.

| Supplied-patch behavior | Implemented result (deviations noted) |
|---|---|
| Run generations | Every Start mints a `run.id`; each lease carries a `{runId, owner, jobKey, tabId}` fence re-checked before every step/panel/save/checkpoint/finish/requeue through owner-and-run compare-and-update store methods |
| Daily cap / counters | **Deviation:** counters live in an IndexedDB `execution` store (DB v4→v5), published to `chrome.storage` only as a UI mirror; cap and job target are enforced per committed lead inside one `saveLeadIfOwner` transaction. The supplied patch counted the lead before saving it, so a failed save burned cap budget; the atomic commit rolls back lead, budget, seen marker and job progress together |
| Control plane | Start/Stop/block handling/resume and run creation serialize through one `control()` promise queue; worker-list mutations go through serialized `stateWrite`/`mutateWorkers`, so a Stop during tab creation cannot publish a stale worker into the next run; `isRunning()` fails closed on storage errors |
| Scheduling | Single-flight `drive()` with a bounded follow-up pass; scans launch without awaiting; quiet hours arriving mid-run park the job (`last_error: 'quiet_hours'`, no attempt burned) and release its tab; readiness cannot skip a persisted breather |
| Restart reconciliation | Dead tabs and orphaned leases requeue as `reconciled_after_restart` without burning attempts, cancelled jobs stay cancelled, live workers keep their owner and `next_action_at`, orphan tabs are reaped after boot, and page-ready/tab listeners wait on the reconciliation barrier |
| Tab lifecycle | `onRemoved`/`onReplaced`/`onUpdated` act only through `updateJobIfOwner`; a replacement keeps the new owner and progress while the old tab's late scan is fenced out; CANCEL_JOB closes the tab the job still owns |

Supporting changes: `ownerPrefix` uses `crypto.randomUUID()`; the fake-IDB
harness now serializes transactions against a shared scope like real IDB
(Phase 1's harness modeled only completion/abort/rollback); older unit suites
keep their tiny in-memory Store through a `withDurableStoreStub` adapter, while
the Phase 2 acceptance tests run the real transactional store with
commit-failure injection.

**Remaining acceptance:** Phase 2 guarantees are Node-harness results. Real
service-worker restarts, genuine IDB transaction interleaving under load, and a
worker-kill exercise in real Chrome are still required, in addition to the
Phase 1 offline Chrome items above.

**16 December 2026 — extension-side Phase 3 (enrichment and performance), on
top of `6909279`.**

Baseline: on `6909279`, `node --test` hung in the Phase 2 quiet-hours test and
13 later tests were cancelled. Cause: `abortableSleep` called `timer.unref()`,
which let the Node test runner exit mid-sleep. The `unref()` call is removed (a
service worker has no use for it). After Phase 3: `node --test` **129 passed,
0 failed**, including 12 new tests in `tests/plan-phase3.test.js`, all of which
fail on `6909279`.

What changed:

- **Website queue (§7.3, §8.3).** IndexedDB v6 adds `tasks` and `site_cache`.
  Discovery only enqueues website work (`queueWebsiteWork`) and moves on; a
  single-flight drain runs one website task at a time under a lease, so a slow or
  hung site never stalls the feed. Open tasks are capped (default 200); beyond it
  the lead's website stage is `deferred` and a `website_backpressure` event is
  logged. Results are cached per site and rules version (`website-v1`, 7 days for
  success, 24 h for a final refusal), so branches sharing a site cost one fetch.
  Transient failures (timeout, fetch/offscreen errors, 5xx) retry with
  exponential backoff up to 3 attempts; robots/login/prohibited refusals are not
  retried. Results are applied in one `tasks`+`leads` transaction that checks the
  lease owner, and a reply that arrives after Stop or a new run is discarded.
  Stop, cancel and restart reconciliation release or cancel tasks without
  spending an attempt.
- **Readiness and completion (§7.4).** The end-of-list marker triggers one final
  extraction before the job is done (`finish_reason: end_of_list`). "Settled" now
  also needs an unchanged record signature and no loading spinner. A spinner that
  never clears pauses the job as `feed_stuck_loading` with a `parser_drift`
  event. Hitting the step cap (default 300) ends the job as `partial`, not done.
  Without a feed, the content script confirms a no-results page, or reads a
  single-place result from its panel; that record keeps its panel evidence and is
  not opened again.
- **Branch-safe identity (§8.1).** A shared phone or website alone no longer
  merges two listings: the names must match closely and the locations must be
  within 150 m (or the addresses must match). A distinct branch is saved on its
  own with `related_leads` entries (`shared_phone` / `shared_domain`) as
  relationship candidates for review.

Existing tests adjusted: the feed-settle test now takes six steps (the first
unchanged step only sets the signature baseline); the Phase 2 late-website-reply
test now asserts the queued task is cancelled rather than reading the
checkpoint; the Phase 1 store test asserts branch-safe phone matching; one
Phase 4a test waits for the asynchronous website block count.

**Remaining for Phase 3:** the dedicated reusable detail tab (it changes the
two-tab budget and needs measurement in real Chrome, §15.2), and real-Chrome
drills for a slow site, a stuck spinner, a no-results search and a single-place
search. CRM-side display of `related_leads` and website enrichment state belongs
to the RawLeadsBoard work in mtkcodex.

**16 December 2026 — extension-side Phase 4 (catalog/smart campaigns), local
working-tree implementation.** Read the CRM inputs (products.ts,
CLAIMS_REGISTER.md, §4 of this plan) without modifying the CRM repo and
generated a validated collector snapshot: `config/catalog.json` (versioned,
provenance-carrying, stale-after-90-days) plus `config/packs.json` (12 reviewed
audience packs with qualification questions, fit-filter exclusions and sources).
`lib/campaign.js` is a local deterministic suggestion engine — pure, reviewed
logic, not AI: modes (Discover/Balanced/Deep), user-capped and hard-capped
(12/40) query generation, Unicode/case/spacing keyword folding, stable query
ids, per-query pack/offering/purpose/source metadata, overlap and
out-of-market warnings, and explicit refusals for stale packs, expired
approvals and offerings without a Maps lane (the downloader stays
informational; service lanes explain why Maps is a poor source instead of
inventing keywords). A `SUGGEST_QUERIES` background message serves the
sidepanel's new "Suggest searches" flow with editable keyword chips; only the
confirmed subset queues. The catalog records claims-register conflicts (e.g.
InstalEase's Live label with a dead URL) instead of presenting them as live.
`node --test`: **137 passed, 0 failed** (8 new Phase 4 tests in
`tests/plan-phase4.test.js`). Owner approval of final wording/claims and
CRM-side refresh tooling remain pending.

**16 December 2026 — extension-side Phase 5 (CRM fidelity), local working-tree
implementation.** Read the real CRM contract read-only (`mtkcodex/src/app/api/
capture/route.ts`, `src/lib/raw-leads.ts`, `src/lib/capture-v2.ts`) before
implementing, and verified compatibility both ways: the CRM's
`parseCaptureRequest`/`parseMaps` ignore unknown fields, so the new additive
versioned envelope (`schema_version: 2`, `client_family: 'collector'`,
collector version, catalog/pack/rules source versions, `receipts_requested`)
and the new `maps.revision` field are safe against the live server, whose
actual response shape drove the fallback design. The outbox drain now speaks
per-item delivery receipts: only a receipt acknowledges a row (HTTP 200 alone
is not), `created`/`updated`/`already_current` mark sent with the CRM's row
reference and revision, `rejected` is terminal — the reason is kept with a
`needs_review` flag, never retried, and excluded from bulk SYNC_ALL (explicit
per-lead re-sync stays a human decision) — and `retryable_failure` rides the
existing backoff ladder, honoring a receipt-level `retry_after_ms`. Old servers
get an explicit `legacy` compatibility mode recorded per entry and event: rows
they skip are identified by URL (their real wire shape `skipped:
[{url, reason}]`) and keep the CRM's own reason while the rest is
acknowledged; skips that cannot be attributed fail the whole batch — skipped
rows are never claimed as saved. A server-directed `Retry-After` cooldown is
recorded per entry and cannot be bypassed by forced manual drains. Every lead
write stamps a new immutable data revision, which travels in each sync item.
Collector-version reporting is fixed end to end (`collectorVersion` flows
through CRM_TEST to the sidepanel; the CRM already exposes it on GET
/api/capture). Sync counts are honest everywhere: `countOutbox`, `GET_STATE`,
`SYNC_ALL` and the `LIST_LEADS` dashboard projection expose `rejected` and
`needs_review`/`crm_ref`/`crm_revision`/`receipts_mode` per lead, with
payloads still never leaving the worker. `node --test`: **143 passed,
0 failed** (6 new tests in `tests/plan-phase5.test.js`, plus three
`phase6.test.js` count assertions updated for the new `rejected` counter).
CRM-side schema/migrations, receipt storage, safe updates, promotion and
RawLeadsBoard display remain pending work in mtkcodex; nothing here modifies
that repo.

**16 December 2026 — extension-side Phase 6 (organic Search), local working-tree
implementation.** A second source lane through the existing durable engine —
one scheduler, one lease/fence discipline, one shared Google guard; a new source
is a scan flavor, never a second loop with its own rules. `lib/parse-search.js`
reads only the normal public results page (`udm=14`): every `div.g` result block
is classified before it is recorded — `/aclk` ads, never-visit hosts (the shared
compliance blocklist), login-only destinations, unsafe schemes and Google's own
internal links are dropped with per-reason counts instead of silently shrinking
the list; Google `/url?q=` redirect wrappers are unwrapped and tracking parameters
stripped to a canonical business URL; a phone-shaped number in a snippet is kept
as labeled evidence (`snippet_phone`), never parsed into the business's phone;
the only paging truth is the parsed Next cursor (`#pnnext` → `start=`), and a page
that cannot be understood reports drift rather than a fake "no results". The
adapter (`collectSearch` in `background.js`) persists `next_start`/`search_pages`
before navigating so a crash between pages resumes honestly, finishes with
explicit reasons (`search_end_of_results`, `search_no_results`,
`search_target_reached`), and re-checks the kill switch live so switching the
source off mid-run parks the job at the next page boundary. Every staged row is
`needs_review` with snippet provenance (`field_sources.snippet`), and bulk
SYNC_ALL excludes them — search-staged rows reach the CRM only through a human's
explicit per-lead action. The whole source is opt-in (plan §14.4): the sidepanel
gains an "Optional sources" toggle, ADD_JOBS/START refuse search jobs while it is
off, the scheduler parks queued search jobs untouched with a recorded
`search_source_disabled` reason, and a search job's key (`search|keyword|city|cc`)
never collides with the same query's Maps job. A block on the search lane arms the
same guard ladder as Maps, so adapter switching can never evade a block, and
starting again cannot sneak a Maps job past a block the search lane earned.
`node --test`: **149 passed, 0 failed** (6 new tests in
`tests/plan-phase6.test.js`). The test DOM shim also gained correct CSS
existence semantics for bare `[attr]` selectors (previously it matched only
empty-valued attributes, which hid real `[href]` behavior from every fixture
test). The fixtures are hand-built, not captured pages: validating the selectors
against today's live Google markup in real Chrome — and re-validating
periodically — remains pending before any live run.



**16 December 2026 — extension-side Phase 7 (approved lists).** Added an empty,
fail-closed `config/sources.json` registry and `imports.html` review UI (linked from
the sidepanel). Imports are opt-in; only current, complete approvals with permitted
domains, fields, license, purpose, retention and approver can preview. CSV parsing
handles quoted commas/newlines and reports malformed files; approved-only column
mapping, phone normalization, invalid email/website and row errors remain visible.
Duplicates are shown and skipped, not merged into existing work. Confirmation
uses the durable preview in the engine's `execution` store, rechecks the approval
fingerprint/expiry and kill switch, and atomically commits rows with an idempotent
receipt. Offline file imports deliberately use a bounded transaction, not a Google
tab job or a standalone scraping loop. Staged rows retain scope, license conditions,
purpose, retention, row lineage and per-field evidence, remain unverified and
excluded from bulk sync; no consent or outreach permission is inferred.
`node --test`: **154 passed, 0 failed** (5 Phase 7 acceptance tests).
CRM referral relationships/history remain pending in mtkcodex (untouched).

**16 December 2026 — extension-side Phase 8 (dashboard/scale and final integration).**
DB v7 backfills compound sort/lead-key indexes without dropping old data.
`LIST_LEADS` now reads at most 100 matches from indexed cursors and joins only
their payload-free outbox badges; the 10k acceptance test forbids full lead/outbox
loads. Cursors bind filters/sort/DNC and a transactionally advanced dataset revision,
so data/query changes cannot silently repeat or skip pages. Combined/sparse filters
scan at most 1,000 candidates per request and expose partial scan segments honestly;
they are not misrepresented as selective indexes. Debounced filters, response
generation checks, and revision reconciliation replace the 30-second whole-store
refresh. Page-derived charts/tiles are labeled; global counts remain index counts.
Saved views are bounded local filter templates, covering source/offering/purpose/
campaign/location/age/contact/DNC/review/delivery. Campaign, enrichment, delivery and
health tabs show bounded summaries; queue editing remains in the sidepanel.

The drawer exposes evidence values/URLs/types/time/confidence/rationale, score
reasons, branch conflicts and CRM receipt/reference/revision, with keyboard opening,
Escape/focus return and an inert background. Safe CRM navigation uses only the
configured board origin. Original bundled SVG tokens, visible focus, textual
statuses, reduced motion and light/dark themes replace unnamed icon-only actions.
Export previews disclose all-stored versus explicit-selected scope and exclusion
reasons; select-all covers the page, hidden selections remain explicitly counted,
selected export reads selected keys, and multiline CSV cells no longer inflate
reported row counts.

Final source-integration regressions caught and corrected Search drift incorrectly
finishing as empty, title-only identity collisions and the checkpoint-before-
navigation recovery window. Search now records source page/query and requested
geography separately from unverified observed geography, rejects direct sponsored
blocks and unsafe/nonmonotonic Next cursors, and enforces a page budget. The manual
queue UI explicitly selects Maps versus opt-in Search. List imports gained rollback
coverage, bounded preview/receipt retention and stale-response protection. Frozen
sync snapshots carry bounded additive observation evidence/import attribution;
the existing CRM ignores these extra fields, so legacy receipts still do not prove
rich evidence persistence. No mtkcodex files were modified.

`node --test`: **166 passed, 0 failed** (7 Phase 8 acceptance tests, 4 additional
Search integration regressions and 1 import rollback regression). Optional
`scripts/browser-smoke.cjs` passed in headless Chrome **159.0.8154.59**, isolated
profile/localhost: native v6→v7 migration, 10,000 seeded leads with 100-row paging,
non-overlapping cursors, location filter, keyboard drawer/focus return, saved view,
themes/reduced motion, synthetic organic fixture in native DOM, and native import
receipt/replay. Latest recorded first-page-after-open p95 **59.9 ms**, max **62.7 ms**
over 20 samples (10,001 rows after import check). No Google/CRM was contacted and no
user browser profile was used. This is not MV3 worker-lifecycle or live parser
validation, a screen-reader/complete WCAG audit, or a representative field pilot.
Phase 9, live collection/release/deployment, real source approvals and CRM-side work
remain outside this run.

**16 December 2026 — 1.2.0 scoped geography/appearance update and audit handoff.**
User chose review-first, not automatic sales-lead creation. CRM code now preserves
Collector business geography/fractional coordinates and supports Pakistan /
International / Unknown-country Raw Leads filters with scoped review-state counts.
Explicit promotion preserves city/region/country for existing Leads views; raw
qualification does not invent sales interest or consent. New migration 0041 is
added, not applied. Family-aware token/version display keeps the separate admin
MTK Capture extension distinct. Canonical Collector gains shared appearance
preferences, compact checkbox sizing, clearer empty charts and an explicit 45-file
snapshot generator. Source/snapshot/handshake version is 1.2.0.
Node **168 passed, 0 failed**; CRM **1,115 passed**, TypeScript clean; native
Chrome localhost fixture smoke and runtime parity check pass. Live installed Chrome
logs were unavailable: the user's scrolling report is documented, not claimed fixed.
Full findings/phase status/rollout checklist are in the audit handoff and sibling
`mtkcodex/docs/2026-12-16-COLLECTOR-CRM-AUDIT.md`. No production migration,
deployment or live collection was performed.

## 16. References

### Local sources inspected for this plan

- `COLLECTOR/MTK_LEAD_ENGINE_BUILD_PLAN.md`
- `COLLECTOR/MTK_COLLECTOR_V2_PLAN.md`
- `COLLECTOR/docs/RELIABILITY.md`
- `COLLECTOR/background.js`, `content.js`, `offscreen.js`, `manifest.json`
- `COLLECTOR/lib/{store,dedupe,parse-card,parse-panel,score,sync,export,compliance}.js`
- `COLLECTOR/config/{industries,campaigns,scoring}.json`
- `COLLECTOR/tests/fixture-dom.js`, `tests/fixtures/maps-feed.html`, `tests/feed-loop.test.js`
- `ECLAIR/content_maps.js`, `content_web_search.js`, `background.js`, `dashboard.js`, `README.md`
- `CRM/AGENTS.md`
- `CRM/src/data/products.ts`, `services.ts`, `src/lib/product-offer.ts`
- `CRM/src/lib/{raw-leads,raw-leads-store,business-prospect,capture-runs,lead-types}.ts`
- `CRM/src/app/api/capture/route.ts`
- `CRM/src/components/admin/RawLeadsBoard.tsx`
- `CRM/supabase/migrations/0040_capture_maps.sql`

Additional implementation references: `CRM/docs/CLAIMS_REGISTER.md`, `docs/RAW_LEADS.md`, current installed Next.js guides, and whichever source-specific terms/licenses are proposed for approval.

### External reference checked during audit

Chrome offscreen API: https://developer.chrome.com/docs/extensions/reference/api/offscreen — offscreen documents support the runtime extension API, need explicit lifecycle handling, and have version-dependent capabilities. Recheck against the selected browser baseline during implementation.

---

**Prepared:** 16 December 2026. **Implementation status:** partial implementation with source regressions through Phase 8; scoped 1.2.0 CRM geography/appearance update added. **Next action:** follow the current audit handoff; resolve safety/contract findings, apply approved migrations, investigate live scrolling and complete real MV3/pilot acceptance. Do not treat implementation commits as release sign-off.
