# Digital Wallet — Revision Notes (pre-interview review)

**Area 11 · Strong-consistency, exactly-once money movement**

---

## Say this first (problem identity)
Balance that supports debit/credit/transfer, **never negative**, **no money lost or created**. Not a CRUD-over-balance problem — a **strong-consistency, exactly-once money-movement** problem. Money is unrecoverable → every pattern makes partial failure structurally impossible. Core move: **separate the contended path (debits) from the uncontended path (credits).**

---

## Numbers
500M users · 100M DAU · ~500M tx/day · ~58K avg TPS · 100–500K peak · 150 B/tx · 75 GB/day · 27 TB/yr · Postgres ≈ 10K w/s → **~10 shards min**.

---

## The 5 core patterns (in build order)

1. **Row-level lock** (`SELECT … FOR UPDATE`) → solves the **race** (check-then-write atomic). The lock solves consistency — *not* the ledger.
2. **Append-only ledger** → solves **audit / recovery / reconciliation / disputes / immutability** (NOT the race). Balance = `SUM(credits)−SUM(debits)`. Double-entry: transfer = 1 debit + 1 credit sharing `reference_tx`; closed-system `ΣCr = ΣDr`.
3. **Materialized balance** (same-transaction as ledger INSERT) → O(1) reads, **zero lag**. (CDC/async derived view is **fatal** — lag reopens the double-spend window.)
4. **Idempotency key** (client UUID, `UNIQUE`) → exactly-once under retries; store enough to replay the response.
5. **Sub-wallet sharding** for hot accounts → the unlock: **credits don't need the balance check → no lock → shard freely (N× concurrency)**; debits are rare → can afford locking all shards.

---

## The asymmetry (the whole design hinges on this)
**Only debits can violate non-negative → only debits need the lock.** Credits dominate hot-account traffic (merchant: 10K credits/hr vs 5 debits/hr). So the hot path is lock-free and the rare path can be heavy & obviously-correct. *Splitting hot/cold buys the freedom to be heavy on the cold path.*

---

## Cross-shard transfer → Transactional Outbox
Transfer = debit Alice (shard 1) + credit Bob (shard 7), two DBs, no shared txn.
- **Dual-write problem:** debit COMMIT then Kafka-write = two systems; crash between → money vanishes.
- **Outbox:** write "credit Bob" into an **`outbox` table in Alice's DB, same transaction** as the debit → atomic (nothing, or debit+intent). Relay polls PENDING → Kafka → marks SENT. Consumer credits Bob, idem-keyed → exactly-once. **Forward-only, no compensation.**
- **Not CDC-on-ledger:** ledger = *history* ("Alice debited $30", no recipient); outbox = *command* ("credit Bob"). Also: outbox filters signal from noise (~10–20% of tx) + lower volume.

---

## Distributed-transaction decision table
| | Guarantee | On failure | Use when |
|---|---|---|---|
| **2PC** | True atomic | Coordinator dies → participants **block in-doubt** holding locks | Almost never self-run; internal DB only |
| **Outbox** | Atomic local + eventual remote | Forward-only, nothing to undo | **Most cases / our transfer** |
| **Saga** | Compensate on failure | Compensation can itself fail | 3+ steps, 3+ services |

**Outbox vs Saga line:** 2 steps + forward-only → outbox (no compensation to fail). 3+ steps with possible rollback → saga.

**Saga needs 4 properties:** durable saga log · retriable compensations w/ backoff · **idempotent steps AND compensations** · never do an irreversible step before all reversible ones. Saga = *eventual* consistency w/ guaranteed compensation (money temporarily gone during outage).

---

## Locks/OCC vs Outbox — DON'T confuse (classic probe)
**Two orthogonal problems:**
- **Concurrency control** (two writers, one row) → locks / OCC.
- **Cross-shard atomicity under crash** (debit∧credit all-or-nothing, two DBs) → **outbox**.

Locks/OCC stop *others* interfering; they do **nothing** about *your own op* half-completing across two systems. Crash after debit, before credit → no version number brings money back. **Use both:** OCC/lock for the race, outbox for the cross-shard guarantee.

One-liner: *"Locks and OCC are concurrency tools, not atomicity tools. The outbox commits the debit and the intent-to-credit in one atomic local transaction so the credit can't be lost; a relay guarantees it completes."*

---

## CQRS / Event Sourcing (name them)
- **CQRS** = separate write model from read model. Wallet = **tightest** (ledger=write, cached balance=read, same transaction, zero lag). Looser variants: Yelp replicas, Tinder ES+CDC, leaderboard Redis+MySQL, YouTube precompute.
- **Event Sourcing** = state = `replay(events)`. Ledger is the core; we use a **pragmatic hybrid** (ledger + materialized balance). Full ES adds **snapshots** for arbitrary historical queries — overkill for a wallet interview.

---

## Deadlock prevention (multi-shard debit)
Acquire locks in a **consistent global order** (ascending `shard_id`) → no circular wait. `SELECT … ORDER BY shard_id FOR UPDATE` locks ascending automatically. Same discipline: Ticketmaster multi-seat, two-account transfer (lock lower account_id first).

---

## Store choice
**Postgres (not Cassandra/Redis):** need ACID transactions spanning wallets + ledger + outbox, strong consistency, durability. Cassandra = no multi-row txn; Redis = in-memory (money loss on restart → only as a cache, never the balance store).

---

## One-line guardrails
- Stale balance read = double-spend → **strong consistency, no async derived view for balance.**
- Ledger ≠ race fix; ledger = trust (audit/recover/reconcile).
- Credits lock-free, debits locked; shard the merchant, not the user.
- Dual-write kills you → outbox puts the intent in the same transaction.
- Locks/OCC ≠ atomicity across shards → that's the outbox's job.
- Rare path can be heavy → lock all shards for the rare debit.
