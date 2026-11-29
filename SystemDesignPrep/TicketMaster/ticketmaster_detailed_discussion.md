# Ticketmaster — Detailed Discussion Notes
**Area 13: Booking / Reservation (High Contention)**
**Mode: COACHING — Deep Dive**
**Date: October 2026**

---

## 1. Requirements

### Functional Requirements [source: Hello Interview]
**Above the line:**
1. Users should be able to **view events** (event details + interactive seat map)
2. Users should be able to **search for events** (keyword, artist, location, date, type)
3. Users should be able to **book tickets** (select seats → hold → pay → confirm)

**Below the line:**
- View booked events, admin flows, dynamic pricing

### Non-Functional Requirements [source: Hello Interview]
1. **Availability for search/view; Consistency for booking** (no double-booking)
2. **Handle extreme contention**: 10M users, one event (Taylor Swift scenario)
3. **Low-latency search**: < 500ms
4. **Read-heavy**: ~100:1 read-to-write ratio

### Scale Estimation [general]
- **Peak read QPS**: 50K–100K (10M users, event page, thundering herd)
- **Peak write QPS (with queue)**: 200–500 booking attempts (queue controls flow)
- **Peak write QPS (without queue)**: 50K+ simultaneous booking attempts
- **Tickets**: one row per seat × 20K–70K seats per event × millions of events = hundreds of millions of rows
- **Venue**: ~20K seats (arena) to ~70K (stadium)

---

## 2. Core Entities [source: Hello Interview]

1. **Event** — id, venueId, performerId, name, description, date, tickets[]
2. **Venue** — id, location, capacity, seatMap (JSON defining sections/rows/seats + rendering coordinates)
3. **Performer** — id, name, description
4. **Ticket** — id, eventId, seat (section/row/number), price, status, booking_id, userId
5. **Booking** — id, userId, ticketIds[], totalPrice, status
6. **User** — id, standard fields

**Key design decision:** Booking is a separate entity from Ticket because a user purchases multiple tickets in one transaction — the Booking groups them under a single payment status and order.

---

## 3. Hotel Reservation vs Ticketmaster — Why the Pattern Changes

### The Fungibility Distinction
- **Hotel rooms are fungible** — any king room satisfies a king-room request. A **counter** works: `total_reserved + 1 WHERE total_reserved < total_inventory`
- **Ticketmaster seats are non-fungible** — seat A5 ≠ seat B12. A counter can't tell you *which* seats are taken. Need **per-row state** with individual status tracking.

### Why OCC Is Wrong for Ticketmaster
With OCC, the error happens **after payment** — user fills out credit card, Stripe charges successfully, *then* the system discovers a version conflict and must issue a refund. This is:
- Bad UX (user thought they had tickets)
- Operationally expensive (refund processing)
- Trust-damaging

With a **pessimistic temporary hold** (Redis lock with TTL), the error happens **at selection time** — before any money moves. The user just sees "seat unavailable, pick another." Much cheaper failure.

**Wrong turn in session:** Initially blended OCC and pessimistic lock vocabulary, saying "OCC with distributed locks." These are opposite strategies — corrected to pure pessimistic temporary hold.

---

## 4. Ticket State Machine

### Three States (Minimal Set)
```
AVAILABLE → [user selects seat, Redis lock acquired] → RESERVED
RESERVED  → [Stripe webhook: payment confirmed]      → BOOKED
RESERVED  → [Redis TTL expires / user cancels]        → AVAILABLE
BOOKED    → [refund requested]                        → AVAILABLE
```

**Wrong turn in session:** Initially proposed CREATED → HELD → RESERVED → BOOKED (four states). Corrected: CREATED and AVAILABLE are the same thing — when an event is set up and ticket rows are inserted, they start as AVAILABLE. HELD and RESERVED are the same thing — no concrete difference between them. Three states is the minimal set.

---

## 5. The Complete Booking Flow (10 Steps)

### Operation Ordering Principle
**Do the cheap, reversible thing first. Do the expensive, durable thing last.** [general]

Redis locks are cheap to acquire and self-cleaning on failure (TTL). DB writes are durable and require explicit cleanup. So: Redis is the **gate**, Postgres is the **record of truth**.

### The Flow

1. **User selects seats A1–A4** → request hits Booking Service
2. **Acquire Redis locks in sorted order** (A1, A2, A3, A4) using `SET lock:{ticketId} {bookingId} NX EX 600`
   - Sorted order prevents deadlocks between concurrent multi-seat bookings
   - If any lock fails → release already-acquired locks → return error to user
   - Self-healing: if service crashes between locks, TTL auto-releases
3. **Create Booking row** in Postgres: `{booking_id: 123, status: PENDING}`
4. **Update Ticket rows in one transaction:**
   ```sql
   UPDATE tickets 
   SET status = 'RESERVED', booking_id = 123 
   WHERE ticket_id IN ('A1','A2','A3','A4') AND status = 'AVAILABLE'
   ```
   Check affected rows = 4. If not → rollback → release Redis locks → return error
5. **Return booking_id** to client → client redirects to checkout page
6. **Client tokenizes card via Stripe.js** → sends token + booking_id to backend → backend creates Stripe PaymentIntent (PCI-compliant: server never sees raw card numbers)
7. **Stripe processes payment** → sends webhook to backend
8. **Webhook handler confirms booking:**
   ```sql
   UPDATE tickets SET status = 'BOOKED' 
   WHERE booking_id = 123 AND status = 'RESERVED'
   ```
   Check affected rows = 4. If 0 → issue refund via Stripe
9. **Update Booking:** `status = 'CONFIRMED'`
10. **Release Redis locks** using fenced release (Lua script — only delete if value matches our bookingId)

### The Fenced Lock Release Pattern [general]
```lua
-- Lua script: delete only if we own the lock
if redis.call("GET", key) == expected_value then
    return redis.call("DEL", key)
else
    return 0
end
```
Why needed: if our TTL expired and another user acquired the lock, a blind `DEL` would delete *their* lock. The value stored in Redis (bookingId) acts as a **fence token** — we only release what's ours.

---

## 6. The TTL Race Condition

### Scenario
1. User 1 reserves seat A5 → Redis lock, DB: `booking_id=123, status=RESERVED`
2. Redis TTL expires
3. User 2 reserves seat A5 → new Redis lock, DB: `booking_id=456, status=RESERVED`
4. Stripe webhook for booking 123 arrives

### Why the Conditional UPDATE Catches It
```sql
UPDATE tickets SET status = 'BOOKED' 
WHERE ticket_id = 'A5' AND booking_id = 123
```
Since `booking_id` is now 456, this affects **zero rows**. Webhook handler detects 0 rows → issues refund to User 1.

### Belt and Suspenders Principle [general]
- **Redis lock** = optimistic fast path (prevents *most* conflicts cheaply)
- **Postgres conditional UPDATE** = pessimistic safety net (catches everything Redis misses)
- Two layers, each covering the other's failure mode

**Scenarios where Redis and Postgres disagree:**
1. TTL race (above)
2. Redis restart/crash — loses all keys, but Postgres still knows what's RESERVED

---

## 7. Deep Dive 1: Read Scaling

### The Core Problem
50K–100K read QPS on the event page during hot sales. Single Postgres: ~10K–30K reads/sec. [general]

### Split by Rate of Change

| Data Category | Changes How Often | Caching Strategy |
|---|---|---|
| Event name, date, description | Rarely (days) | Redis — long TTL (hours/days) |
| Performer name, bio | Rarely | Redis — long TTL |
| Venue location, seatMap structure | Rarely | Redis — long TTL |
| **Ticket statuses** | **Every second during hot sale** | **Short TTL + SSE push** |

### Why Caching Ticket Statuses Is Dangerous
If cached with a 30-second TTL: user sees seat A5 as available (stale cache), clicks it, gets immediate error because it was reserved 20 seconds ago. With 10M users, this happens constantly → terrible UX.

### Layered Solution

**Normal events:** Short-TTL cache (5–10s) for seat statuses. When user clicks a stale-available seat, the Redis lock attempt gives instant feedback. Mildly annoying but not catastrophic.

**Real-time updates via SSE:** [source: Hello Interview]
1. Client loads event page → gets full seat map from cache
2. Client opens SSE connection to Event Service
3. Booking Service publishes seat changes to **Redis Pub/Sub** (`seatmap:{eventId}`)
4. Event Service subscribes → pushes via SSE to all connected clients
5. Seat map updates in real-time in the browser

**Why Redis Pub/Sub, not Kafka?** Ephemeral fan-out — missed messages just mean a slightly stale seat for a few seconds, and the next update corrects it. No durability needed. [general]

**Mega events:** Virtual queue limits viewers to ~1,000 at a time → staleness problem disappears for the booking path.

---

## 8. Deep Dive 2: Virtual Waiting Queue

### The Insight [source: Hello Interview]
This is the **senior → staff differentiator**. The best engineering solution isn't always more infrastructure — sometimes it's controlling demand, not scaling supply.

With 10M users and 20K seats, even a perfectly real-time seat map is a bad experience. Seats disappear faster than humans can click.

### Trigger: Admin-Enabled, Not Auto-Detected [source: Hello Interview]
Auto-detection has a race condition: by the time you've counted enough requests to trigger the queue, thousands of users have already bypassed it. Admin pre-configuration means every user from the first request goes through the queue.

**Wrong turn in session:** Initially proposed auto-detecting load to dynamically enable the queue. Corrected: primary mechanism is pre-configured per event; auto-detection can be a safety net.

### Data Structure: Redis Sorted Set (ZSET)
**Key:** `queue:{eventId}`  
**Member:** userId/sessionId  
**Score:** join timestamp

**Wrong turn in session:** Initially reached for Kafka. Corrected: Kafka is an append-only log with consumer offsets — can't do position lookups (ZRANK), can't peek without consuming, can't remove from the middle. Redis ZSET gives ordered insertion, O(log N) position lookup, and range-based removal. Same structure used in Gaming Leaderboard (Area 7).

| Operation | Redis Command | Complexity |
|---|---|---|
| Join queue | `ZADD queue:{eventId} <timestamp> <userId>` | O(log N) |
| Get position | `ZRANK queue:{eventId} <userId>` | O(log N) |
| Admit front N | `ZRANGE queue:{eventId} 0 (N-1)` | O(N) |
| Remove user | `ZREM queue:{eventId} <userId>` | O(log N) |
| Queue length | `ZCARD queue:{eventId}` | O(1) |

### Admission Mechanism: Batch Timer (Not Event-Driven) [general]

Queue Manager service runs a loop every 5–10 seconds:
1. `SCARD admitted:{eventId}` → count currently admitted users
2. Compare against target capacity (e.g., 1,000)
3. If gap > 0: `ZRANGE` front N users, `ZREM` them, `SADD` to `admitted:{eventId}` with TTL
4. Push "you're in" via SSE to admitted users

**Why batch > event-driven:**
- Simpler — one loop replaces three event hooks
- Self-healing — if Queue Manager crashes and restarts, just checks count on next tick
- Tunable — adjust batch size/interval via config
- 5–10 second delay is invisible after minutes of waiting

### Communication: SSE (Not Polling)
- Each user in queue maintains an SSE connection
- Server pushes position updates periodically
- SSE puts push frequency control in the server's hands, not the user's
- 10M SSE connections × ~few KB each → 20–100 SSE servers (horizontally scalable)

### Admission Verification
`admitted:{eventId}` Redis Set contains session IDs of currently admitted users. Booking Service checks this set before allowing any reservation — if your session isn't admitted, you can't reserve. [source: Hello Interview]

### Full Queue Flow
```
User arrives → ZADD queue:{eventId} <timestamp> <userId>
            → SSE connection opened
            → periodic position pushes

Queue Manager (every 5s):
  → current = SCARD admitted:{eventId}
  → gap = TARGET_CAPACITY - current
  → if gap > 0:
      → next_users = ZRANGE queue:{eventId} 0 (gap-1)
      → ZREM them from queue
      → SADD to admitted:{eventId} with TTL
      → push "you're in" via SSE

User admitted → sees seat map → selects seats → booking flow
             → on complete/timeout: SREM from admitted:{eventId}

Idle admitted user → TTL on admitted entry expires → slot freed
```

---

## 9. Deep Dive 3: Search

### Why LIKE '%term%' Fails
`%` at the beginning means the match can start anywhere in the string → B-tree index can't help → **full table scan**. With millions of events, this breaks the 500ms SLA.

### The Inverted Index Concept [general]
Instead of "which events contain 'Taylor'?" (requires scanning all events), pre-compute the reverse: for every word, record which events contain it.

**Example:**
```
"taylor"  → [event_1, event_3]
"swift"   → [event_1, event_2]
```

Search "Taylor Swift":
1. Lookup "taylor" → [event_1, event_3]
2. Lookup "swift" → [event_1, event_2]
3. Intersect → [event_1]

Each lookup is O(1). No table scan.

### Three-Tier Progression [source: Hello Interview]

| Approach | Latency | Fuzzy | Scales Independently | Complexity |
|---|---|---|---|---|
| LIKE '%term%' | Seconds (scan) | No | No | None |
| Postgres GIN + tsvector | Low ms | No | No (shares DB) | Low |
| Elasticsearch + CDC | Low ms | Yes | Yes (separate cluster) | Medium |

### Why Elasticsearch > Postgres Full-Text [source: Hello Interview]
1. **Fuzzy matching** — handles typos ("Tayler Swft") via edit distance
2. **Relevance ranking** — TF-IDF scoring, name-match ranks higher than description-match
3. **Field-level boost weights** — different importance per field
4. **Operational scaling** — distributed cluster, shards inverted index across nodes
5. **Built-in query caching** — shard-level caches for filter results and aggregation responses

### CDC Pipeline [source: Hello Interview]
Postgres → CDC → Elasticsearch. Data written to Postgres first (source of truth), then asynchronously replicated to the read-optimized search index.

**Cross-area connection:** This is the correct use of CDC — after DB write, sync to a read store. Distinct from stream aggregation (e.g., Flink in Ad Click, Area 10) which processes events *before* any DB write.

### Additional Caching [source: Hello Interview]
- Elasticsearch built-in shard-level caches
- Redis cache for popular query results
- CDN edge caching for non-personalized results

---

## 10. Weak Areas & Wrong Turns Identified

1. **State machine vocabulary inconsistency** — used HELD/RESERVED/CONFIRMED interchangeably. In an interview, pick one set of names and stick with it.

2. **Blended OCC + pessimistic lock language** — said "OCC with distributed locks." These are opposite strategies. Corrected: pure pessimistic temporary hold via Redis.

3. **Reached for Kafka for the virtual queue** — recurring pattern of reaching for heavier tools before identifying the actual need. Redis ZSET maps perfectly to the queue operations; Kafka doesn't support position lookups or selective removal.

4. **Reached for Elasticsearch + CDC for read scaling** — confused the view path (point lookup by eventId) with the search path (full-text query). View scaling needs caching + SSE, not a search engine.

5. **Reached for CDC to clean up Redis locks** — a simple `DEL` call in the webhook handler suffices. CDC is a heavy mechanism for what's a one-line operation in application code.

6. **Fuzzy operation ordering** — wasn't initially clear about the sequence of Redis lock → Postgres write → Stripe. The principle: cheap/reversible first, expensive/durable last.

---

## 11. Cross-Area Connections

| Concept | Also Appears In | Note |
|---|---|---|
| Conditional UPDATE as safety net | Area 13: Hotel Reservation | `WHERE total_reserved < total_inventory` vs `WHERE booking_id = ? AND status = 'RESERVED'` — same pattern, different shapes due to fungibility |
| Redis ZSET for ordering | Area 7: Gaming Leaderboard | Same data structure, different use (ranking vs queue position) |
| CDC for search sync | Area 10: Ad Click Aggregation | CDC = after DB write; stream aggregation (Flink) = before DB write |
| TTL-based self-healing | Area 18: Tinder (session expiry) | Cheap reversible locks with automatic cleanup |
| Demand shaping (virtual queue) | Area 10: Kafka buffering writes | Same principle — absorb the spike, control the flow |
| Stripe webhook idempotency | Area 11: Payments | bookingId as idempotency key, check status before updating |
| Pessimistic vs optimistic concurrency | Area 13: Hotel (OCC), Flash Sale | Pick based on cost of late failure relative to payment |
| SSE for real-time push | Area 5: WhatsApp (WebSocket), Area 18: Tinder | Unidirectional (SSE) vs bidirectional (WebSocket) — SSE sufficient when server→client only |
