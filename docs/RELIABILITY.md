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
