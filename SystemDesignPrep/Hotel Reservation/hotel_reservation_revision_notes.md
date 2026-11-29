# Hotel Reservation System — Revision Notes

## One-Liner
Design a hotel reservation system for a chain like Marriott: browse room types by date range, reserve rooms (by type, not specific room), pay via Stripe, handle cancellation/expiration. Low-write, moderate-read system where the key challenge is correctness under concurrency, not extreme scale.

---

## Requirements

### Functional (Above the Line)
1. Browse available rooms by hotel, date range, room type, guest count
2. Reserve rooms (by type, not specific room) + complete payment
3. Cancel a reservation

### Below the Line
Admin panel, booking modification, loyalty/rewards

### Non-Functional
1. **No double booking** — strong consistency on writes
2. **Stale reads OK** — eventual consistency on listings acceptable
3. **10% overbooking** — intentional hotel industry practice
4. Scale: ~300 QPS reads, ~3 TPS writes at baseline

### Key Numbers (Back-of-Envelope)
```
5,000 hotels · 1M rooms · 20 room types/hotel
70% occupancy · avg stay 3 days
Reservations/day: (1M × 0.7) / 3 ≈ 240K → ~3 TPS

Funnel (10% conversion per step):
  View hotel detail:    QPS ≈ 300
  Order booking page:   QPS ≈ 30
  Reserve rooms:        TPS ≈ 3

room_type_inventory rows: 5000 × 20 × 730 (2 years) ≈ 73M rows
```

---

## Core Entities
```
Hotel         (hotel_id PK, name, address, location)
RoomType      (room_type_id PK, hotel_id FK, name, max_occupancy, base_price)
Room          (room_id PK, hotel_id FK, room_type_id FK, floor, number, is_available)
RoomTypeInventory  (hotel_id + room_type_id + date = composite PK,
                    total_inventory, total_reserved)
                   CHECK(total_inventory - total_reserved >= 0)
Booking       (booking_id PK, user_id FK, hotel_id, room_type_id,
               start_date, end_date, num_rooms, status, expires_at)
User          (user_id PK, name, email, phone)
```

### The Room-Type Insight
Hotels reserve a **type of room** (King Suite), not a specific room (Room 401). Room number assigned at check-in. This means inventory is modeled as "how many of this type on this date" — not one row per physical room.

---

## APIs
```
GET  /hotels/:hotelId/rooms?checkIn={date}&checkOut={date}&guests={n}
     → RoomType[] with availability counts

POST /bookings
     Body: { hotelId, roomTypeId, numRooms, checkIn, checkOut }
     → { bookingId, expiresAt }
     Decrements inventory atomically; status = PENDING

POST /bookings/:bookingId/pay
     → { clientSecret, stripePublicKey }
     Initiates Stripe PaymentIntent; webhook confirms

DELETE /bookings/:bookingId
     → 204
     Cancels + reclaims inventory atomically
```

---

## Booking State Machine
```
PENDING ──→ CONFIRMED  (Stripe webhook: payment succeeded)
   │
   ├──→ CANCELLED      (User cancels; inventory reclaimed)
   │
   └──→ EXPIRED        (SQS delayed msg fires; still PENDING → reclaim)

CONFIRMED ──→ REFUNDED (User cancels after payment; refund + reclaim)
```
Inventory decremented at PENDING creation. Reclaimed at CANCELLED/EXPIRED/REFUNDED.

---

## Availability Query
```sql
SELECT rt.room_type_id, rt.name,
       MIN(i.total_inventory - i.total_reserved) AS min_available
FROM room_type_inventory i
JOIN room_type rt ON rt.room_type_id = i.room_type_id
WHERE i.hotel_id = ?
  AND i.date >= ? AND i.date < ?
GROUP BY rt.room_type_id, rt.name
HAVING MIN(i.total_inventory - i.total_reserved) > 0
```
- `MIN()` finds the bottleneck night — if the worst day has ≥1 room, all days do
- `HAVING` filters out room types sold out on any date in range
- `min_available` = max rooms user can book for that type

---

## HLD Components

```
Client → CDN (static) → API Gateway (auth, rate limit)
  ├→ Listing Service → Redis Cache (hit) → return
  │                  → PostgreSQL (miss) → return + populate cache
  │
  └→ Booking Service → PostgreSQL (atomic txn: check + update inventory + insert booking)
                     → Stripe (PaymentIntent → webhook confirms)
                     → SQS (delayed expiration message)

Expiration Worker ← SQS → PostgreSQL (expire if still PENDING)

PostgreSQL WAL → Debezium (CDC) → Redis Cache (inventory sync)
                                → User Booking Index (optional, for "my bookings")
```

**Shared DB:** Listing and Booking services share one PostgreSQL. Intentional — reservation txn needs ACID across inventory + booking tables. Splitting would require 2PC or Saga for no benefit at this scale.

---

## Deep Dive 1: Concurrency Control

### The Problem
Two users book the last room simultaneously. Read-then-write race condition.

### Three Mechanisms

| Mechanism | How | Pros | Cons | Best When |
|-----------|-----|------|------|-----------|
| **Pessimistic (SELECT FOR UPDATE)** | Lock rows on read; others wait | Simple, correct | Blocks waiters, deadlock risk | High contention |
| **OCC (version column)** | Read version → write with WHERE version=X | No blocking | Losers retry; cascading failures under contention | Low contention, complex app logic between read/write |
| **CHECK constraint** | DB enforces `total_inventory - total_reserved >= 0` | Simplest, always-on safety net | Losers get errors (like OCC) | Low contention, logic fits in SQL |

**For Hotel at 3 TPS:** CHECK constraint + atomic conditional update. Conflicts near-zero.

### Atomic Conditional Update (single row)
```sql
UPDATE room_type_inventory
SET total_reserved = total_reserved + 1
WHERE hotel_id = ? AND room_type_id = ? AND date = ?
  AND total_reserved + 1 <= total_inventory
```
- One step, no separate read — DB atomicity protects it
- Different from OCC: checks business invariant, not generic version

### Multi-Row Reservation Transaction (multi-date, multi-room-type)
```sql
BEGIN;
-- Read all affected rows (no lock)
SELECT room_type_id, date, total_inventory, total_reserved
FROM room_type_inventory
WHERE hotel_id = ? AND date >= ? AND date < ?
  AND room_type_id IN (?);

-- App checks: for every row, total_reserved + N <= total_inventory
-- If any fails → ROLLBACK

-- Update each room type
UPDATE room_type_inventory SET total_reserved = total_reserved + 2
WHERE hotel_id = ? AND room_type_id = 1001 AND date >= ? AND date < ?;

UPDATE room_type_inventory SET total_reserved = total_reserved + 1
WHERE hotel_id = ? AND room_type_id = 1002 AND date >= ? AND date < ?;

INSERT INTO booking (...) VALUES (...);
COMMIT;
```
- App check = fast-path rejection (avoids unnecessary writes)
- CHECK constraint = safety net (catches races between SELECT and UPDATE)
- Transaction atomicity = all-or-nothing (if second UPDATE violates constraint, first UPDATE also rolls back)

### Key Concept: Transactions Are Not Single Calls
BEGIN → COMMIT is a session. Multiple DB calls + application logic in between. DB holds transaction open on the connection. Other transactions see none of the changes until COMMIT.

---

## Deep Dive 2: Scaling Reads (Caching + CDC)

### Problem
At booking.com scale: ~300K QPS reads. Single Postgres ≈ 10-20K QPS max.

### Solution: Redis Cache + CDC

**Cache key:** `hotelId_roomTypeId_date → available_rooms`

**Cache sync via CDC (not write-through):**
- Debezium tails Postgres WAL
- Pushes inventory changes to Redis asynchronously
- DB is always source of truth; write path never depends on cache availability
- Small staleness window (milliseconds) — acceptable since stale reads are OK
- DB CHECK constraint catches any real overselling on write path

**Why not write-through:**
- If Redis update fails after DB commit → inconsistent
- Adds latency to every booking (extra Redis write before returning)
- CDC decouples read-path scaling from write-path correctness

---

## Deep Dive 3: Scaling Writes (Sharding)

### Problem
At booking.com scale: ~3000 TPS writes. Single Postgres handles ~5-10K TPS.

### Solution: Shard by hotel_id
- All queries (availability, reservation, booking) scoped to one hotel
- 16 shards → 3000/16 ≈ 190 TPS per shard — easily within capacity
- Per-row contention stays low: 36.5M rows across 5000 hotels × 20 types × 365 days

### User Booking Lookup Problem
Booking table sharded by hotel_id. "My Bookings" needs user_id lookup.
- **Simple:** scatter-gather across all shards (low-frequency query, latency OK)
- **Cleaner:** CDC → secondary User Booking Index keyed by user_id (eventually consistent)

---

## Deep Dive 4: Data Consistency Across Services

**Decision: shared database** between Listing and Booking services.

Why: reservation transaction atomically reads inventory + writes booking. Splitting into separate DBs would require 2PC or Saga pattern — enormous complexity for zero benefit at this scale.

When to split: only if services have genuinely different scaling/availability requirements. Can give Listing Service a read replica without splitting the write DB.

Interview line: *"Database-per-service is a guideline, not a law. When two tables need atomic transactions and the scale doesn't require separation, a shared database is simpler, correct, and easier to operate."*

---

## Additional Deep Dives (Not Yet Practiced — Queue for Review)

### Overbooking (10%)
Change atomic update: `total_reserved + N <= total_inventory * 1.10`
Change CHECK: `CHECK(total_reserved <= total_inventory * 1.10)`
Edge case: more guests arrive than rooms exist → hotel relocates guests (industry practice: "walking" the guest to a partner hotel + compensation).

### Idempotency / Double-Click Prevention
Use `reservation_id` (client-generated, globally unique) as PK in booking table. Second insert with same `reservation_id` hits unique constraint → rejected. No duplicate bookings even if client sends POST twice. [source: Hotel ch07]

### Pre-Population of Inventory Table
73M rows need to exist for the next 2 years. Daily cron job adds rows for the new furthest-out date as the calendar advances. Rows for past dates can be archived to cold storage (S3) to keep the working set small.

### Cancellation / Refund Flow
```
User calls DELETE /bookings/:bookingId
  → If PENDING: mark CANCELLED, reclaim inventory, cancel Stripe PaymentIntent
  → If CONFIRMED: mark REFUNDED, reclaim inventory, issue Stripe refund
  Both in one atomic transaction (status change + inventory reclaim).
```

---

## Cross-Area Links
- **Area 23 (Contention):** pessimistic vs OCC vs CHECK constraint spectrum
- **Area 25 (Scaling Writes):** sharding by hotel_id; contrast with Flash Sale's SKIP LOCKED
- **Area 29 (PostgreSQL):** CHECK constraints, advisory locks, transactions, WAL-based CDC
- **Area 15 (Redis):** inventory cache, CDC sync target
- **Area 11 (Payments):** Stripe webhook pattern, idempotency — reused directly
- **Area 22 (Real-time Updates):** not critical here (low contention) but polling for payment confirmation
- **Area 26 (CDC):** Debezium for cache sync + user booking index

---

## Key Interviewer Traps to Avoid
1. **Don't reach for sharding/caching at 3 TPS.** Match technique to actual scale.
2. **Don't separate DBs for microservice purity.** ACID across inventory + bookings matters more.
3. **Don't use pessimistic locking at low QPS.** OCC or CHECK constraint is simpler and sufficient.
4. **Don't forget the room-type distinction.** Hotels ≠ Ticketmaster. You reserve a type, not a specific seat.
5. **Don't skip the expiration mechanism.** Abandoned bookings leak inventory.
6. **Don't confuse atomic conditional update with OCC.** One step vs two steps. Different patterns.
