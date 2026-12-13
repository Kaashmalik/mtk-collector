# Reliability notes

MTK Collector is a fresh browser-only implementation. It adopts only the generic
scheduler, lease/heartbeat, tab-pool, cooldown, Start/Stop, wait-for-condition,
place-identifier, pagination, and block-detection concepts from the inspected
Fudge reliability material. It does not collect user reviews or photos and does
not use Drive, OpenAI, QC, or legacy review-oriented Sheet behavior.

## Invariants

- Persist collection state; treat the service worker as disposable.
- Serialize work with expiring leases and monotonic page checkpoints.
- Record failures and parser drift; never mark a blocked or unparseable job done.
- A block stops work, applies a 15/30/60/120-minute cooldown, and requires a
  human to resolve the page. Two blocks in one day stop collection for that day.
- Keep defaults at two tabs, randomized 4–9-second action gaps, and 300 leads/day.
- Use a separate Chrome profile not signed in to Google. Never bypass blocks.

## Phase 1 implementation notes

The service worker owns the local IndexedDB queue and lead writes. Leads are saved
before page checkpoints advance; job leases expire after two minutes and receive
heartbeats while tabs are active. A single block pauses the queue, leaves that page
open for the human, and applies the escalating cooldown; explicit human confirmation
is required before resuming. A second block that day stops work for the day.

Parser unit tests use synthetic DOM objects because no real saved Google result pages
were available in this workspace. Phase 1 live acceptance (real-page accuracy, a
40-lead pilot, worker-kill recovery, and a real block-page fixture) remains pending
manual Chrome validation. No live result counts are inferred from tests.

Phase 2 panel reads are name-verified and capped at eight per page. Website
fetching is off until the user grants optional HTTPS host access and enables it in
the side panel. The offscreen parser refuses social, messaging, directory, login,
and DRAP hosts; it follows same-host HTTPS redirects only, checks robots rules,
uses a 15-second timeout, caps each response at 2 MiB, and fetches at most the
homepage plus two same-host contact pages with at least one second between requests.
429/403/challenge responses pause the job and require the same human cooldown flow.
