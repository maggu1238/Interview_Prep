# Hotel Reservation System — Detailed Discussion Notes

## Session Context
- **Area:** 13 — Booking / Reservation (High Contention)
- **Problem:** Hotel Reservation System (Alex Xu V2 Ch07 + general knowledge)
- **Mode:** COACHING (Concept-First → Deep Dive)
- **Source material:** Alex Xu V2 Ch07 (Hotel Reservation System), Hello Interview Ticketmaster + Flash Sale (for cross-area comparison)

---

## Part 1: Priming Brief (Cross-Problem Comparison)

Before diving into Hotel specifically, we built a priming brief comparing all three Area 13 problems: Ticketmaster, Flash Sale, and Hotel Reservation. The key insight is that all three follow the same **browse → reserve → purchase** lifecycle, but differ in contention intensity and inventory shape.

### Decision Diagnostic
- **Low contention, aggregate inventory** (Hotel) → OCC or CHECK constraint
- **High contention, distinct items** (Ticketmaster seats) → Redis TTL lock per item + DB OCC safety net
- **Extreme contention, fungible inventory** (Flash Sale) → ReservationUnit pool + SKIP LOCKED + admission control

The technique should match the actual contention level, not the system's total size. This maps to the recurring "cost of a stale read" / "identify the bottleneck first" principle.

---

## Part 2: Requirements

### Clarifying Questions Asked
- How many rooms/hotels? (5,000 hotels, 1M rooms)
- How many room types? (~20 per hotel)
- Single hotel or chain? (Chain)
- Can users cancel/modify? (Cancellation yes)
- How does the user pick a room? → **Key insight identified: users reserve a room TYPE, not a specific room.** Room number assigned at check-in. This is the defining schema decision for hotels vs Ticketmaster (where you pick a specific seat).

### Scoping Answers from Interviewer [source: Hotel ch07]
- 5,000 hotels, ~1M rooms total, ~20 room types per hotel
- Pay in full at reservation time
- Cancellation allowed
- 10% overbooking (industry standard — sell more rooms than exist, anticipating cancellations)
- Web and mobile booking

### Back-of-Envelope Estimation
```
Reservations/day: (1M rooms × 70% occupancy) / 3-day avg stay ≈ 240K/day
Write TPS: 240K / 86400 ≈ 3 TPS (peak: ~30 TPS with 10× multiplier)

Read funnel (90% drop-off per step):
  Reserve rooms:         3 TPS
  Booking confirmation:  30 QPS    (÷ 10%)
  Browse hotel/rooms:    300 QPS   (÷ 10%)

Storage: 5000 hotels × 20 types × 730 days (2yr) = 73M inventory rows
```

**Key signal:** at 300 QPS reads and 3 TPS writes, a single well-indexed Postgres handles everything. No sharding, no heavy caching needed at baseline. Don't over-engineer.

### Final Requirements

**Functional (Above the Line):**
1. Browse available rooms by hotel, date range, room type, guest count
2. Reserve rooms (by type) + complete payment
3. Cancel a reservation

**Non-Functional:**
1. No double booking — strong consistency on writes
2. Stale reads OK for listings — eventual consistency acceptable
3. 10% overbooking support
4. ~300 QPS reads, ~3 TPS writes baseline

---

## Part 3: Core Entities and Data Model

### Initial Attempt — Corrections Needed
Shubham initially proposed only `room_type_inventory` and `booking`. Missing: Hotel, RoomType, Room, User.

Also initially proposed `available_rooms` as a single column. Corrected to `total_inventory` + `total_reserved` — this enables:
1. A database CHECK constraint as a safety net
2. Atomic conditional updates
3. Trivial overbooking support (`total_reserved <= total_inventory * 1.10`)

### Final Entity List
```
Hotel              (hotel_id PK, name, address, location)
RoomType           (room_type_id PK, hotel_id FK, name, max_occupancy, base_price)
Room               (room_id PK, hotel_id FK, room_type_id FK, floor, number, is_available)
RoomTypeInventory  (hotel_id + room_type_id + date = composite PK,
                    total_inventory, total_reserved)
Booking            (booking_id PK, user_id FK, hotel_id, room_type_id,
                    start_date, end_date, num_rooms, status, expires_at)
User               (user_id PK, name, email, phone)
```

### The Two-Column Design Discussion (total_inventory vs total_reserved)

**Why two columns instead of one `available_rooms`:**

With single column: two concurrent readers both see `available = 1`, both decrement to 0, both commit. Double-booked.

With two columns, you can add: `CHECK(total_inventory - total_reserved >= 0)`. Combined with relative increment (`total_reserved = total_reserved + 1` rather than absolute assignment), the second transaction sees the already-committed value and the constraint catches the violation.

**Three mechanisms discussed for concurrency control:**

1. **Pessimistic locking (SELECT FOR UPDATE):** Locks the row, others wait. Simple but blocks. Not recommended here because QPS is low (no need to serialize) and risk of deadlocks with multi-row date ranges.

2. **OCC (version column):** Read version → app logic → write with `WHERE version = read_version`. Two steps. Losers retry. Good when conflicts are rare (3 TPS = conflicts near-zero).

3. **CHECK constraint:** DB enforces `total_inventory - total_reserved >= 0`. Combined with atomic conditional update (`UPDATE ... WHERE total_reserved + N <= total_inventory`), this is one step — no separate read needed for the business logic check. Simplest option.

**Key clarification: atomic conditional update ≠ OCC.**
- OCC: two steps (read, then conditional write with version check). Detects *any* concurrent modification.
- Atomic conditional update: one step. Checks the *business invariant* directly. No retry needed — zero rows affected means "sold out."

### Availability Query — Detailed Breakdown

Given: user wants to book a King room at Hotel 211, July 1-3.

```
room_type_inventory rows:
(211, 1001, July 1) → total_inventory=100, total_reserved=97  → 3 available
(211, 1001, July 2) → total_inventory=100, total_reserved=96  → 4 available
(211, 1001, July 3) → total_inventory=100, total_reserved=99  → 1 available
(211, 1002, July 1) → total_inventory=50,  total_reserved=50  → 0 available
(211, 1002, July 2) → total_inventory=50,  total_reserved=48  → 2 available
(211, 1002, July 3) → total_inventory=50,  total_reserved=49  → 1 available
```

```sql
SELECT rt.room_type_id, rt.name,
       MIN(i.total_inventory - i.total_reserved) AS min_available
FROM room_type_inventory i
JOIN room_type rt ON rt.room_type_id = i.room_type_id
WHERE i.hotel_id = 211
  AND i.date >= '2025-07-01' AND i.date < '2025-07-04'
GROUP BY rt.room_type_id, rt.name
HAVING MIN(i.total_inventory - i.total_reserved) > 0
```

**Step-by-step walkthrough:**
1. **WHERE:** filters to Hotel 211, dates July 1-3 → 6 rows
2. **total_inventory - total_reserved:** computes available rooms per row
3. **GROUP BY room_type_id:** collapses 3 date-rows per type into 1 summary row
4. **MIN():** finds the bottleneck night. King: MIN(3,4,1) = 1. Queen: MIN(0,2,1) = 0
5. **HAVING MIN(...) > 0:** filters out types where any night is sold out. Queen dropped.

Result: King Suite, 1 room available. User can book up to 1 King room for that range.

---

## Part 4: High-Level Design

### Service Separation
Shubham correctly split reads and writes into separate services:
- **Listing Service** — handles GET (browse/search)
- **Booking Service** — handles POST (reserve, pay, cancel)

Rationale: different scaling profiles. Reads at 300 QPS, writes at 3 TPS. Can scale independently.

### Shared Database Decision
Both services share one PostgreSQL instance. This is intentional and correct — the reservation transaction needs ACID across `room_type_inventory` and `booking` tables. Splitting would require 2PC or Saga for no benefit at this scale. [source: Hotel ch07]

### Payment Flow — Stripe Webhook Pattern

**Wrong approach (initially described):** synchronous call to Stripe that blocks until payment completes. Can't hold an HTTP connection for seconds of payment processing.

**Correct flow:**
1. Client calls POST /bookings/:bookingId/pay
2. Booking Service creates Stripe PaymentIntent with bookingId in metadata → returns `client_secret`
3. Client uses Stripe.js to collect card details and submit directly to Stripe (PCI compliance — server never sees card numbers)
4. Stripe processes payment (seconds)
5. Stripe sends webhook (HTTP POST) to our endpoint
6. Webhook handler: checks booking still PENDING → marks CONFIRMED (idempotent — safe for retries)
7. Client polls GET /bookings/:bookingId until status = CONFIRMED

### Booking Lifecycle and Expiration

**State machine:**
- PENDING → CONFIRMED (Stripe webhook)
- PENDING → CANCELLED (user cancels; inventory reclaimed atomically)
- PENDING → EXPIRED (SQS delayed message fires; reclaim if still PENDING)
- CONFIRMED → REFUNDED (user cancels after payment; refund + reclaim)

**Expiration mechanism:** SQS delayed message enqueued at booking creation (delay = 10-15 min). Consumer checks: if status = PENDING → expire and reclaim. If CONFIRMED or CANCELLED → no-op.

**Correction during session:** Shubham initially said consumer should reclaim when status = CANCELLED. Corrected: if cancelled, inventory already reclaimed by the cancel operation. The SQS consumer handles the PENDING case only (abandoned bookings where no explicit cancel arrived).

---

## Part 5: Deep Dive 1 — Reservation Transaction

### Single-Row Update
```sql
UPDATE room_type_inventory
SET total_reserved = total_reserved + 1
WHERE hotel_id = ? AND room_type_id = ? AND date = ?
  AND total_reserved + 1 <= total_inventory
```
Works for one row. But a multi-night booking touches multiple rows — all must succeed or none.

### Why Single Multi-Row UPDATE Doesn't Work
```sql
UPDATE room_type_inventory
SET total_reserved = total_reserved + 2
WHERE hotel_id = ? AND room_type_id = ?
  AND date >= '2025-07-01' AND date < '2025-07-04'
  AND total_reserved + 2 <= total_inventory
```
If July 1 and July 2 pass but July 3 fails (only 1 available, needs 2), this updates 2 out of 3 rows. Partial booking — user has rooms for 2 nights but not the third.

### Correct Approach: Two Steps in One Transaction
```sql
BEGIN;
-- Step 1: Read (no lock, optimistic)
SELECT room_type_id, date, total_inventory, total_reserved
FROM room_type_inventory
WHERE hotel_id = ? AND date >= ? AND date < ?
  AND room_type_id IN (?);

-- Step 2: App checks every row
-- If any fail → ROLLBACK (fast-path rejection)

-- Step 3: Update per room type
UPDATE ... SET total_reserved = total_reserved + 2
WHERE hotel_id = ? AND room_type_id = 1001 AND date >= ? AND date < ?;

UPDATE ... SET total_reserved = total_reserved + 1
WHERE hotel_id = ? AND room_type_id = 1002 AND date >= ? AND date < ?;

INSERT INTO booking (...) VALUES (...);
COMMIT;
```

**Two layers of protection:**
1. **App-level check (Step 2):** fast-path rejection, avoids unnecessary DB writes
2. **CHECK constraint:** safety net for races between SELECT and UPDATE. If second UPDATE causes `total_inventory - total_reserved < 0` → constraint violation → entire transaction rolls back (both UPDATEs undone via ACID atomicity)

### Key Clarification: Transactions Are Sessions, Not Single Calls
BEGIN → COMMIT is a session with multiple DB calls and application logic interleaved. The transaction holds open on the connection. Other transactions see none of the intermediate state — they see pre-COMMIT or post-COMMIT, never in-between.

### Concurrency Mechanism Comparison (all three detailed with code examples)

**Pessimistic (SELECT FOR UPDATE):**
```sql
BEGIN;
SELECT ... FOR UPDATE;  -- locks rows, others WAIT
-- app check
UPDATE ...;
COMMIT;  -- releases locks
```
Pro: simple, correct. Con: blocks waiters, deadlock risk with multi-row.

**OCC (version column):**
```sql
BEGIN;
SELECT ..., version ...;  -- reads version, no lock
-- app check
UPDATE ... SET total_reserved = ..., version = version + 1
  WHERE ... AND version = ?;  -- reject if version changed
-- if 0 rows affected → ROLLBACK + retry
COMMIT;
```
Pro: no blocking. Con: losers retry (cascading at high contention).

**CHECK constraint:**
```sql
-- One-time DDL:
ALTER TABLE room_type_inventory
ADD CONSTRAINT check_room_count CHECK(total_inventory - total_reserved >= 0);

-- Runtime:
BEGIN;
SELECT ...;  -- no lock, no version
-- app check (fast-path rejection)
UPDATE ... SET total_reserved = total_reserved + N;  -- relative increment
-- CHECK constraint fires if violated → auto-ROLLBACK
COMMIT;
```
Pro: simplest, always-on safety net, no version column. Con: losers get errors (like OCC).

**Winner for Hotel at 3 TPS:** CHECK constraint. Conflicts near-zero. Even at booking.com scale (3000 TPS), per-row contention stays low across 36.5M rows.

---

## Part 6: Deep Dive 2 — Scaling Reads (Caching + CDC)

### Problem
At booking.com scale: ~300K QPS reads. Postgres max ~10-20K QPS.

### Cache Key Structure [source: Hotel ch07]
```
Key:    hotelId_roomTypeId_date
Value:  available rooms count (total_inventory - total_reserved)
```

### Cache Sync: CDC > Write-Through

**Write-through problems:**
- If Redis write fails after DB commit → inconsistent (or you fail the booking because of cache, which is worse)
- Adds latency to every write (extra network round-trip to Redis)
- Write path depends on cache availability

**CDC (Debezium) advantages:**
- Tails Postgres WAL → pushes changes to Redis asynchronously
- DB commit succeeds independently — write path never depends on cache
- Small staleness window (milliseconds) — acceptable since stale reads are OK
- DB CHECK constraint catches any real overselling on write path regardless
- Same CDC infrastructure reused for User Booking Index

### Read Path
```
Cache hit:  Client → Listing → Redis → return
Cache miss: Client → Listing → Postgres → return + populate cache
```

---

## Part 7: Deep Dive 3 — Scaling Writes (Sharding)

### Solution: Shard by hotel_id
- All core queries (availability, reservation, booking) scoped to one hotel
- 16 shards, 3000 TPS total → ~190 TPS per shard
- Per-row contention: 36.5M rows means any single row rarely sees concurrent writes
- room_type_inventory + booking stay on same shard → atomic transactions preserved

### User Booking Lookup
Booking table sharded by hotel_id. User with bookings across 10 hotels → records on 10 shards.

**Option A: Scatter-gather.** Fan out to all shards, merge results. Low-frequency query, latency acceptable. Simple.

**Option B: CDC to secondary index.** Debezium captures booking inserts → writes to a User Booking Index keyed by user_id. Eventually consistent (seconds delay). CDC pipeline already exists for cache sync.

---

## Part 8: Deep Dive 4 — Data Consistency Across Services

### Decision: Shared Database

Both Listing and Booking services talk to one PostgreSQL. This is correct because:
1. Reservation transaction needs ACID across inventory + booking tables
2. Splitting into separate DBs forces 2PC or Saga — massive complexity
3. At this scale, no performance benefit from splitting

### What Splitting Would Break
```
Step 1: Inventory Service → decrement rooms → SUCCESS
Step 2: Booking Service → create booking → FAILS (network, crash)
→ Inventory decremented but no booking created. Rooms lost.
```

Recovery requires:
- **2PC:** blocking protocol, all nodes agree before committing. One failure blocks everything.
- **Saga:** compensating transactions to undo Step 1. Eventually consistent. Complex error handling.

### When to Split
Only if services have genuinely different scaling/availability requirements. Read replicas for Listing Service is a scaling technique, not a database split.

**Interview line:** "Database-per-service is a guideline, not a law. When two tables need atomic transactions and the scale doesn't require separation, a shared database is simpler, correct, and easier to operate."

---

## Part 9: Additional Deep Dives (Not Yet Practiced — For Future Review)

### Overbooking (10%)
Hotel industry standard — sell more rooms than available, anticipating cancellations.
```sql
-- Atomic update with overbooking:
UPDATE room_type_inventory
SET total_reserved = total_reserved + N
WHERE ... AND total_reserved + N <= total_inventory * 1.10

-- CHECK constraint with overbooking:
CHECK(total_reserved <= total_inventory * 1.10)
```
Edge case: more guests arrive than rooms → hotel "walks" the guest (relocates to partner hotel + compensation). Standard industry practice.

### Idempotency / Double-Click Prevention [source: Hotel ch07]
Use `reservation_id` (client-generated UUID) as PK in booking table. If user clicks "Book" twice:
- First INSERT: succeeds, creates booking
- Second INSERT: unique constraint violation on reservation_id → rejected
No duplicate bookings. No server-side deduplication logic needed.

Note: the idempotency key doesn't have to be `reservation_id` specifically — it's chosen because it already exists. Any globally unique client-generated ID works.

### Pre-Population of Inventory Table
73M rows needed (5000 hotels × 20 types × 2 years × 365 days).
- Initial bulk load creates all rows
- Daily cron job adds rows for the new furthest-out date as calendar advances
- Past-date rows archived to cold storage (S3) to keep working set small
- Maintenance: if a room goes offline, decrement `total_inventory` for affected dates

### Cancellation / Refund Flow
```
DELETE /bookings/:bookingId

If status = PENDING:
  BEGIN;
    UPDATE booking SET status = 'CANCELLED' WHERE booking_id = ?;
    UPDATE room_type_inventory SET total_reserved = total_reserved - N
      WHERE hotel_id = ? AND room_type_id = ? AND date >= ? AND date < ?;
    Cancel Stripe PaymentIntent (if initiated but not yet captured);
  COMMIT;

If status = CONFIRMED:
  BEGIN;
    UPDATE booking SET status = 'REFUNDED' WHERE booking_id = ?;
    UPDATE room_type_inventory SET total_reserved = total_reserved - N
      WHERE hotel_id = ? AND room_type_id = ? AND date >= ? AND date < ?;
  COMMIT;
  Issue Stripe refund (async — don't hold transaction for external call);
```

Both paths reclaim inventory in the same transaction as the status change.

---

## Wrong Turns and Corrections

1. **Jumped to requirements without clarifying questions.** Interviewer would have guided scope. Always ask about scale, room vs room type distinction, business rules like overbooking.

2. **Initially proposed single `available_rooms` column.** Corrected to `total_inventory` + `total_reserved` — enables CHECK constraint, atomic conditional updates, and trivial overbooking.

3. **Initially proposed only 2 entities (inventory + booking).** Missing Hotel, RoomType, Room, User. In an interview, listing obvious entities takes seconds and shows completeness.

4. **Described payment flow as synchronous.** Corrected to Stripe webhook pattern: PaymentIntent → client_secret → Stripe.js → webhook → confirm. Server never sees card numbers.

5. **Said SQS consumer should reclaim when status = CANCELLED.** Corrected: cancelled bookings already reclaimed by the cancel operation. SQS consumer only handles PENDING (abandoned) bookings.

6. **Mixed pessimistic locking into CHECK constraint discussion.** When asked about multi-room-type booking with CHECK constraint, defaulted to taking locks and worrying about deadlock ordering. CHECK constraint doesn't need explicit locks — the constraint + transaction atomicity handle everything.

7. **Initially unclear on SQL query mechanics.** Needed step-by-step walkthrough of WHERE → computed column → GROUP BY → MIN → HAVING. The MIN-across-dates pattern for finding the bottleneck night was new.

8. **Confused atomic conditional update with OCC.** Key distinction: atomic conditional update = one step, checks business invariant; OCC = two steps, checks generic version. If logic fits in SQL, you don't need OCC.

9. **Vague on scaling.** Initially said "reads are also not much so we won't be needing sharding" — correct instinct, but needed to show the math. Also initially proposed S3 archival as the scaling lever, when the actual bottleneck is QPS, not storage.

10. **User booking lookup after sharding.** Initially proposed sharding bookings by user_id in a separate store — but that breaks the atomic transaction with inventory. Corrected: bookings stay sharded by hotel_id with the rest; user lookup via scatter-gather or CDC-fed secondary index.

---

## Cross-Area Connections

| Concept | Areas Connected |
|---------|----------------|
| CHECK constraint / OCC / pessimistic locking spectrum | Area 23 (Contention), Area 29 (PostgreSQL) |
| Sharding by entity-natural key | Area 25 (Scaling Writes), Area 11 (Payments — shard by account) |
| CDC for cache sync | Area 26 (CDC), Area 10 (Ad Click — CDC for downstream) |
| Stripe webhook pattern | Area 11 (Payments), Area 13 (Ticketmaster + Flash Sale) |
| Booking state machine with expiration | Area 13 (Ticketmaster TTL, Flash Sale SQS delayed expiry) |
| "Don't over-engineer for the actual scale" | Area 7 (Leaderboard), Area 2 (Web Crawler) — recurring weak area |
| Shared DB vs DB-per-service | Area 11 (Payments — transactional outbox), Area 23 (Contention) |
| Scatter-gather for cross-shard reads | Area 7 (Leaderboard — top-K across shards) |
