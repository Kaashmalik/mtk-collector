# Reliability notes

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
worker survival. The scan lock is process-local and acquired before any await;
persisted `scanning` is diagnostic only. Stale flags are logged and recovered on
restart. Full run-generation fencing and bounded scheduling remain Phase 2 work.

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

### Storage and poll path (DB v4)

IndexedDB holds leads, jobs, checkpoints, events, a `seen` store, and a sync
`outbox` (v4). The side-panel poll path stays O(log n): counts come from
indexes (`count`/`count`-with-key on `phone_e164`, `website_domain`, `email`,
outbox `status`), and recent events come from a reverse-cursor `tail` — never
`getAll` over whole stores. The events store is trimmed at 5,000 rows on every
append cursor. The outbox attempts to trim total rows to 10,000 using only the
`sent` status index. Pending, failed, auth-blocked and unknown-status work is never
evicted and may exceed the cap. Non-unique identity indexes are traversed until a
compatible hit is found; conflicting place IDs/CIDs cannot merge sibling branches.

All store operations wait for transaction completion, not only request success.
Failure-injection tests cover a successful write followed by a transaction abort.
The fake IDB harness models completion/abort/rollback, not all real IDB scheduling.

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

This remains the legacy batch-success contract, not per-item server receipts:
partial rejection, revision-aware server updates and full CRM fidelity remain
Phase 5. Do not interpret local stale-snapshot protection as complete delivery proof.

### Validation status

Parser unit tests use saved-page fixtures plus synthetic DOM objects. Live
acceptance (real-page accuracy on today's Google markup, a 40-lead pilot,
worker-kill recovery, and a real block-page fixture) remains pending manual
Chrome validation. No live result counts are inferred from tests.
