# Ticketmaster — Quick Revision Notes
**Area 13 | Booking / Reservation (High Contention) | Senior/Staff Level**

---

## One-Line Summary
Online ticket booking with per-seat contention under flash-sale load. Core challenge: non-fungible inventory + thundering herd + payment coordination.

---

## Requirements (Memorize These)

**FRs:** View events (+ seat map) · Search events · Book tickets
**NFRs:** Availability for read; Consistency for write (no double-booking) · 10M users / 1 event · Search < 500ms · 100:1 read:write
**Scale:** 50K–100K read QPS peak · 200–500 write QPS (with queue) · 20K–70K seats/event

---

## Entities: Event, Venue, Performer, Ticket, Booking, User
- Ticket = one row per physical seat (non-fungible)
- Booking = groups multiple tickets into one purchase/payment

---

## Hotel vs Ticketmaster (The Fungibility Split)
| | Hotel | Ticketmaster |
|---|---|---|
| Inventory | Fungible (any king room = any other) | Non-fungible (seat A5 ≠ B12) |
| Tracking | Counter: total_reserved / total_inventory | Per-row status: AVAIL → RESV → BOOKED |
| Concurrency | Atomic conditional UPDATE on counter | Redis lock per seat + conditional UPDATE |
| Why | Counter tells you "how many left" | Need to know *which* seats are taken |

---

## Ticket State Machine (3 States Only)
```
AVAILABLE → [select seat, Redis lock] → RESERVED
RESERVED  → [payment confirmed]       → BOOKED
RESERVED  → [TTL expires / cancel]    → AVAILABLE
BOOKED    → [refund]                  → AVAILABLE
```

---

## Booking Flow (The 10 Steps)

**Principle: cheap/reversible first, expensive/durable last.**

1. User selects seats → request hits Booking Service
2. Redis locks in **sorted order**: `SET lock:{ticketId} {bookingId} NX EX 600` — fail any → release all
3. Create Booking row: `status = PENDING`
4. DB transaction: `UPDATE tickets SET status='RESERVED', booking_id=? WHERE ticket_id IN (...) AND status='AVAILABLE'` — check affected rows
5. Return bookingId → redirect to checkout
6. Client → Stripe.js tokenizes card → backend creates PaymentIntent
7. Stripe processes → webhook to backend
8. Webhook: `UPDATE tickets SET status='BOOKED' WHERE booking_id=123 AND status='RESERVED'` — 0 rows = refund
9. Update Booking: `status = CONFIRMED`
10. Release Redis locks via **fenced Lua script** (only if value = our bookingId)

---

## TTL Race Condition
User 1 lock expires → User 2 grabs seat → User 1 webhook arrives.
**Fix:** `WHERE booking_id = 123` in the UPDATE. DB row now has booking_id=456 → 0 rows affected → auto-refund User 1.
**Principle:** Redis = fast gate, Postgres = final arbiter. Belt & suspenders.

---

## Fenced Lock Release
```lua
if redis.call("GET", key) == expected_value then
    return redis.call("DEL", key)
else return 0 end
```
Prevents deleting another user's lock after your TTL expired.

---

## Why NOT These Approaches

| Bad Approach | Why It Fails |
|---|---|
| OCC for booking | Error hits after payment → forced refund → bad UX |
| Long-running DB locks (SELECT FOR UPDATE held for 5 min) | Strains DB, risk of deadlock, doesn't scale |
| Cron to expire reservations | Lag between expiry and cleanup; cron failure = stuck tickets |
| Kafka for virtual queue | Can't do position lookup, selective removal, or peek |
| CDC to clean up Redis locks | Overkill — one DEL call in the webhook handler suffices |
| Elasticsearch for view path | View = point lookup by eventId, not text search; caching solves this |

---

## Read Scaling (50K–100K QPS)

**Split by change rate:**
- Static (event/venue/performer): Redis cache, long TTL (hours)
- Dynamic (seat statuses): Short TTL + **SSE push**

**SSE flow:** Booking Svc → PUBLISH to Redis Pub/Sub (`seatmap:{eventId}`) → Event Svc subscribes → pushes to clients via SSE

**Why Pub/Sub not Kafka?** Ephemeral fan-out, no durability needed. Missed update = slightly stale seat for seconds.

---

## Virtual Queue (The Staff-Level Differentiator)

**Why:** 10M users + 20K seats = even perfect real-time seat map is bad UX. Seats vanish faster than humans can click.
**Solution:** Control demand, don't just scale supply.

**Trigger:** Admin-enabled per event (not auto-detected — race condition if auto)

**Data structure:** Redis ZSET
- Key: `queue:{eventId}`, Member: userId, Score: join timestamp
- ZADD (join) · ZRANK (position) · ZRANGE (admit batch) · ZREM (remove)

**Admission:** Queue Manager loop every 5–10s:
1. `SCARD admitted:{eventId}` → current admitted count
2. gap = TARGET (1000) − current
3. ZRANGE front N → ZREM → SADD to admitted set with TTL
4. Push "you're in" via SSE

**Gate:** Booking Service checks `admitted:{eventId}` set before allowing reservation.

**Communication:** SSE to all queued users (not polling — server controls push frequency, not user)

---

## Search (< 500ms)

**Problem:** `LIKE '%Taylor%'` → full table scan (B-tree can't index leading wildcard)

**Solution progression:**
1. ~~LIKE~~ → table scan, seconds
2. Postgres GIN + tsvector → inverted index in DB, fast but no fuzzy, shares DB resources
3. **Elasticsearch + CDC** → inverted index, fuzzy search, relevance ranking, scales independently

**Inverted index intuition:** pre-compute "for every word → which events contain it." Lookup = O(1), intersect for multi-word queries.

**ES advantages:** fuzzy matching (typos), TF-IDF relevance, field boost weights, distributed sharding, built-in query cache

**Sync:** Postgres → CDC → Elasticsearch (correct CDC use: after DB write, sync to read-optimized store)

---

## Architecture Components Summary

| Component | Technology | Purpose |
|---|---|---|
| API Gateway | Standard | Auth, rate limit, routing |
| Event Service | Stateless | Serve event/venue/performer data |
| Search Service | Stateless | Full-text search proxy |
| Booking Service | Stateless | Reserve/confirm flow, Stripe integration |
| Queue Manager | Stateless | Batch admission loop for virtual queue |
| Event Cache | Redis | Long-TTL cache for static event data |
| Ticket Lock | Redis | SET NX EX — per-seat pessimistic hold |
| Virtual Queue | Redis ZSET | Fair ordering + admitted set gate |
| Pub/Sub | Redis | Ephemeral seat-change fan-out |
| Search Index | Elasticsearch | Inverted index, fuzzy, relevance |
| Primary DB | PostgreSQL | Source of truth, ACID, conditional UPDATEs |
| Payments | Stripe | PaymentIntent + webhook, PCI-compliant |
| CDN | CloudFront etc | Static assets, edge-cached search results |

---

## Numbers to Know
- Single Postgres: ~10K–30K simple reads/sec
- Single Redis: 100K+ ops/sec
- SSE connection: ~few KB memory per idle connection
- Single server: ~100K–500K idle SSE connections
- Redis ZSET ops: O(log N) for ZADD, ZRANK, ZREM; O(1) for ZCARD
- Ticket lock TTL: 10–15 minutes (generous to cover payment processing)

---

## Interview Strategy
- **Speed through:** entities, APIs, basic HLD (5 min)
- **Spend time on:** Redis lock booking flow + TTL race resolution, virtual queue (staff signal), search with Elasticsearch
- **Mention proactively:** the three-state machine, fenced lock release, demand shaping via queue, CDC for search sync
- **Connect to other areas:** Hotel Reservation (fungibility), Gaming Leaderboard (ZSET), Payments (Stripe webhooks), Ad Click (CDC vs stream aggregation)
