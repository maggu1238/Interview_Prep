# Payment System (Stripe-like PSP) — Detailed Discussion Notes

## Session Context
- **Area:** 11 — Payments & Wallet
- **Problem:** Payment Processor / PSP (Stripe-like) — you ARE the payment infrastructure
- **Mode:** COACHING (Concept-First → Deep Dive)
- **Source material:** Hello Interview — Payment System (primary), Alex Xu V2 Ch11 — Payment System (cross-reference), Alex Xu V2 Ch12 — Digital Wallet (cross-reference for priming brief)

---

## Part 0: Priming Brief (Cross-Problem Comparison)

Before the deep-dive, we built a priming brief comparing all three Area 11 problems. The key differentiator is **who owns the money movement**:

| Problem | Who you are | Where money lives | Core challenge |
|---|---|---|---|
| **Stripe (HI)** | You ARE the PSP | In banking system, outside your control | Interfacing with unreliable external networks safely |
| **E-Commerce (Xu Ch11)** | You USE a PSP | Transiently in platform bank account | Orchestrating pay-in/pay-out with exactly-once semantics |
| **Digital Wallet (Xu Ch12)** | No external network | In YOUR database (account balances) | Distributed transactions across sharded accounts at 1M TPS |

### Decision diagnostic
- **You ARE the PSP (Stripe)** → Security (PCI, tokenization, HMAC) + reconciliation with external networks dominate
- **You USE a PSP (E-Commerce)** → Double-entry ledger + retry/DLQ + reconciliation with PSP settlement files dominate
- **Money stays inside (Wallet)** → Distributed transactions (2PC/TC/C/Saga) + event sourcing for reproducibility dominate

### Scale comparison
- Stripe (HI): 10K TPS — moderate scale, correctness is the challenge
- E-Commerce (Xu Ch11): 10 TPS — low scale, correctness is the challenge
- Digital Wallet (Xu Ch12): 1M TPS — extreme scale AND correctness

---

## Part 1: Mental Model — What Is a PSP?

A PSP sits between merchants and external financial networks. Four actors:

**Customer** (person paying) → **Merchant** (business selling) → **You / PSP** (Stripe) → **External Payment Network** (Visa, Mastercard, customer's bank)

### The end-to-end flow

1. **Merchant creates intent:** Merchant's backend calls PSP API — "I intend to collect $25 for Order #1234." PSP records a PaymentIntent, returns `pi_abc123`. No money moves.
2. **Customer enters card in PSP's iframe:** Card details entered in an iframe loaded from the PSP's domain. Browser same-origin policy prevents merchant's JS from accessing the data. Card details encrypted with PSP's public key in the browser, sent directly to PSP servers. Never touches merchant's server.
3. **PSP talks to card network:** Transaction Service sends authorization request over private, dedicated networks (ISO 8583 binary protocol, leased lines, mutual TLS, HSMs). Card network routes to customer's issuing bank for approval.
4. **Response comes back (maybe):** If approved → update records. If declined → update records. If timeout → the dangerous case. The bank may have approved and debited the customer, but the response was lost. Cannot assume timeout = failure.
5. **Merchant learns the outcome:** Via polling (GET endpoint) or webhooks (server-to-server HTTP POST to merchant's registered callback URL, signed with shared secret).

**Key mental model insight:** The PSP is a **bookkeeper and orchestrator**, not a bank. It tracks information about money movement (intents, attempts, outcomes) but actual funds move through banking rails outside its control. This is fundamentally different from the Digital Wallet problem where you hold the actual balances.

---

## Part 2: Requirements

### Functional Requirements (Above the Line)
1. **Merchants should be able to create payment requests** (PaymentIntent)
2. **Customers should be able to pay with credit/debit cards** (Transaction → card network)
3. **Merchants should be able to view payment status updates** (polling + webhooks)

### Below the Line (Out of Scope)
- Saved payment methods, refunds, transaction history/reports, alternative payment methods, subscriptions, payouts to merchants

### Non-Functional Requirements
1. **Highly secure** — merchant identity verified, customer card data protected (PCI DSS)
2. **Strong durability and auditability** — no transaction data ever lost, complete immutable history
3. **Transaction safety and financial integrity** — no double-charges, no lost payments, despite async external networks
4. **Scalable to 10K+ TPS** — with bursty traffic (Black Friday)

### Key observation
Three of four NFRs are about **correctness, not performance**. 10K TPS is moderate — a well-tuned Postgres handles it. The hard part is getting the money right. Maps to core decision rule: consistency requirements are determined by the cost of a stale read. Cost of a stale/lost payment record = someone loses money or gets charged twice. Strong consistency dominates.

---

## Part 3: Core Entities

### Merchant
```
id              string PK
name            string
api_key         string UNIQUE    -- public key for identification
secret_key      string           -- for HMAC signing (stored hashed)
callback_url    string           -- webhook endpoint
subscribed_events string[]       -- which events trigger webhooks
created_at      timestamp
metadata        jsonb
```

### PaymentIntent
The merchant's *intention* to collect a specific amount. Tracks the overall payment lifecycle. One-to-many with Transactions.

```
id              string PK
merchant_id     string FK → Merchant
customer_id     string           -- optional, merchant-provided
amount          bigint           -- in cents (2499 = $24.99)
currency        string           -- ISO 4217 ("usd")
status          enum             -- created/processing/authorized/succeeded/failed/canceled/refunded
description     string
idempotency_key string UNIQUE    -- merchant-provided, prevents duplicates
created_at      timestamp
updated_at      timestamp
metadata        jsonb
```

### Transaction
A single money-movement attempt/event linked to a PaymentIntent. Types: charge, void, refund. Each has its own independent lifecycle.

```
id                string PK
payment_intent_id string FK → PaymentIntent
type              enum           -- charge, void, refund
amount            bigint
currency          string
status            enum           -- pending/pending_verification/succeeded/failed
network           string         -- "visa", "mastercard"
network_ref_id    string         -- reference from card network
error_code        string
error_message     string
created_at        timestamp
updated_at        timestamp
metadata          jsonb
```

### Why amount is bigint (cents), not float/double
IEEE 754: `0.1 + 0.2 ≠ 0.3`. Different protocols/languages/hardware represent floats differently — precision loss in serialization. Store as integer cents (smallest currency unit), format only for display. [source: Xu Ch11 recommends string for even more portability]

### Why separate PaymentIntent and Transaction
PaymentIntent = **business object** (what the merchant wants — "collect $25"). Transaction = **operational object** (what actually happened — "we tried Visa, it declined"). Retry creates new Transaction under same PaymentIntent. Refund creates new Transaction of type `refund`. Full audit trail per money-movement event. [source: HI]

---

## Part 4: API Design

### FR1: Create PaymentIntent
```
POST /payment-intents
Headers:
  Authorization: Bearer pk_live_51NzQRt...
  X-Idempotency-Key: "order_1234"
  X-Request-Timestamp: "2025-10-15T14:22:31Z"
  X-Signature: "sha256=7f83b165..."

Body: { "amount_in_cents": 2499, "currency": "usd", "description": "Order #1234" }
Response: 201 { "id": "pi_abc123", "status": "created", ... }
```

### FR2: Process Payment (Create Transaction)
```
POST /payment-intents/{paymentIntentId}/transactions
Body: { "type": "charge", "card": { ... } }
Response: 201 { "id": "txn_789", "status": "pending", ... }
```
Note: In production, card details arrive pre-encrypted from the iframe SDK. Show the logical structure, call out that you understand the data is encrypted in transit.

### FR3: Check Payment Status
```
GET /payment-intents/{paymentIntentId}
Response: 200 { "id": "pi_abc123", "status": "succeeded", "transactions": [...] }
```

### Webhook Push (supplement to FR3)
```
POST {merchant_callback_url}
{ "type": "payment.succeeded", "data": { "payment_intent_id": "pi_abc123", ... } }
```
Server-to-server, not WebSockets/SSE. Merchant verifies signature with shared secret.

---

## Part 5: SQL Queries & Performance

### FR1: Create PaymentIntent
```sql
INSERT INTO payment_intents (id, merchant_id, amount, currency, status, idempotency_key, ...)
VALUES ('pi_abc123', 'merch_456', 2499, 'usd', 'created', 'order_1234', ...);

-- Duplicate → unique constraint violation → catch, look up existing:
SELECT * FROM payment_intents WHERE idempotency_key = 'order_1234' AND merchant_id = 'merch_456';
```

### FR2: Process Payment (multi-step)
```sql
-- Step 1: Create Transaction (pending)
INSERT INTO transactions (id, payment_intent_id, type, amount, currency, status)
VALUES ('txn_789', 'pi_abc123', 'charge', 2499, 'usd', 'pending');

-- Step 2: Move PaymentIntent to processing (conditional UPDATE — serializes concurrent attempts)
UPDATE payment_intents SET status = 'processing', updated_at = NOW()
WHERE id = 'pi_abc123' AND status = 'created';
-- Check affected_rows: 0 = someone else already processing

-- Step 3: Call external card network (application code, not SQL)

-- Step 4a: Success
BEGIN;
  UPDATE transactions SET status = 'succeeded', network = 'visa', network_ref_id = 'visa_ref_abc' WHERE id = 'txn_789';
  UPDATE payment_intents SET status = 'succeeded' WHERE id = 'pi_abc123';
COMMIT;

-- Step 4b: Failure
BEGIN;
  UPDATE transactions SET status = 'failed', error_code = 'insufficient_funds' WHERE id = 'txn_789';
  UPDATE payment_intents SET status = 'failed' WHERE id = 'pi_abc123';
COMMIT;

-- Step 4c: Timeout (THE DANGEROUS CASE)
UPDATE transactions SET status = 'pending_verification' WHERE id = 'txn_789';
-- PaymentIntent stays 'processing' — NOT marked failed. Reconciliation resolves later.
```

### FR3: Check Status
```sql
SELECT pi.*, json_agg(t.*) as transactions
FROM payment_intents pi
LEFT JOIN transactions t ON t.payment_intent_id = pi.id
WHERE pi.id = 'pi_abc123' AND pi.merchant_id = 'merch_456'
GROUP BY pi.id;
```
The `merchant_id` filter is essential — merchant can only see their own payments.

### Query Performance at 10K TPS
- **Reads:** Point lookups by PK with JOIN to small set of Transactions → O(log n), sub-millisecond even at 100M+ rows
- **Writes:** ~4-5 operations per payment → 40-50K writes/s → 3-4× single Postgres → **shard by merchant_id**
- **Idempotency check:** UNIQUE index on `idempotency_key` makes duplicate detection an index lookup, not table scan
- **Conditional UPDATE:** PK lookup + in-row status comparison — fast, no secondary index needed
- **Partial index** for background reconciliation: `CREATE INDEX idx_txn_pending ON transactions(status) WHERE status = 'pending_verification';`

---

## Part 6: Deep Dive — Security

Two problems: (1) authenticating the merchant, (2) protecting card data.

### Merchant Authentication

**Level 1 — Static API key:** Simple, but vulnerable to interception/replay. Static, long-lived, no tamper detection.

**Level 2 — HMAC Request Signing (production standard):**
- Two keys at onboarding: public API key (identity) + private secret key (signing)
- Secret key never leaves merchant's server
- Each request signed: `HMAC-SHA256(secret_key, method + endpoint + body + timestamp + nonce)`
- API Gateway verifies: (1) recompute HMAC, (2) compare, (3) timestamp within 5-15 min window, (4) nonce not reused
- Protects against: **authenticity** (only holder of secret could sign), **integrity** (tampered body breaks signature), **replay** (timestamp + nonce uniqueness)
- Nonce store: Redis key with TTL matching timestamp window. After window expires, nonce irrelevant.

### Card Data Protection

**Level 1 — Merchant collects card data (bad):** Every merchant server becomes an attack target. Violates PCI DSS.

**Level 2 — iFrame isolation (good):** PSP's JavaScript SDK creates an iframe loaded from PSP's domain. Browser same-origin policy prevents merchant JS from accessing iframe content. Card details go directly from iframe to PSP servers.

**Level 3 — iFrame + client-side encryption (great, production standard):**
- PSP SDK encrypts card data with PSP's public key inside the browser before transmission
- Encrypted blob travels over HTTPS to PSP servers
- Private key stored in HSM (Hardware Security Module) decrypts
- Defense in depth: iframe isolation + pre-transit encryption + HTTPS (three independent layers)

---

## Part 7: Deep Dive — Durability & Auditability

Goal: never lose transaction data, maintain complete immutable history for compliance.

### Progression of Solutions

**Level 1 — UPDATE in place (bad):** `UPDATE SET status = 'succeeded'` destroys history. Can't prove sequence of events for disputes/audits.

**Level 2 — Separate audit tables (good, fragile):** Wrap every UPDATE with an audit INSERT in same transaction.
- Problem 1: developer might forget the audit INSERT → **Fix options:** (a) DB trigger on status change, (b) repository pattern enforcing single function for status transitions, (c) make audit table THE primary table (event-first)
- Problem 2: operational DB stores ever-growing audit log → **Fix options:** (a) table partitioning by time, (b) read replicas for audit queries, (c) separate audit database entirely

**Level 3 — CDC → Kafka → S3 (great, production standard):**
1. **Operational DB:** Postgres handles API requests. No audit tables — pure operational data.
2. **CDC (Debezium):** Monitors Postgres WAL. Every committed change captured automatically at database level. Zero application code involvement — can't be forgotten.
3. **Kafka:** CDC publishes all changes as events, keyed by payment_intent_id. Replication factor 3.
4. **S3:** Consumer flushes Kafka events to S3 for permanent retention. Years-later compliance queries hit S3, not operational DB.

### Why CDC solves both problems simultaneously
- Problem 1 (forgetting audit): CDC watches WAL — if it committed, it's captured. No developer discipline needed.
- Problem 2 (competing workloads): Audit data lives in Kafka/S3, completely separate from operational DB. Independent scaling.

### CDC is NOT a transactional outbox (clarification from session)
- **CDC** = infrastructure-level mechanism (Debezium reads WAL) — doesn't care what the changes represent
- **Transactional Outbox** = application-level pattern (you write an outbox row in same transaction) — explicit intent to publish a message
- **CDC can replace the outbox** — same end result (DB change → Kafka event), different mechanism
- **Neither is about cross-party transactions** — that's 2PC/TC/C/Saga territory (Digital Wallet problem)

### CDC use cases in this system
1. **Audit trail** — every status change → immutable stream → S3
2. **Fan-out to consumers** — reconciliation worker, webhook service, analytics pipeline all read from same Kafka stream independently, zero load on operational DB

---

## Part 8: Deep Dive — Transaction Safety

Three sub-problems: idempotency, timeout handling, reconciliation.

### Idempotency — Preventing Double Charges

**Scenario 1:** Customer clicks "Pay" twice quickly → two requests arrive simultaneously.
**Scenario 2:** Card network succeeds but response lost → merchant retries → second charge.

**Defense at two levels:**
- **Level 1 (your DB):** `idempotency_key` UNIQUE constraint on PaymentIntent. Second INSERT hits constraint violation → return existing record. Concurrent duplicates serialized by Postgres's unique index lock.
- **Level 2 (card network):** Nonce/reference ID sent to card network. If network already processed charge with that reference, it returns existing result. Belt and suspenders.

**Additional guard:** Conditional UPDATE `WHERE status = 'created'` on PaymentIntent before processing. Same pattern as Ticketmaster's `WHERE status = 'AVAILABLE'`. Only the first attempt succeeds; rest see `affected_rows = 0`.

### Timeout Handling

When card network doesn't respond within 30 seconds:
- **Wrong:** Assume failure → risk double-charging when customer retries (bank already approved)
- **Wrong:** Assume success → risk telling merchant they got paid when they didn't
- **Right:** Mark as `pending_verification`, leave PaymentIntent in `processing`. Explicitly model uncertainty.

### Reconciliation — Discovering the Truth

**Active query (real-time):** CDC captures `pending_verification` event → reconciliation worker consumes from Kafka → queries card network with `network_ref_id` → updates records with actual outcome.

**Batch settlement files (daily):** Card networks send comprehensive files of all processed transactions. Reconciliation worker parses and compares against internal records.

**Mismatch categories [source: Xu Ch11]:**
1. Classifiable + auto-fixable (e.g., timeout resolved to success) → automated correction
2. Classifiable + manual-fix (cause known, fix too complex to automate) → finance team queue
3. Unclassifiable (unknown cause) → investigation queue

### Retry Queue and Dead Letter Queue [source: Xu Ch11]
- **Retry queue:** Retryable errors (timeout, 503) → exponential backoff (1s, 2s, 4s, 8s...)
- **Dead letter queue (DLQ):** Exceeded max retries → engineering investigation. The payment equivalent of an exception that bubbles all the way up.

### Three Layers of Safety
```
Layer 1: PREVENTION (Idempotency)
  ├─ DB unique constraint → no duplicate PaymentIntents
  ├─ Conditional UPDATE → no duplicate processing
  └─ Network nonce → no duplicate charges at network level

Layer 2: DETECTION (Timeout Handling)
  ├─ Never assume timeout = failure or success
  ├─ 'pending_verification' state — explicitly model uncertainty
  └─ Trigger immediate active query to card network

Layer 3: CORRECTION (Reconciliation)
  ├─ Active: worker queries card network for pending transactions
  ├─ Passive: daily settlement files compared against internal records
  └─ Mismatches classified → auto-fix, manual-fix, or investigation
```

---

## Part 9: Void & Refund Flows (Beyond Core Scope)

### Void (Cancel Before Settlement)
Authorization = hold on card (money not moved yet). Void = release the hold. Fast, free, clean.
- New Transaction created with `type = 'void'`, PaymentIntent → `canceled`
- Original charge Transaction unchanged (it did succeed as an authorization)

### Refund (Cancel After Settlement)
Money already moved to merchant's account via settlement. Must send money back.
- New Transaction created with `type = 'refund'`, PaymentIntent → `refunded` or `partially_refunded`
- Partial refunds: track refundable remainder via SUM of refund Transactions
- Refund amount deducted from merchant's next settlement cycle

### Why the entity design holds up
One PaymentIntent → many Transactions (charge, void, refund). Each Transaction is an independent money-movement event with its own status, network reference, timestamps. No schema changes needed to support the full lifecycle.

### Full State Machine
```
created → processing → authorized → captured (succeeded) → refunded / partially_refunded
                   ↘ failed                  ↘ canceled (void)
                   ↘ pending_verification → (reconciles to authorized or failed)
```

---

## Part 10: Deep Dive — Scaling to 10K+ TPS

### Stateless Services
Payment Service + Transaction Service: stateless, scale horizontally behind load balancers. ~10-15 instances each (10K TPS ÷ ~1K TPS per server).

### Database Sharding
- **Write load:** ~4-5 ops per payment × 10K TPS = 40-50K writes/s. Single Postgres handles ~10-15K → need 3-5+ shards.
- **Shard key:** `merchant_id`. All operations for a payment scoped to one merchant → single-shard operations, no cross-shard transactions.
- **Distribution:** Large merchants get dedicated shards; small merchants grouped. Routing via lookup table in Redis/ZooKeeper.
- **Idempotency constraint:** `UNIQUE(merchant_id, idempotency_key)` — naturally enforced within a shard.
- **Read replicas:** One per shard for analytical/compliance queries.

### Data Growth & Archival
```
10K TPS × ~5 rows × 500 bytes = 25 MB/s → ~2.1 TB/day → ~770 TB/year
```
- Hot data: last 3-6 months in Postgres
- Cold data: already in S3 from CDC pipeline — no separate archival needed
- Scheduled job prunes Postgres rows older than retention window

### Kafka Scaling
- **Throughput:** ~50K events/s (10K TPS × 5 events per payment)
- **Partitions:** 5-10 (each handles 5-10K msg/s)
- **Partition key:** `payment_intent_id` (guarantees ordering per payment; distributes more evenly than merchant_id)
- **Replication factor:** 3 across different AZs
- **Consumer groups:** Reconciliation, webhook service, S3 archiver, analytics — each independent

### Webhook Delivery at Scale
- Outbound HTTP to merchant servers you don't control (slow, down, rate-limiting)
- Async / non-blocking HTTP clients — hundreds of in-flight requests per worker
- Retry with exponential backoff on failure (5s, 25s, 125s, up to 1hr max)
- Permanent failure after max attempts → merchant dashboard for replay

### Numbers Summary
| Component | Sizing | Rationale |
|---|---|---|
| App servers | 10-15 per service | 10K TPS ÷ ~1K per server |
| Postgres shards | 5-10 | 40-50K writes/s ÷ 10-15K per node |
| Read replicas | 1 per shard | Isolate analytical queries |
| Kafka partitions | 5-10 | 50K events/s ÷ 5-10K per partition |
| Kafka RF | 3 | Standard fault tolerance |
| CDC instances | 2-3 | Redundancy |
| Hot retention | 3-6 months | Recent data in Postgres |
| Data growth | ~2 TB/day | ~770 TB/year to S3 |

---

## Part 11: Cross-Area Connections

| Concept | Also Appears In | Note |
|---|---|---|
| Conditional UPDATE as serialization | Area 13 (Ticketmaster `WHERE status = 'AVAILABLE'`, Hotel `WHERE total_reserved < total_inventory`) | Same pattern for preventing concurrent duplicate processing |
| CDC → Kafka → downstream consumers | Area 13 (Ticketmaster: CDC → Elasticsearch for search), Area 10 (Ad Click: CDC for downstream) | Same mechanism, different consumer: audit/reconciliation here vs search index there |
| Idempotency via unique constraint | Area 13 (Hotel: `reservation_id` as PK), Area 5 (WhatsApp: message dedup) | Universal pattern for exactly-once semantics |
| Retry + DLQ | Area 14 (Kafka: consumer retry patterns), Area 3 (Notification: delivery retry) | Same exponential backoff + dead letter pattern |
| Webhook delivery (server-to-server push) | Area 13 (Ticketmaster: Stripe webhook for booking confirmation) | Ticketmaster is a *consumer* of PSP webhooks; here we *build* the webhook system |
| State machine with explicit uncertainty state | Area 13 (Ticketmaster: RESERVED with TTL) | `pending_verification` is conceptually similar — explicitly modeling "we don't know yet" |
| Shard by natural business key | Area 13 (Hotel: shard by hotel_id), Area 12 (Wallet: shard by account) | Choose the key that keeps related operations on same shard |
| Event sourcing / immutable event log | Area 11 (Digital Wallet Xu Ch12: event list as source of truth) | CDC+Kafka is a lighter version of the same idea — immutable stream of all changes |

---

## Key Principles Reinforced

1. **Consistency = cost of a stale read:** Payment system = highest cost → strong consistency on writes, reconciliation as safety net.
2. **Match technique to actual bottleneck:** 10K TPS is moderate. Don't over-engineer with complex distributed transactions when sharded Postgres + CDC handles it.
3. **Model uncertainty explicitly:** `pending_verification` is the key insight. Never assume timeout = failure or success.
4. **Reconciliation is first-class, not afterthought:** Continuous process, not error handling. External networks are async partners, not sync services.
5. **Defense in depth (security AND safety):** Multiple independent layers at each level — iframe + encryption + HTTPS for security; idempotency + timeout handling + reconciliation for financial safety.
