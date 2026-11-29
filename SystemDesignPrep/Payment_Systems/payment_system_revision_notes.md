# Payment System (Stripe PSP) — Quick Revision Notes
**Area 11 | Payments & Wallet | Senior/Staff Level**

---

## One-Line Summary
Payment processor that sits between merchants and card networks. Core challenge: guarantee financial integrity despite async, unreliable external payment networks.

---

## Requirements (Memorize These)

**FRs:** Create PaymentIntent · Process card payment · View status (poll + webhook)
**NFRs:** Security (PCI, HMAC) · Durability (no data loss, full audit trail) · Transaction safety (no double-charge) · 10K TPS
**Scale:** 10K TPS peak · ~40-50K DB writes/s · ~770 TB/year data growth
**Key insight:** 3 of 4 NFRs are about correctness, not performance. Cost of a stale/lost record = real money lost.

---

## Entities: Merchant, PaymentIntent, Transaction

- **PaymentIntent** = merchant's intention ("collect $25") — business object
- **Transaction** = actual money-movement attempt ("charged Visa, got declined") — operational object
- Relationship: one PaymentIntent → many Transactions (retries, refunds, voids)
- Amount stored as **bigint cents**, not float (IEEE 754 precision loss)

---

## API

| Endpoint | Purpose | Key Detail |
|---|---|---|
| `POST /payment-intents` | Create intent | Idempotency-Key header; HMAC-signed |
| `POST /payment-intents/{id}/transactions` | Charge card | Card data arrives pre-encrypted from iframe |
| `GET /payment-intents/{id}` | Check status | Filters by merchant_id for security |
| `POST {callback_url}` (webhook) | Push notification | Server-to-server, signed with shared secret |

---

## PaymentIntent State Machine
```
created → processing → authorized → succeeded (captured)
              ↘ failed                    ↘ canceled (void)
              ↘ pending_verification      → refunded / partially_refunded
                  (reconciliation resolves)
```

---

## Security — Two Halves

### Merchant Auth: HMAC Request Signing
```
Public API key (identity) + Private secret key (signing, never leaves merchant server)
signature = HMAC-SHA256(secret, method + path + body + timestamp + nonce)
Gateway verifies: recompute HMAC, check timestamp window (5-15 min), check nonce uniqueness (Redis TTL)
Protects: authenticity + integrity + replay prevention
```

### Card Data: iFrame + Client-Side Encryption
```
PSP iframe on merchant's page → same-origin policy blocks merchant JS
Card encrypted with PSP's public key in browser → sent over HTTPS → decrypted in HSM
Three independent layers: iframe isolation + pre-transit encryption + HTTPS
Card data NEVER touches merchant server → PCI DSS compliance
```

---

## Durability: CDC → Kafka → S3

**Problem:** Must keep complete immutable history of every payment state transition.

**Why not audit tables?** (a) Developer might forget the INSERT, (b) operational DB competes with audit workload.

**CDC solves both:** Debezium watches Postgres WAL → every committed change captured automatically (can't forget) → published to Kafka (separate from operational DB) → flushed to S3 (permanent).

**Fan-out:** Same Kafka stream feeds reconciliation worker, webhook service, S3 archiver, analytics — each as independent consumer group.

**CDC ≠ Transactional Outbox:** CDC is infrastructure-level (reads WAL). Outbox is application-level (you write outbox row). CDC can replace outbox. Neither is about distributed transactions (that's 2PC/TC/C/Saga for Digital Wallet).

---

## Transaction Safety — Three Layers

### Layer 1: PREVENTION (Idempotency)
| Level | Mechanism | Prevents |
|---|---|---|
| Your DB | `idempotency_key` UNIQUE constraint | Duplicate PaymentIntents |
| Your DB | Conditional UPDATE `WHERE status = 'created'` | Duplicate processing |
| Card network | Nonce/reference ID | Duplicate charges at network level |

### Layer 2: DETECTION (Timeout Handling)
- **Never assume timeout = failure or success**
- Mark Transaction as `pending_verification`
- PaymentIntent stays `processing` — honest with merchant
- Reconciliation worker resolves later

### Layer 3: CORRECTION (Reconciliation)
- **Active:** CDC event → reconciliation worker → queries card network by reference ID → updates
- **Passive:** Daily settlement files from card networks → compare against internal records
- **Mismatches:** auto-fixable / manual-fix / investigation [source: Xu Ch11]

### Retry + DLQ
- Retryable errors → retry queue → exponential backoff (1s, 2s, 4s, 8s...)
- Exceeded max retries → dead letter queue → engineering investigation

---

## Void & Refund

| Scenario | When | Mechanism | Network action |
|---|---|---|---|
| **Void** | Before capture (auth hold only) | Release hold, no money moved | Auth reversal |
| **Refund** | After settlement (money moved) | Reverse transaction, credit customer | Refund request |

Both create a new Transaction (type=`void` or `refund`) under the same PaymentIntent. Original charge Transaction unchanged. Full audit trail preserved.

Partial refund: track refundable remainder via `SUM(refund transactions)`. PaymentIntent → `partially_refunded`.

---

## Scaling

| Component | Size | Key Decision |
|---|---|---|
| App servers | 10-15 per service | Stateless, horizontal scaling |
| Postgres | 5-10 shards by `merchant_id` | All ops for a payment are single-shard |
| Read replicas | 1 per shard | Isolate compliance/analytics queries |
| Kafka | 5-10 partitions, RF=3 | Keyed by `payment_intent_id` for ordering |
| CDC | 2-3 instances | Redundancy for audit pipeline |
| Hot retention | 3-6 months in Postgres | Older data already in S3 from CDC |
| Growth | ~2 TB/day, ~770 TB/year | Archived to S3 via CDC stream |

### Why shard by merchant_id?
All operations for a payment are scoped to one merchant. Single-shard ops, no cross-shard transactions. Large merchants get dedicated shards; small merchants grouped.

### Why Kafka key = payment_intent_id (not merchant_id)?
Ordering guarantee per payment (created → processing → succeeded must be consumed in order). More even distribution than merchant_id (avoids hot partition from large merchants).

---

## Architecture Components Summary

| Component | Technology | Purpose |
|---|---|---|
| API Gateway | Standard | Auth (HMAC verify), rate limit, merchant→shard routing |
| Payment Service | Stateless (×10-15) | PaymentIntent CRUD |
| Transaction Service | Stateless (×10-15) | Card network communication, Transaction management |
| Primary DB | Postgres (sharded) | Source of truth, ACID, conditional UPDATEs |
| Read Replicas | Postgres | Compliance/analytics queries |
| CDC Pipeline | Debezium (×2-3) | WAL → Kafka (automatic, zero app code) |
| Event Stream | Kafka (5-10 partitions, RF=3) | Fan-out to downstream consumers |
| Reconciliation Worker | Kafka consumer | Resolves pending_verification via network queries + settlement files |
| Webhook Service | Kafka consumer | Merchant notifications (async HTTP, exponential retry) |
| Archive | S3 | Permanent audit trail (Kafka events flushed) |
| Card Networks | Visa, MC (external) | Authorization, capture, settlement |

---

## Anti-Pattern Table

| Mistake | Why It's Wrong | Correct Approach |
|---|---|---|
| Assume timeout = failure | Bank may have approved; leads to double-charge | Mark `pending_verification`, reconcile |
| Store amount as float | Precision loss across protocols/languages | Integer cents (bigint) |
| UPDATE status in place | Destroys history; fails compliance audits | CDC → immutable event stream |
| Audit INSERT in app code | Developer might forget; silent data loss | CDC at WAL level (can't be skipped) |
| Card data through merchant server | PCI DSS violation; every merchant = attack target | iFrame + client-side encryption |
| Static API key only | No tamper detection, no replay protection | HMAC signing + timestamp + nonce |
| Shard by payment_intent_id | Merchant's data split across shards; cross-shard for status queries | Shard by merchant_id |

---

## Interview Strategy
- **Speed through:** entities, APIs, basic HLD (5 min)
- **Spend time on:** (1) security — HMAC + iframe/encryption, (2) CDC for audit, (3) timeout → pending_verification → reconciliation
- **Mention proactively:** three layers of safety (prevention/detection/correction), defense-in-depth for security, why 3/4 NFRs are correctness not performance
- **Connect to other areas:** Ticketmaster (conditional UPDATE, webhook consumer), Hotel (idempotency), Digital Wallet (event sourcing contrast), CDC pattern (Area 26)
- **Staff signal:** Reconciliation as first-class system; void vs refund lifecycle; CDC replacing outbox pattern
