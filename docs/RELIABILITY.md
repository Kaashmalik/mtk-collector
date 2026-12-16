# Reliability notes

**Current audit / open issues:** [16 December handoff](2026-12-16-AUDIT-HANDOFF.md).
Earlier implementation logs are not full acceptance: the live scrolling/cleanup
investigation and the listed CRM/security gates remain open.

MTK Collector is a fresh browser-only implementation. It adopts only the generic
scheduler, lease/heartbeat, tab-pool, cooldown, Start/Stop, wait-for-condition,
place-identifier, pagination, and block-detection concepts from the inspected
Fudge reliability material, plus the Eclair-grade pacing and challenge UX
audited in the v2 plan. It does not collect user reviews or photos and does
not use Drive, OpenAI, QC, or legacy review-oriented Sheet behavior.

## Invariants

- Persist collection state; treat the service worker as disposable.
- Serialize work with expiring leases and monotonic page checkpoints.
- Record failures and parser drift; never mark a blocked or unparseable job done.
- A block stops work, applies a 15/30/60/120-minute cooldown, and requires a
  human to resolve the page. Two blocks in one day stop collection for that day.
- Keep defaults at two tabs, humanized scrolling, 4–9-second feed-step and panel gaps,
  a 60–120-second breather every 25–40 opened panels, and 300 leads/day.
- Use a separate Chrome profile not signed in to Google. Never bypass blocks;
  never rotate proxies or sessions to dodge detection.

## Implementation notes

### Approved list files (lead-engine Phase 7)

The bundled source registry ships empty. `imports.html` is an opt-in file-only
preview/mapping/review flow, never a directory-fetch adapter. Approval is rechecked
at preview and confirmation; incomplete, expired, suspended or prohibited approvals
fail closed. Only approved organisational fields map. Row errors remain visible,
duplicates skip rather than overwrite, and confirmation refers to a durable
30-minute preview rather than trusting submitted rows. One IndexedDB transaction
commits staged leads and the replay-safe receipt together. Source/license/purpose,
conditions, retention and row attribution remain on staged leads; they are
unverified, need review and cannot bulk sync. Importing does not imply consent.
CRM referrals and real-browser import verification remain pending.

Final Phase 8 integration additionally verifies the import receipt/replay against
native Chrome IndexedDB and tests transaction-abort rollback in Node. Pending
previews are bounded to five; creating a new preview purges expired/older pending
files and retains at most 100 receipt summaries for seven days. Receipts contain
counts/reasons, not the original file rows. The complete file-upload UI and real
owner-approved sources still need the manual drill.

### Dashboard paging and reconciliation (lead-engine Phase 8)

DB v7 adds compound sort-key/lead-key indexes and backfills old rows in the upgrade
transaction. Every lead/outbox write transaction increments a durable dataset
revision. `LIST_LEADS` reads indexed, stable-key pages of at most 100 matches, joining
only their payload-free outbox badges. It never full-loads leads/outbox. Queries bind
the cursor to filters, sort, DNC and revision: changed queries or data reject old
cursors rather than repeating/skipping rows silently. Sparse filters scan at most
1,000 candidates per request and report partial segments honestly. Counts refer to
all stored leads; filtered charts/lead-derived tiles refer explicitly to the current
page. Arbitrary substring/combined filters are bounded scans in index order, not
claimed to be fully selective database indexes.

Five-second health reconciliation reads the revision and reloads only the visible
page when needed; the old whole-database 30-second refresh is removed. UI request
generations discard stale responses, search is debounced, and page controls disable
while a request is in flight. Source/purpose/campaign/contact/review/delivery/age
filters can be saved locally as templates. Native Chrome fixture smoke checks
migration, paging, filtering, keyboard evidence access/Escape/focus return, theme
switching and a 10k dataset. Screen-reader checks and representative pilot
measurements remain pending.

The evidence drawer shows values, source URLs/types, time, confidence/rationale,
conflicts/related branches, score reasons and CRM receipt/reference/revision.
Only the configured HTTPS (or localhost development) CRM board is linkable; a server
receipt cannot inject an arbitrary destination. UI icons are original local SVG
tokens. Focus rings, textual states, reduced motion and both themes are supported.
Selections are explicitly cross-page; select-all covers only the current page.
Export previews distinguish all stored rows from selected keys and explain gates.
Bulk export/its explicit preview still materialise their requested export scope;
they are user actions, never part of dashboard refresh. Selected export fetches
only selected keys; row counts no longer count newlines inside CSV cells as rows.

Final integration also tightens Search: unknown markup pauses, direct sponsored
blocks are filtered, Next must be same-origin/same-query and monotonic, page budgets
are bounded, and checkpoint-before-navigation interruptions reconcile the open tab
before parsing. URL-based Search identities cannot collide merely because titles
match; requested geography stays separate from unknown observed geography. Frozen
sync items now include bounded additive observation evidence and list lineage.
Legacy CRM ignores this extra object: a legacy delivery acknowledgement does not
prove rich evidence persisted; CRM-side fidelity remains pending.

### Scheduling and liveness (v2, Phases A–F)

The service worker owns the local IndexedDB queue and lead writes, and now owns the
**entire feed loop**: the Maps search surface (`google.com/maps/search/…`) renders
results inside a scrollable `div[role="feed"]`, so each iteration is two messages —
FEED_STEP extracts the currently rendered cards (Maps virtualises off-screen cards
away, so extraction must precede scrolling), then FEED_SCROLL nudges the feed
container one screenful (window scrolling is a no-op on the Maps SPA). All timing
lives in the worker because Chrome throttles in-page timers in background tabs —
the tab only ever acts when told, which is what keeps a background-tab run
streaming (Eclair's MAPS_STEP discipline). Leases expire after two minutes and are
renewed every loop iteration, with heartbeats while tabs are active.

Termination is bounded on every side: the job target, Google's explicit
"end of the list" marker, three consecutive settled steps (no new cards and no
height change), a 300-step hard cap, and a ~20-second bounded wait for a feed that
never renders (`feed_not_ready` pause, never a spin). A single block pauses the
queue, leaves that page open for the human, and applies the escalating cooldown;
explicit human confirmation is required before resuming. A second block that
day stops work for the day.

The watcher polls a classified challenge page every 3 seconds and only clears
it after **two consecutive clean polls**, so a half-solved page never counts as
solved. Resuming never reloads a page the human already solved. Hidden captcha
widgets (display:none reCAPTCHA frames) do not count as blocks. Content-script
keep-alive pings (`PING_CONTENT`) help with idle shutdown but cannot guarantee
worker survival.

The scan lock is process-local and acquired before any await;
persisted `scanning` is diagnostic only. Stale flags are logged and recovered on
restart.

### Organic search lane (lead-engine Phase 6)

A second source rides the same engine: one scheduler, one lease/fence discipline,
one shared Google guard. `lib/parse-search.js` reads only the normal public
web-results page and classifies every result before recording it — ads,
never-visit hosts, login-only and unsafe destinations and Google's internal
links are dropped with per-reason counts, never silently. Google `/url?q=`
wrappers are unwrapped, tracking parameters stripped. Paging truth is the parsed
Next cursor (`#pnnext` → `start=`), persisted on the job before navigating so a
crash between pages resumes at the saved cursor, never by guessing a page number.
A page that cannot be understood reports drift; it is never misreported as
"no results". Search rows stage **review-first**: `needs_review`, snippet
evidence only — a phone-shaped snippet number is kept as labeled evidence and is
never parsed into the business's phone — and bulk hand-offs (SYNC_ALL) exclude
them, so a search-staged row reaches the CRM only through a human's explicit
per-lead action. The whole source is opt-in (sidepanel toggle, off by default):
while off, queue-time adds are refused and already-queued search jobs are parked
untouched with a recorded `search_source_disabled` reason; switching it off
mid-run parks the job at the next page boundary. A block on the search lane arms
the same ladder as Maps — adapter switching can never evade a block, and a
restarted run cannot sneak a Maps job past a block the search lane earned. The
test fixtures are hand-built: validate the selectors against live Google markup
in real Chrome before trusting live collection, and re-validate periodically.

### Run fencing and durable counters (lead-engine Phase 2)

Every Start creates a run generation (`run.id`); every lease carries a
`{runId, owner, jobKey, tabId}` fence that is re-checked before each feed step,
panel read, lead save, checkpoint, finish and requeue, all through
owner-and-run compare-and-update store methods. A scan whose lease moved to
another owner, a step that outlives a Stop/Start, and a cancelled job's late
facts are all rejected instead of committed. Control-plane operations (Start,
Stop, block handling, resume, run creation) are serialized through one promise
queue; worker-list mutations go through serialized state writes, so a Stop
during tab creation cannot publish a stale worker into the next run. The
scheduler is single-flight: concurrent alarm/drive triggers coalesce into one
pass with a bounded follow-up, and `isRunning()` fails closed on storage
errors.

Counters (total leads, daily-cap usage, finished jobs) live in the IndexedDB
`execution` store and are mirrored to `chrome.storage` for the UI; the storage
mirror is never the source of truth (`GET_STATE` re-reads the durable counters).
The 300/day cap and the job target are enforced **per committed lead inside the
save transaction** — a failed lead write rolls back its budget, seen marker and
job progress together, so a crash or block cannot burn cap budget or overshoot
the target by a whole page. Quiet hours arriving mid-run park the job
(`last_error: 'quiet_hours'`, no attempt burned) and release its tab. Closing or
replacing a tab requeues only the job that tab still owns.

On restart the worker reconciles before scheduling: leases whose tab died or
whose job is no longer owned requeue as `reconciled_after_restart` without
burning attempts, cancelled jobs stay cancelled, live workers keep their owner
and persisted breather (`next_action_at`), and orphaned tabs are reaped after
boot. Readiness gating (page-ready and tab listeners) waits for this
reconciliation, so no scan can start against pre-boot state.

### Parsing and enrichment

Parser tests run against saved-page fixtures (`tests/fixtures/`) with a
selector-engine v2 that records fallback usage as parser-drift telemetry.
The lightweight fixture DOM now exposes uppercase HTML `tagName` and lowercase
`localName`, matching Chrome; synthetic fixtures are not live browser validation.
Maps feed cards additionally parse through Eclair's verified heuristics
(`.W4Efsd` category+address blocks with a phone-shaped-text guard, `.UsdlK`
phones, `.MW4etd`/`.UY7F9` rating and review text, google `/aclk` ad links
dropped) layered under the generic selectors so both surfaces keep working.
Panel reads are name-verified and capped, and happen between extraction and
the next scroll — the only window in which the extracted card indexes exist. Website enrichment is off until the
user grants optional HTTPS host access and enables it in the side panel. The
offscreen parser loads the shared never-visit blocklist
(`lib/compliance.js`, unified with mtk-capture's `businessUrl()` guard) and
**refuses every visit if that guard is missing** — fail-safe, not
fail-open. It follows same-host HTTPS redirects only, checks robots rules,
uses a 15-second timeout, caps each response at 2 MiB, and fetches at most the
homepage plus two same-host contact pages with at least one second between
requests. Website 429/403/challenge responses have isolated soft counters; three
disable website enrichment for the day without firing Google's cooldown ladder.

### Storage and poll path (DB v5)

IndexedDB holds leads, jobs, checkpoints, events, a `seen` store, a sync
`outbox`, and an `execution` store (run id plus the durable lead/job/daily
counters, v5). The side-panel poll path stays O(log n): counts come from
indexes (`count`/`count`-with-key on `phone_e164`, `website_domain`, `email`,
outbox `status`), and recent events come from a reverse-cursor `tail` — never
`getAll` over whole stores. The events store is trimmed at 5,000 rows on every
append cursor. The outbox attempts to trim total rows to 10,000 using only the
`sent` status index. Pending, failed, auth-blocked and unknown-status work is never
evicted and may exceed the cap. Non-unique identity indexes are traversed until a
compatible hit is found; conflicting place IDs/CIDs cannot merge sibling branches.

All store operations wait for transaction completion, not only request success.
Failure-injection tests cover a successful write followed by a transaction abort.
The fake IDB harness models completion/abort/rollback and serializes transactions
against the same scope the way real IDB does, but it is still not a full browser
implementation.

### Backup, restore and download safety (lead-engine Phase 1)

Portable settings are allowlisted; CRM tokens and known token strings echoed into
backup events are removed on export and legacy import. The live connection stays
local. Older files may still contain credentials: rotate/revoke exposed tokens.

Restore requires stopped collection and no active scan/coordinator/mutation or
delivery. It validates primary keys/duplicates before mutation, starts a secret-free
pre-restore backup download, then replaces the data stores and removes only sent
outbox history in a single transaction. Unresolved outbox entries remain in place,
including their frozen payload/backoff; backup files do not transfer those entries
to another browser. Restored jobs lose old tab IDs/leases and running jobs requeue.
Settings in `chrome.storage` cannot participate in the IDB transaction; if that
later write fails, the safety backup is the recovery path. Verify the downloaded
file before discarding any existing backups.

Offscreen documents only create/release Blob URLs. The worker calls downloads,
tracks completion/interruption, and releases Blobs; unattached URLs expire after
one minute, while attached downloads are not revoked on a fixed timer. At most 32
URLs are retained by the offscreen document. Offscreen creation is serialized and
declares DOM_PARSER/BLOBS reasons. Detection uses hasDocument, getContexts, or the
worker clients fallback for Chrome 114; missing capabilities return explicit errors.
Real Chrome download/context validation is still required.

### CRM sync outbox (Phase D)

Every queued lead carries a **frozen payload snapshot**, so a lead edited
after queuing never sends different data on retry. `client_ref` (the
collector's `lead_key`) makes resends no-op upserts on the CRM. Batches are
≤10 items per request, respecting the CRM's 20/min and 300/day token limits.
Failures back off exponentially — 5 min doubling to a 12-hour cap, doubled
again by a 429 — for at most 8 attempts; a 401/403 parks the entry as
`auth_error` until the human fixes the token, and re-queueing refreshes the
payload without resetting the attempt ladder. Queueing preserves retry state in
one transaction. Drains share one in-flight promise; acknowledgement/failure updates
compare snapshot ID, queue time, status, attempts and payload inside a transaction,
so old responses cannot overwrite requeued snapshots, even within one millisecond.
The alarm tick drains due
entries; "Sync now" forces a drain. Nothing is ever sent anywhere except the
CRM address the human configured, and only with their personal capture token.

This was the legacy batch-success contract for a long time; the outbox now speaks the
additive versioned envelope (lead-engine Phase 5, plan §9). New servers may answer
with **per-item receipts**: only a receipt marks a row sent — HTTP 200 alone is not
an acknowledgement, and an item without a receipt stays pending. `created`/`updated`/
`already_current` mark the row sent with the CRM's row reference and revision;
`rejected` is terminal — the reason is kept on the entry with a `needs_review` flag,
never retried and excluded from bulk hand-offs (re-syncing one lead explicitly stays
a human decision); `retryable_failure` rides the normal backoff ladder. Old servers
keep the batch path with an explicit `legacy` compatibility mode recorded per entry:
skipped rows they identify by URL keep their real CRM reason (`crm_skipped: …`)
while the rest is acknowledged, and rows that cannot be identified fail the whole
batch — skipped rows are never claimed as saved. A server-directed `Retry-After`
cooldown is recorded per entry and **cannot be bypassed by forced manual drains**,
only the routine backoff can be jumped. Every lead write stamps a new immutable
data `revision`, which travels in each item's `maps` block. Do not interpret local
stale-snapshot protection as complete delivery proof: CRM-side per-item receipt
storage, promotion and board display remain pending work in mtkcodex.

### Validation status

Parser unit tests use saved-page fixtures plus synthetic DOM objects. Live
acceptance (real-page accuracy on today's Google markup, a 40-lead pilot,
worker-kill recovery, and a real block-page fixture) remains pending manual
Chrome validation. No live result counts are inferred from tests.
