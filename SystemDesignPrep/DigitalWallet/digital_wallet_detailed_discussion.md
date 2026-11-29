# Digital Wallet — Detailed Discussion (seed-into-context)

**Area 11 (Payments & Wallet) · Source: Hello Interview "Payment System (Stripe)" (text-extractable); Alex Xu V2 Ch11/Ch12 are image-only covers — core design is first-principles [general] + Stripe source for lifecycle/CDC [source]**

Purpose: a full narrative of the reasoning we walked, dense enough that re-pasting restores the whole mental model — every *why*, every wrong turn corrected, every distinction. Mode: COACHING (Socratic, concept-first). At the end: pressure-test queue (done + remaining).

---

## 0. The identity of the problem (say this first)

"A user account with a balance that supports debit, credit, and wallet-to-wallet transfer, where **the balance must never go negative** and **no money is ever lost or created**." It *looks* like a CRUD app over a `balance` field, but it is **not** — it's a **strong-consistency, exactly-once money-movement** problem. The whole design turns on one fact: **money is unrecoverable, so every pattern is chosen to make partial failure structurally impossible.**

The unifying thread: **separate the contended path (debits — need the balance check) from the uncontended path (credits — can't violate the invariant).** Once separated, the hot path (credits) scales freely and the rare path (debits) can afford heavy, obviously-correct locking.

Contrast with forgiving-SLA systems built earlier: leaderboard/Yelp/crawler all tolerate stale reads (eventual consistency). Wallet does **not** — a stale balance read creates a double-spend window. This is the Ticketmaster/Stripe end of the consistency spectrum.

---

## 1. Requirements

### Functional
1. Create wallet (balance starts $0).
2. View balance.
3. Debit (spend / withdraw / transfer-out).
4. Credit (receive / top-up / transfer-in / cashback).
5. Wallet-to-wallet transfer (debit sender + credit recipient).
6. Transaction history (ledger).

### Non-functional
1. **Strong consistency on balance** — never negative. Debit must check-then-write atomically.
2. **Scale** — 500M users, 100M DAU, ~500M tx/day → ~58K avg TPS, 100–500K peak.
3. **Latency** — debit/credit < 100ms.
4. **Durability** — committed debit survives any crash.
5. **Exactly-once money movement** — retries never double-charge; crashes never lose money.

### Out of scope
Multi-currency/FX (parked D4), interest, subscriptions, fraud detection.

---

## 2. Calculations (re-derive each)

```
DAU:                      100M
Avg tx/user/day:          5
Total tx/day:             500M
Avg TPS:                  500M / 86,400 ≈ 5,787 → call it ~58K at 10× peaking
Real peak (bursts):       100K–500K TPS (salary day, promo cashback)

Tx row size:              { id, account, counterparty, amount, type, ts, idem_key } ≈ 150 B
Daily storage:            500M × 150 B ≈ 75 GB/day
Yearly:                   ~27 TB/year  (→ archival, parked D2)

Single Postgres w/ ACID:  ~10K writes/sec/node
Shards needed:            100K TPS / 10K ≈ 10 shards minimum
```

---

## 3. The reasoning walk (naive → correct), with wrong turns

### 3.1 Naive design and the race (the starting point)
Single `wallets(user_id, balance)` table. Debit = read balance → check → subtract → write. **Race condition:** two concurrent $30 debits on a $50 balance both read $50, both pass the check, both subtract → balance $20 but $60 debited. INVARIANT VIOLATED.

**C-vs-A decision (resolved):** when a double-debit slips through, reverse one debit (choose **consistency** — the non-negative invariant is a hard requirement) rather than allow a temporary negative balance. CAP framing: the two racing threads are a mini-partition; we pick C over A. A financial system survives a few declined transactions (lower availability); it cannot survive balance corruption.

### 3.2 First fix — row-level lock
`SELECT balance FROM wallets WHERE user_id=alice FOR UPDATE;` inside a transaction. Second debit blocks until first commits, then sees true balance. Race gone.
- **Redis Lua considered and rejected as the store:** Lua gives atomic check-and-update, BUT only if balance lives in Redis. Redis is in-memory → a restart loses money. **Durability requirement → Postgres, not Redis, as the balance store.** (Contrast: leaderboard/politeness/Tinder-match legitimately use Lua because the data there is rebuildable; money is not.)
- **Downside of the lock:** hot accounts. A merchant (Starbucks) receiving thousands of payments/sec serializes on one row → throughput collapses. This is the thread that drives the rest of the design.

### 3.3 The ledger (event-sourcing core) — and what it does NOT solve
Store an **append-only `transactions` table**; balance = `SUM(credits) − SUM(debits)`.
- **Candidate correctly challenged this:** "we started at row-lock and ended at row-lock — what did the ledger buy?" **Answer: the ledger does NOT solve the race.** The lock does. The ledger solves *different* problems:
  1. **Auditability** (regulators want every dollar's provenance).
  2. **Recoverability** (replay the ledger to rebuild a corrupted balance).
  3. **Reconciliation** (periodically `SUM(ledger)` vs `wallets.balance`; mismatch = bug alarm).
  4. **Dispute resolution** (trace a specific charge back to its API call via idem key).
  5. **Immutability** (a refund is a *new credit row*, never a DELETE/UPDATE).
- **Double-entry bookkeeping:** every transfer = 1 debit row + 1 credit row sharing a `reference_tx`. System-wide invariant in a closed system: `SUM(all credits) = SUM(all debits)`. Self-checking.

### 3.4 Ledger alone is O(n) to read → materialized balance
Computing balance by scanning all of Alice's rows is O(n), grows forever, blows the 100ms SLA.
- **Candidate reached for CDC → Elasticsearch (derived view), like Tinder/leaderboard.** Correct *pattern family* (source-of-truth + derived view / CQRS) but **wrong consistency posture here**: CDC lag reopens the exact race window (read stale balance → double-spend). Eventual consistency is **fatal** for the balance read.
- **Resolution:** keep a **materialized `wallets.balance`** updated **in the SAME transaction** as the ledger INSERT. Zero lag, zero drift. This is the tightest possible CQRS — write model (ledger) and read model (cached balance) updated atomically together, not via an async pipeline.

### 3.5 Idempotency keys
Network drop → client retries → double-charge. Fix: client generates a UUID `idempotency_key` per request; server enforces `UNIQUE` on it; before processing, check "seen this key?" → if yes, return the *original* result without re-executing. Exactly-once from the client's view.
- Store enough to **replay the response**, not just the key (so a retry returns the same answer).
- Same concept as Tinder's deterministic `match_id`, LeetCode `userId`-from-JWT [Area 18, Area 7].

### 3.6 Hot-account scaling — sub-wallet sharding + the asymmetry insight
Split a hot account into N **sub-wallets** `(account_id, shard_id, balance)`.
- **The unlock (candidate derived it):** **credits don't need the balance check → credits don't need the lock.** Only debits can violate non-negative. For a merchant, credits dominate (10K/hr) and debits are rare (5/hr). So:
  - **Credit path (hot):** INSERT ledger + `UPDATE sub_wallets SET balance=balance+amt WHERE shard_id=random(0,N)`. No `FOR UPDATE`. N shards → N× concurrency, zero contention.
  - **Debit path (rare):** scatter-gather `SUM` across shards → check → debit across shards. Needs locking, but ~5/hr → negligible.
- **Principle (burn in):** *splitting into hot/cold paths buys the freedom to use a heavy, simple, obviously-correct solution on the rare cold path.* (Same shape: Yelp read-replica vs primary; leaderboard ZINCRBY vs rebuild-from-MySQL.)

### 3.7 Cross-shard transfer — the dual-write problem → transactional outbox
Transfer = debit Alice (shard 1) + credit Bob (shard 7). Two separate DBs, no shared transaction.
- **Candidate's first instinct:** write to Kafka after the debit, replay on recovery. **Gap:** the debit COMMIT and the Kafka write are two separate systems — crash *after* commit, *before* Kafka write = Alice debited, no record Bob is owed → **money vanishes.** This is the **dual-write problem**.
- **Fix — Transactional Outbox:** write the "credit Bob" instruction into an **`outbox` table in Alice's own DB, inside the same transaction** as the debit. One atomic commit → either nothing happened, or (debit + durable intent) both exist. No vanishing state.
- **Relay:** a poller reads `outbox WHERE status=PENDING` → publishes to Kafka → marks `SENT`. A consumer on Bob's side credits him, keyed by idem → exactly-once.
- **Every failure mode covered:** crash pre-commit → rollback, no row. Crash post-commit pre-relay → relay picks up PENDING on restart. Relay double-publishes → idem catches it. Consumer crash post-credit pre-offset-commit → Kafka redelivers → idem skips.

### 3.8 Why NOT CDC directly on the `transactions` table (instead of a separate outbox)
Three reasons, in priority order:
1. **Semantic mismatch (the big one):** a ledger row says "Alice was debited $30" — it carries **history**, not **downstream intent**. It has no `recipient`. The outbox row says "credit Bob $30" — a **command**. CDC on the ledger would force transfer logic into the CDC consumer to reconstruct intent. Ledger = what happened; outbox = what must happen next.
2. **Signal vs noise:** not every tx needs a downstream action (top-ups, cashback don't). The ledger captures *everything*; the outbox captures *only cross-service commands* (~10–20%). The outbox is a curated command stream, not a firehose.
3. **Throughput:** outbox volume ≪ ledger volume → cheaper to poll/CDC.

---

## 4. The distributed-transaction spectrum (the senior-level framing)

| Pattern | Guarantee | Latency | Failure behavior | Use when |
|---|---|---|---|---|
| **2PC** | True atomic (all-or-nothing) | High (2 round-trips + blocking) | Coordinator dies between phases → participants **block in-doubt**, holding locks | Almost never self-orchestrated; internal DB only |
| **Transactional Outbox** | Atomic local + eventual remote | Low write, async delivery | Forward-only; no step needs undoing | **Most cases — our wallet transfer** |
| **Saga** | No atomicity; compensate on failure | Variable | Compensation can itself fail (see C1) | 3+ steps across 3+ services, each possibly failing |

### 2PC — why we avoid it
Strongest guarantee, but the coordinator is a blocking SPOF: if it dies between PREPARE and COMMIT, every participant that voted YES is stuck holding locks, "in-doubt," until it recovers. At 100K TPS that's a cascading stall. (Same reasoning we used to reject 2PC for the leaderboard — pay for it only when a partial write is unrecoverable AND you can't restructure to a forward-only outbox.)

### Saga — the two flavors
- **Choreography:** each service emits an event, next service reacts. No central coordinator; loosely coupled; hard to see "who owns compensation."
- **Orchestration:** a central orchestrator sequences steps and triggers compensations. Easier to reason about; orchestrator is stateful (needs a durable saga log).
- Each step has a **compensating action** (undo). Failure → run compensations in reverse order.

### Why outbox over saga for OUR transfer
The transfer is **two steps** and **forward-only**: debit commits with the intent, credit is *guaranteed to eventually land*. There is **no compensation to fail** because we never do a step that needs undoing. The saga's weakness (compensation can itself fail) is sidestepped entirely. Sagas earn their complexity at **3+ steps** (order → payment → shipping → inventory), where any step can fail and prior ones must be rolled back.

---

## 5. CQRS & Event Sourcing (named patterns the candidate had been building implicitly)

### CQRS = separate write model from read model
Commands and queries have different consistency/scale/shape needs → serve from different models. **The candidate has built CQRS in every design:**

| Design | Write model (command) | Read model (query) | Sync |
|---|---|---|---|
| Yelp | Primary (INSERT business) | Read replicas | WAL streaming |
| Tinder | Profile DB (Postgres) | Elasticsearch feed | CDC (Debezium) |
| Leaderboard | MySQL (truth) | Redis ZSET | dual-write + reconcile |
| YouTube Top-K | Kafka→Flink (raw) | Precomputed cache | cron precompute |
| **Wallet** | ledger + outbox (Postgres, FOR UPDATE) | cached `balance` (O(1)) | **same transaction (zero lag)** |

Wallet is the **tightest** CQRS — read and write models in one DB, updated in one transaction, because staleness here = real money lost. Full CQRS (separate read store via CDC) only if balance-reads vastly outscale writes and must not compete for the write path's connections.

### Event Sourcing = state is `replay(events)`
Our ledger is the **core** of event sourcing (append-only, immutable, state derivable). We built a **pragmatic hybrid**: ledger (events) + materialized balance (snapshot-ish), because replaying 10K events per debit at 100K TPS is impossible. Full event sourcing adds **snapshots** (checkpoint state, replay only events after it), enabling arbitrary historical queries ("balance at 3pm Tuesday") and retroactive projections. Cost: snapshot mgmt, event versioning, projection eventual-consistency. For a wallet, the hybrid is the right interview answer.

---

## 6. Pressure tests completed

### B1 — scatter-gather debit race (DONE)
Two concurrent multi-shard debits ($7K + $6K on $12K total) both read `SUM=$12K`, both pass → overdraft. Same read-modify-write race, now spread across rows (harder to lock).
- **Fix:** `SELECT ... WHERE account_id=X ORDER BY shard_id FOR UPDATE` → locks ALL shards; second debit blocks, then sees true remaining ($5K), correctly fails. Affordable because **debits are rare** — the whole point of the hot/cold split.
- **Deadlock prevention (candidate got it cold):** acquire locks in a **consistent global order** (ascending `shard_id`) → no circular wait (breaks Coffman's 4th condition). `ORDER BY shard_id` makes Postgres lock ascending automatically. Same discipline: Ticketmaster multi-seat, bank transfer lock-lower-account-first [Area 13, 23].

### C1 — saga compensation failure (DONE)
Debit Alice ✅ → credit Bob ❌ → compensate (credit Alice back) ❌ (Alice's shard now down too). $30 in limbo.
- **Robust saga needs 4 properties:** (1) **durable saga log** (recover + resume after orchestrator crash — candidate got this); (2) **retriable compensations w/ backoff** — never give up (candidate got this); (3) **idempotent steps AND compensations** (the missing piece — retries cause double-credits otherwise; compensation carries its own idem key); (4) **compensations must eventually be possible** → never do an irreversible step before all reversible ones (→ C2).
- **Honest tradeoff:** during the outage Alice's $30 is genuinely gone until the compensation lands. Saga = **eventual** consistency with guaranteed compensation, not immediate.
- **Why outbox beat saga here:** outbox is forward-only, no compensation to fail.

### C1-followup — "why outbox, not distributed locks + OCC?" (DONE — key conceptual separation)
**Two orthogonal problems:**
- **Problem 1 — concurrency control** (two writers on Alice's row). Locks and OCC solve this.
- **Problem 2 — cross-shard atomicity under crash** (debit Alice ∧ credit Bob all-or-nothing across two DBs). **Locks and OCC do NOT solve this.**
- **OCC** (version check: `UPDATE ... WHERE version=7`) guarantees *this one row* wasn't clobbered. Says nothing about shard-1-write coordinating with shard-7-write. Crash between → money gone.
- **Distributed lock** (Redlock across Alice+Bob) prevents *others* interfering, but if the process crashes mid-transfer the lock just expires — inconsistency is permanent. **Locks/OCC are concurrency tools, not atomicity tools. They stop others interfering; they don't stop your own op half-completing across two systems.**
- **Outbox** exploits that a **single-shard transaction is already atomic**: debit + intent commit together → no "debited but no record Bob is owed" state is possible → relay guarantees the credit eventually lands → idem makes it exactly-once.
- **They compose:** use OCC/locks for Problem 1 *and* the outbox for Problem 2. Not alternatives — orthogonal.
- **One-liner:** "Locks and OCC stop concurrent writers clobbering a row; they don't give cross-shard atomicity. Crash after debiting Alice, before crediting Bob, and no version number brings the money back. The outbox commits the debit and the intent-to-credit in one atomic local transaction, so the credit can't be lost and a relay guarantees it completes. You use both."

---

## 7. Pressure-test queue — REMAINING

**Group A — Consistency & correctness under failure**
- A1: relay publishes but DB crashes before marking SENT; relay double-publish — where exactly is the duplicate absorbed?
- A2: idem key lifecycle — retention, retry after expiry, store key vs full response.
- A3: read-your-own-writes — Alice transfers then reads a lagging replica. Fix (route reads to primary / version token / sticky).
- A4: reconciliation at 500M accounts without full scans; what to do on drift.

**Group B — Contention & hot partitions**
- B2: the "drain problem" — lopsided sub-wallets, a debit needs multiple shards atomically.
- B3: dynamic shard count; a normal account suddenly goes viral (promote to sharded live).

**Group C — Distributed-txn edge cases**
- C2: **NEXT** — non-reversible saga steps (SMS sent, external merchant paid) → semantic lock / reservation / pivot-transaction ordering.
- C3: outbox-vs-saga decision line, drawn precisely.

**Group D — Scale & infra**
- D1: full cross-shard transfer path + latency + what breaks at 10× transfer volume.
- D2: ledger grows forever (27 TB/yr) — archival, hot/cold, interaction w/ reconciliation + audit.
- D3: at-least-once + idem vs chasing true exactly-once — real cost.
- D4: multi-currency / FX — where conversion happens, new consistency problem.

**Group E — Real-world curveballs**
- E1: double-spend across two simultaneous transfers (Alice $50, two $40 transfers at once) — trace under outbox.
- E2: external payment network (Visa call) pending/timeout — extend outbox/saga with a pending state.
- E3: regulatory freeze mid-transfer vs in-flight sagas/outbox.
- E4: webhooks / real-time recipient notification riding on the architecture.

---

## 8. Cross-area links (tag provenance)

- **Source-of-truth + derived view / CQRS** — Yelp (replicas), Tinder (ES+CDC), leaderboard (Redis+MySQL), YouTube (precompute). Wallet = tightest (same-txn). [Areas 18, 7]
- **Lock vs Lua** — "does the critical section leave the store?" Money leaves one shard for another → can't be pure Lua; need lock + outbox. Contrast crawler politeness / Tinder match (pure Lua). [Area 2, 18]
- **Separate contended vs uncontended path** — credits (lock-free) vs debits (locked). Same shape as read-replica vs primary, real-time vs durability layer (WhatsApp). [Areas 18, 5]
- **Consistency = cost of a stale read** — stale balance = double-spend (strong). Contrast crawler stale = redundant fetch (eventual). [Area 2 rule]
- **Deadlock lock-ordering** — ascending shard_id; same as Ticketmaster seats, two-account transfer. [Areas 13, 23]
- **2PC avoidance** — same reasoning as leaderboard (pay only when partial write unrecoverable AND can't restructure forward-only). [Area 7]
- **Idempotency** — Tinder match_id, LeetCode JWT userId. [Areas 18, 7]
- **Kafka as replayable durable log** — relay→Kafka→consumer; durability floor = replication + retention. [Area 14, YouTube]
- **CDC after-DB vs stream-before-DB** — outbox relay can be implemented via CDC on the outbox table (Debezium on WAL). CDC captures *after* a DB write; here it watches the committed outbox row. [Area 26]

---

## 9. Things that went well / to reinforce

**Went well:**
- Nailed the race trace immediately and chose consistency over availability with the right justification.
- Correctly challenged "what did the ledger buy if we're back to row-locks?" — forced the auditability/recoverability distinction (genuinely sharp, staff-level skepticism).
- Independently reached for the source-of-truth + derived-view family for the balance read (right pattern), and accepted the correction that CDC lag reopens the race (consistency posture).
- Derived the **credits-don't-need-the-lock** asymmetry mostly independently — the central unlock of the whole design.
- Spotted the dual-write gap in his own Kafka-after-debit proposal when traced.
- Deadlock lock-ordering: cold, no hint.
- Asked "why outbox not locks+OCC?" — exactly the interviewer's probe; led to the orthogonality framing.

**To reinforce (recurring weak-area watch):**
- *Reaching for a tool before naming the bottleneck* — the CDC→Elasticsearch jump for the balance read was pattern-matching to Tinder before checking the consistency posture. **Counter-discipline held once prompted:** name the cost of a stale read *first*, then pick the sync mechanism.
- Needed intuition built for B1 (couldn't start) — the "why did we shard?" reframe unlocked it. Reinforce: *when stuck, return to what the earlier decision was optimizing for.*
- Distributed-transaction vocabulary (2PC/saga/outbox/OCC) was absent at the start — now built. Drill the decision table until the outbox-vs-saga line is reflexive.
