# System Design Knowledge Graph — Complete Mental Model

> **Purpose:** This document is a distilled reasoning engine for system design interviews.
> Drop it into any Claude project as knowledge. It captures decision frameworks, pattern
> catalogs, problem archetypes, and anti-pattern guards derived from 20+ coached deep-dives.
> It is NOT a summary of solutions — it is the machinery for *deriving* solutions to any
> problem, including ones not explicitly covered here.

---

## Part 1: Core Decision Frameworks

These are the branching points that recur in every system design. For any new problem,
run through these frameworks in order — they'll determine 80% of your architecture.

### 1.1 Consistency Posture — "What's the cost of a stale read?"

This is the single most important decision in any design. It determines your DB choice,
replication strategy, caching approach, and whether you need distributed transactions.

**The rule:** Consistency posture is determined by the cost of a stale read, not by
system size.

| Cost of stale read | Posture | Examples |
|---|---|---|
| **Money lost / legal violation** | Strong consistency (linearizable writes) | Payments, digital wallet (double-spend), stock exchange (order matching), auction final bid |
| **Bad UX but recoverable** | Session consistency or bounded staleness | Booking (double-book → refund), chat delivery (duplicate → dedup) |
| **Invisible to user** | Eventual consistency | Feed ranking, leaderboard position, view count, search index, crawler dedup |

**Decision flow:**
1. What happens if two users read stale data and both act on it?
2. If the answer involves money, inventory, or safety → strong.
3. If the answer is "user sees slightly outdated info" → eventual.
4. If the answer is "user gets a confusing experience we must fix" → bounded staleness.

**Cross-system examples:**
- Yelp search results 5 minutes stale → nobody notices → eventual, AP mode, read replicas
- Hotel room count stale by 1 → double-book → bad but refundable → CHECK constraint + retry
- Ticketmaster seat stale → sold twice → refund required → pessimistic lock before payment
- Wallet balance stale → double-spend → money gone → strong consistency, single-partition serialized reads
- Web crawler re-crawls a URL → wastes one HTTP request → eventual, fail-open bloom filter

### 1.2 Contention Spectrum — Picking the Right Concurrency Control

The contention level determines which tool to use. Ordered from lightest to heaviest:

```
Contention Level:  NONE ──────── LOW ──────── MODERATE ──────── HIGH ──────── EXTREME
                    │              │              │                │              │
Tool:            No locks    CHECK/atomic    OCC (version)    Pessimistic    Queue/admission
                              UPDATE                          lock (Redis)    control
                    │              │              │                │              │
Example:        Read path    Hotel rooms     eBay auction     Ticketmaster   Flash sale
                             (counter)       (bid price)      (seat lock)    (1000 items,
                                                                             10M users)
```

**Decision diagnostic:**
1. How many users compete for the *same row/resource* simultaneously?
   - 0-1 → no lock needed (reads, or writes to different rows)
   - 2-10 → CHECK constraint or atomic conditional UPDATE
   - 10-100 → OCC with version column (retry on conflict)
   - 100-1000 → pessimistic lock (Redis `SET NX EX`) before the expensive work
   - 1000+ → admission control (virtual queue, rate limiting) before even trying
2. What's the cost of a *late* failure (discovering conflict after payment)?
   - Cheap (retry is free) → OCC is fine
   - Expensive (refund, bad UX) → pessimistic lock to fail early, before money moves

**Fungible vs Non-fungible resources:**
- **Fungible** (hotel room types, inventory counts, wallet balance): use counters + CHECK constraints or atomic decrements. Any unit satisfies the request.
- **Non-fungible** (concert seats, auction items, specific assets): need per-row state machines with individual status tracking. User picks a *specific* item.

**The ordering principle for multi-step writes:**
Cheap/reversible operations first, expensive/durable operations last.
Example: Redis lock (cheap, auto-expires) → DB write (durable) → Stripe charge (expensive, requires refund to undo).

### 1.3 Storage Picker — Which Database for What

```
┌─────────────────────────────────────────────────────────────────┐
│                    STORAGE DECISION TREE                         │
│                                                                  │
│  Need transactions + joins + constraints?                        │
│  ├── YES → PostgreSQL                                            │
│  │   ├── Read-heavy, data fits one machine? → Read replicas      │
│  │   ├── Write-heavy or data too large? → Shard by entity key    │
│  │   └── Need full-text search? → CDC → Elasticsearch            │
│  │                                                               │
│  └── NO → What's the access pattern?                             │
│      ├── Key-value lookups, massive write throughput              │
│      │   → Cassandra / DynamoDB                                  │
│      │   (partition key = your most common query)                 │
│      │                                                           │
│      ├── Sorted sets, counters, ephemeral state, pub/sub         │
│      │   → Redis                                                 │
│      │   (single-threaded, Lua for atomicity, NOT durable alone) │
│      │                                                           │
│      ├── Time-series (known metrics, range queries)              │
│      │   → TSDB (InfluxDB, TimescaleDB)                          │
│      │   (fails at high cardinality or ranking)                  │
│      │                                                           │
│      ├── Full-text search, faceted queries, high cardinality     │
│      │   → Elasticsearch                                         │
│      │   (never the source of truth — always fed via CDC)        │
│      │                                                           │
│      └── Large binary objects (images, video, documents)         │
│          → S3 / Blob storage + presigned URLs                    │
│          (never through your API servers)                        │
└─────────────────────────────────────────────────────────────────┘
```

**Key discriminators learned across sessions:**
- PostgreSQL handles more than people think — a well-indexed single Postgres node does 10K QPS reads and thousands of TPS writes. Don't shard until math proves you need it.
- "Stored on disk" and "served from memory" are BOTH true — if the working set fits in the buffer pool (index < RAM), the DB already serves from RAM. External cache adds marginal value.
- Cassandra/DynamoDB: use when writes > 10K/sec or data > 1TB and you can model around partition keys. Compound partition keys + time bucketing for time-series-ish data.
- Redis: ephemeral state, caching, real-time structures (ZSET for leaderboards/queues, Pub/Sub for fan-out). NOT a source of truth alone — always backed by a durable store.
- Elasticsearch: always a derived view, never the primary store. Fed by CDC from the source of truth DB.

### 1.4 Messaging / Queue Picker

| Need | Tool | Why | Example |
|---|---|---|---|
| Durable ordered log, replay, multiple consumers | **Kafka** | Partitioned log, consumer groups, retention, exactly-once with Flink | Ad clicks, view counts, CDC relay, payment events |
| Delayed delivery, dead-letter, managed | **SQS** | Visibility timeout, DLQ, no ops burden | TTL expiration (booking timeout), background jobs |
| Ephemeral fan-out, millions of cheap channels | **Redis Pub/Sub** | Near-zero per-channel cost, fire-and-forget | Chat delivery, presence, live bid updates |
| Task queue with routing/priorities | **RabbitMQ** | Exchange routing, priority queues | Notification dispatch, email sending |

**Decision flow:**
1. Do multiple independent consumers need the same events? → Kafka (consumer groups give free fan-out)
2. Is ordering critical? → Kafka (partition-level ordering by key)
3. Is it fire-and-forget with no durability need? → Redis Pub/Sub
4. Need delayed/scheduled delivery? → SQS or Redis ZSET with timestamps
5. Single consumer, simple background work? → SQS (simplest ops)

**CDC vs Stream Processing — the critical discriminator:**
- **Raw events not yet in a DB** → Stream process BEFORE writing (Flink aggregates views/clicks, then writes summaries). Avoids 700K writes/sec to DB.
- **Changes already committed to a DB** → CDC AFTER the write (Debezium captures WAL, publishes to Kafka for downstream: search index, cache, analytics).

### 1.5 Real-Time Transport Picker

| Need | Tool | When |
|---|---|---|
| Bidirectional, persistent connection | **WebSocket** | Chat, collaborative editing, gaming |
| Server→client only, auto-reconnect | **SSE** | Live bid updates, queue position, notifications |
| Client-initiated, simple | **Long Polling** | Fallback when SSE/WS unavailable |

**Decision:** If the client only receives (doesn't send over the channel) → SSE. If bidirectional → WebSocket. If neither is worth the connection cost → polling with exponential backoff.

**Fan-out pattern for real-time:** Redis Pub/Sub channels bridge multiple app servers.
Server subscribes to channels for its connected users. Publisher doesn't need to know
which server holds the connection.

### 1.6 Spatial Index Picker

| Data characteristic | Tool | Why |
|---|---|---|
| Static points (businesses, POIs) | **Geohash** (B-tree on encoded string) | Prefix scan, easy SQL, 3×3 neighbor fix for boundaries |
| Moving points (drivers, users) | **Geohash** (single-column UPDATE) | No tree rebalance; one `UPDATE geohash = 'xyz'` per move |
| Density-adaptive nearest-K | **Quadtree** (in-memory) | Subdivides dense areas automatically; expand until K found |
| Polygon / shape queries | **R-tree** (PostGIS) | Handles arbitrary geometries, not just points |

**Always remember:**
- Cell size must match search radius (too small → misses, too large → too many candidates)
- Geohash boundary problem → 3×3 neighbor query + Haversine post-filter
- Push business-logic filters (category, rating, open/closed) INTO the query to tame density
- Spatial index = candidate generation (coarse). Post-filter = exact answer (precise, small set).

### 1.7 Scaling Decision Framework (The Four Questions)

For any "what breaks at 10×?" question, walk each component and ask:

1. **What resource does this component consume?** (CPU, Memory, Disk I/O, Network, Connections)
2. **Does load scale with USERS, DATA, or DENSITY?**
   - Users (linear) → add nodes (easy)
   - Data (accumulates over time) → retention, compaction, archival
   - Density (more items in same space) → architectural change needed
3. **Does horizontal scaling fix it?** Yes → add nodes. No → need architectural change (sharding strategy, precomputation, geo-partitioning).
4. **Failure mode: gradual or cliff?** Gradual (latency creeps) → time to react. Cliff (OOM, pool exhausted) → need headroom + alerts.

**Common scaling patterns:**
- Read volume (data small, QPS high) → read replicas, NOT sharding
- Write volume (10K+ writes/sec) → Cassandra/DynamoDB, partition by entity key
- Density (same query costs more in dense areas) → tighter spatial segmentation + filter pushdown
- Fan-out (1 write → N consumers) → cascading replication, CDN, batching
- Hot spot (skewed traffic) → cache hot region, suffix sharding (predictable), full replication (unpredictable virality)

---

## Part 2: Pattern Catalog

Each pattern listed with: what it solves, the systems that use it, and the key
gotcha to watch for.

### 2.1 Data Structures

| Pattern | Solves | Used In | Gotcha |
|---|---|---|---|
| **Bloom Filter** | Probabilistic membership test (is X in the set?) | Web crawler URL dedup, Tinder re-show prevention, News Aggregator content dedup, Confluence per-user exclusion | False positives accumulate → size for expected growth. Fail-open on shard loss. Rebuild from source of truth. |
| **Redis Sorted Set (ZSET)** | Real-time ranking, priority queues, sliding windows | Gaming leaderboard, Ticketmaster virtual queue, News feed per-user timeline, Rate limiter sliding window | Single-threaded Redis → one ZSET per shard. Not durable alone → back with DB. |
| **Count-Min Sketch / HyperLogLog** | Approximate counting at extreme scale | YouTube Top-K (approximate view counts), Ad click dedup | Over-estimates, never under-estimates. Valid for Top-K but not Bottom-K. |
| **Trie** | Prefix matching, autocomplete | Search autocomplete | Memory-intensive; precompute from logs periodically. |
| **Inverted Index** | Full-text search, token→document mapping | Elasticsearch (all search use cases), FB Post Search | Always a derived view fed by CDC. Never the source of truth. |

### 2.2 Messaging & Streaming

| Pattern | Solves | Used In | Gotcha |
|---|---|---|---|
| **Kafka partitioned log** | Durable ordered event stream, multiple consumers | Ad click aggregation, YouTube Top-K, payment events, CDC relay, digital wallet outbox | Partition by entity key (videoId, paymentId). `acks=all` + min-ISR for durability. Retention must exceed worst-case recovery time. |
| **Redis Pub/Sub** | Ephemeral fan-out, cheap per-channel | WhatsApp message delivery, eBay live bids, Tinder match notifications, Nearby Friends proximity | NOT durable — if no subscriber is listening, message is lost. Always pair with a durable backstop (Inbox table, DB). |
| **Flink stream processing** | Windowed aggregation with exactly-once | Ad click aggregation, YouTube Top-K counting | Checkpoint couples state + Kafka offset atomically. Recovery = rewind to checkpoint + replay. Without Flink, you hand-build windowing, watermarks, and checkpointing — and get it wrong. |
| **CDC (Change Data Capture)** | Propagate DB changes to derived stores | News Aggregator → Redis + ES, Hotel → cache, Ticketmaster → ES search, Payments → webhook/reconciliation | CDC = after-DB-write. Distinct from stream processing (before any DB write). Debezium on WAL → Kafka topic → N consumer groups. |
| **Transactional Outbox** | Reliable event publishing after DB commit | Digital wallet (shard→Kafka), Payments (intent→webhook) | Write event to outbox table in same DB transaction as the business write. Relay process (or CDC on outbox table) publishes to Kafka. Avoids dual-write inconsistency. |

### 2.3 Concurrency & Contention

| Pattern | Solves | Used In | Gotcha |
|---|---|---|---|
| **CHECK constraint / atomic conditional UPDATE** | Low-contention inventory control | Hotel reservation (`total_reserved < inventory`), rate limiter counters | Only works for fungible resources (counters). Can't tell you *which* item was taken. |
| **OCC (version column)** | Moderate contention, detect-and-retry | eBay auction (bid only if `version` matches), general CRUD | Failure is late — discovered after the work is done. Cheap if retry is cheap; expensive if payment already happened. |
| **Pessimistic lock (Redis SET NX EX)** | High contention, fail-fast before expensive work | Ticketmaster seat hold, Flash Sale item reservation | TTL must be generous enough for the payment flow. Race condition: lock expires before webhook → fenced release (Lua: delete only if value = my bookingId). DB is final arbiter, not Redis. |
| **Redis Lua atomicity** | Multi-step atomic operations within Redis | Web crawler politeness (read+compare+write), Tinder mutual match check, rate limiter sliding window | Only works when the entire critical section stays inside Redis. If the critical section involves an external call (Stripe, DB), you need a real lock. Diagnostic: "Does my critical section leave Redis?" No → Lua. Yes → lock. |
| **Virtual queue / admission control** | Extreme contention (10M users, 1000 items) | Ticketmaster (Redis ZSET queue), Flash Sale | Decouple arrival from processing. Queue absorbs the spike; processing happens at controlled rate. |
| **Deadlock-safe lock ordering** | Multiple locks needed atomically | Digital wallet (two-account transfer), Ticketmaster (multi-seat booking) | Always acquire locks in a deterministic order (ascending ID). Release in reverse order. |

### 2.4 Delivery & Reliability

| Pattern | Solves | Used In | Gotcha |
|---|---|---|---|
| **Idempotency keys** | Exactly-once semantics for retries | Payments (paymentIntentId), Digital Wallet (transferId), Tinder (match_id) | Store the idempotency key with the result. On retry, return stored result instead of re-executing. |
| **Write unrecoverable store first** | Ordering writes by recoverability | Gaming leaderboard (MySQL before Redis ZADD), eBay (DB before Redis publish), Payments (ledger before webhook) | If the durable write succeeds and the derived write fails, you can rebuild. If reversed, you can't. |
| **State machine** | Managing entity lifecycle with valid transitions | Ticketmaster booking (AVAILABLE→RESERVED→BOOKED), Payments (PENDING→AUTHORIZED→CAPTURED→SETTLED), Uber trip (REQUESTED→MATCHED→EN_ROUTE→COMPLETED) | Define valid transitions explicitly. Reject invalid ones. Each transition should be idempotent. Use `WHERE status = expected_status` in UPDATEs. |
| **Presigned URLs** | Keep large binaries off your API servers | WhatsApp media, YouTube upload, any file upload/download | Client uploads/downloads directly to/from S3. API server only generates the URL. Never route binary through your servers. |
| **Reconciliation** | Catching inconsistencies between systems | Payments (PSP vs card network settlement files), Ad clicks (streaming counts vs batch recount) | Scheduled batch job compares source-of-truth with derived/external systems. The safety net for every distributed system. |

### 2.5 Scaling & Caching

| Pattern | Solves | Used In | Gotcha |
|---|---|---|---|
| **Read replicas** | High read QPS, data fits one machine | Yelp (5K QPS, 4GB index), Hotel (300 QPS) | Replication lag = bounded staleness. Only for reads. Writes still go to primary. |
| **Shard by entity key** | Data too large or writes too high for one node | Payments (accountId), Chat (chatId), eBay (auctionId), Digital Wallet (shardId) | Co-locate related data. Cross-shard queries need scatter-gather. User-lookup after sharding needs CDC-fed secondary index or scatter-gather. |
| **Scatter-gather** | Query across shards | Leaderboard Top-K across shards, user booking lookup | Valid for bounded Top-K (merge K items from N shards). Invalid for unbounded global sort/rank. |
| **Precompute / materialize** | Avoid expensive real-time computation | News feed fan-out-on-write, Leaderboard ZSET, YouTube Top-K periodic flush | Trade write amplification for read speed. Only worth it when reads >> writes. |
| **CDN edge caching** | Absorb read volume close to users | YouTube streaming, Instagram media, Yelp static assets | Cache-Control headers. Invalidation is hard → use content-hash URLs for immutable assets. |
| **Two-level caching** | Different TTLs for different freshness needs | Web crawler (DNS local + cluster), CDN (edge + origin), API (local + Redis) | Inner cache = fast + small + short TTL. Outer cache = larger + longer TTL. |

---

## Part 3: Problem Archetypes

Instead of memorizing individual problems, classify any new problem into one of these
families. The family determines which frameworks and patterns to reach for.

### Archetype A: Real-Time Fan-Out
**Signature:** One event must reach many recipients quickly.
**Core tension:** Write amplification vs read latency.
**Examples:** News Feed, WhatsApp group, FB Live Comments, Notifications
**Key decisions:** Fan-out-on-write (precompute per-recipient, good for small fan-out) vs fan-out-on-read (assemble at read time, good for celebrities). Hybrid for most. Redis Pub/Sub or Kafka for cross-server delivery. Durable backstop (Inbox table) for guaranteed delivery.

### Archetype B: Streaming Aggregation
**Signature:** High-volume raw events → aggregated summaries.
**Core tension:** Exactly-once counting vs throughput.
**Examples:** Ad Click Aggregation, YouTube Top-K, Metrics/Datadog
**Key decisions:** Flink for windowed aggregation (not plain consumers — you need watermarks, late-event handling, checkpointing). Kafka as the durable input buffer. OLAP or Redis for aggregated output. Reconciliation batch job as safety net.

### Archetype C: Contended Resource Booking
**Signature:** Multiple users compete for limited inventory.
**Core tension:** Consistency (no oversell) vs availability (don't block everyone).
**Examples:** Hotel, Ticketmaster, Flash Sale, eBay Auction
**Key decisions:** Fungible → counter + CHECK. Non-fungible → per-row state machine. Match contention tool to actual contention level (§1.2). Cheap/reversible first principle. Payment webhook as the commit point.

### Archetype D: Money Movement
**Signature:** Funds transfer between accounts/systems.
**Core tension:** Exactly-once + auditability vs latency.
**Examples:** Payment System (Stripe), Digital Wallet, Robinhood settlement
**Key decisions:** Idempotency keys everywhere. State machine for payment lifecycle. Transactional outbox for reliable event publishing. Double-entry ledger for auditability. Reconciliation with external systems. Strong consistency — cost of stale read = money lost.

### Archetype E: Spatial / Proximity Query
**Signature:** Find things near a location.
**Core tension:** Spatial selectivity vs data density.
**Examples:** Yelp, Tinder, Uber, Nearby Friends, Google Maps
**Key decisions:** Geohash for point queries (§1.6). Push business-logic filters into the query. Buffer pool awareness (small index in RAM = fast without cache). Moving vs static points determines index choice. Geo-partitioning for multi-region.

### Archetype F: Search & Discovery
**Signature:** Find content by text, facets, or relevance.
**Core tension:** Index freshness vs query latency.
**Examples:** FB Post Search, News Aggregator, Autocomplete, Ticketmaster event search
**Key decisions:** Elasticsearch as derived view (never source of truth). CDC pipeline to keep index fresh. Ranking model (recency, relevance, personalization). Trie for prefix matching (autocomplete).

### Archetype G: Durable Background Processing
**Signature:** Work that happens asynchronously, must complete reliably.
**Core tension:** Throughput vs exactly-once completion.
**Examples:** Web Crawler, Job Scheduler, Video Transcoding, Notification Dispatch
**Key decisions:** Queue + worker pattern. Idempotent workers. Cron + queue separation (schedule decides what, queue decides when/how-many). Bounded queries (partition-key-scoped scans, never full table scans). Politeness/rate limiting for external calls.

### Archetype H: Real-Time Collaboration
**Signature:** Multiple users editing the same document simultaneously.
**Core tension:** Consistency vs responsiveness.
**Examples:** Google Docs, collaborative whiteboards
**Key decisions:** OT or CRDT for conflict resolution. WebSocket for real-time sync. Event sourcing for undo/replay.

---

## Part 4: Anti-Pattern Guards

These are traps that have been identified across sessions. Before finalizing any
design decision, run through these checks.

### Guard 1: "Name the bottleneck before picking the tool"
**The trap:** Hearing "scale" and immediately reaching for caching, sharding, Kafka, or
Elasticsearch without identifying what's actually breaking.
**The fix:** For any proposed tool, state: "The bottleneck is [X resource] on [Y component]
at [Z QPS/volume]. [Tool] addresses this because [reason]." If you can't fill in the
blanks, you don't yet know if the tool helps.

### Guard 2: "Does the critical section leave Redis?"
**The trap:** Using distributed locks (Redlock, ZooKeeper) for operations that stay entirely
inside Redis, or using Redis Lua for operations that require external calls.
**The fix:** If the entire read-compare-write stays in Redis → Lua script (atomic, no lock).
If the critical section includes a DB write, Stripe call, or external API → real lock needed.

### Guard 3: "Don't reinvent crash recovery"
**The trap:** Building custom WAL parsing, backfill scripts, audit tables for failure recovery
when the database handles it natively.
**The fix:** Committed writes survive via WAL replay. Uncommitted transactions roll back
automatically. Clients retry. The DB engine has been doing this for decades. Only build
custom recovery for *cross-system* inconsistencies (reconciliation).

### Guard 4: "Reads don't contend"
**The trap:** Saying "contention" or "serialization" when discussing read-heavy hot spots.
**The fix:** Reads don't take locks on each other. The problem with read hot spots is
volume (CPU, connection exhaustion), not locking. Fix with caching to absorb volume,
replicas to spread load — not queuing or serialization.

### Guard 5: "Buffer pool before cache"
**The trap:** Proposing an external cache (Redis) before checking whether the dataset fits
in the database's buffer pool.
**The fix:** Calculate: index size vs available RAM. If index fits in RAM (e.g., 4GB index
in 64GB server), the DB already serves reads from memory. External cache adds marginal
value and operational complexity. Add cache only when math proves the DB can't handle the QPS.

### Guard 6: "Scatter-gather has limits"
**The trap:** Proposing scatter-gather for global ranking or unbounded sorted queries.
**The fix:** Scatter-gather works for bounded Top-K (merge K items from N shards). It does
NOT work for "give me the global rank of item X" or "sort all items globally" — those
require every shard to participate with potentially all their data. For global rank, you
need a different architecture (precomputed, centralized, or approximate).

### Guard 7: "CDC after, stream before"
**The trap:** Confusing CDC with stream processing, or proposing CDC for raw event streams.
**The fix:** CDC captures changes AFTER a DB write (Debezium on WAL → Kafka). Stream
processing aggregates BEFORE any DB write (Flink on raw event stream). If your data starts
as a raw event stream (views, clicks), stream-process it first. If it starts as a DB
change, use CDC to propagate it.

### Guard 8: "Cost of the race, not existence of the race"
**The trap:** Proposing locks or complex coordination for every possible race condition.
**The fix:** Ask: "What happens if the race occurs?" If the cost is trivial (crawler
re-fetches one URL, leaderboard is 1 second stale), the race is harmless — don't pay for
coordination. Only invest in preventing races whose cost is high (double-spend, oversell,
data corruption).

### Guard 9: "One downstream → direct enqueue; N downstream → CDC + Kafka"
**The trap:** Using CDC + Kafka for a single consumer, or direct enqueue when multiple
independent consumers need the same events.
**The fix:** Single consumer of DB changes → SQS or direct call (simpler). Multiple
independent consumers → CDC to Kafka topic → consumer groups (each gets every event, no
coordination).

### Guard 10: "Vocabulary precision matters"
**The trap:** Using imprecise terms under pressure ("consistent" when you mean "guaranteed
delivery", "UPDATE" when you mean "INSERT", "top-10 fast because QPS is low" when it's
"because of the index").
**The fix:** An interviewer probes imprecise words. "Consistent" triggers a CAP discussion.
"UPDATE" for a new entity sounds like you don't know the difference. Practice stating the
precise term: guaranteed delivery, INSERT, O(log N) ZRANGEBYSCORE.

---

## Part 5: The Interview Spine

Every system design interview follows this structure. Spend time proportionally.

1. **Clarification questions** (2 min) — scope the problem. Key questions: users? scale?
   real-time? consistency needs? what's above/below the line?
2. **Functional requirements** (2 min) — what can users DO? Always ask: "what creates
   the entity that other FRs operate on?"
3. **Non-functional requirements** (2 min) — availability, consistency (use §1.1),
   latency, scale, durability.
4. **Back-of-envelope estimation** (3 min) — QPS (read + write), storage, bandwidth.
   This determines whether you need sharding, caching, streaming, etc.
5. **Core entities / data model** (3 min) — tables, partition keys, indexes. The schema
   should make the most common query efficient.
6. **API design** (2 min) — endpoints for each FR. RESTful. Include pagination.
7. **High-level design** (10 min) — draw the architecture. Walk the write path and read
   path separately. Use the storage picker (§1.3), messaging picker (§1.4), and
   contention spectrum (§1.2) to justify each choice.
8. **Bottleneck identification** (5 min) — use the scaling framework (§1.7). Walk each
   component. Which breaks first? What's the fix?
9. **Deep dives** (10 min) — interviewer picks 1-2 areas. Common: failure handling,
   consistency edge cases, scaling a specific component, real-time delivery.

**At every step:** show your work with calculations. "The index is 4GB, RAM is 64GB,
so it fits in the buffer pool" beats "we can cache it."

---

## Part 6: Cross-Problem Connection Map

These are the bridges between problems. When you design system X, you can say
"this is the same pattern as Y, but here the parameter differs."

### Bridge: Write ordering
Gaming Leaderboard (MySQL → Redis ZADD) = eBay (DB → Redis publish) = Payments (ledger → webhook).
**Rule:** Write the unrecoverable store first. Derived stores can be rebuilt.

### Bridge: Contention spectrum across booking systems
Hotel (CHECK constraint, ~3 TPS) → eBay (OCC, ~15K bids/event) → Ticketmaster (pessimistic lock, 10M users/event) → Flash Sale (admission control, extreme).
**Same lifecycle** (browse → reserve → pay → confirm), **different contention tools**.

### Bridge: Redis Pub/Sub as delivery layer
WhatsApp (per-user channels, chat delivery) = eBay (per-auction channels, bid updates) = Nearby Friends (proximity events) = Tinder (match notifications).
**Always paired with a durable backstop.** Pub/Sub is best-effort.

### Bridge: Kafka as the spine
Ad Click (raw clicks → Flink → aggregates) = YouTube Top-K (raw views → Flink → counts) = Payments (outbox → Kafka → webhook/reconciliation) = News Aggregator (CDC → Kafka → Redis + ES).
**Same tool, different roles:** input buffer, event bus, outbox relay, CDC transport.

### Bridge: State machines
Ticketmaster booking (AVAIL→RESERVED→BOOKED) ≈ Payments (PENDING→AUTH→CAPTURED→SETTLED) ≈ Uber trip (REQUESTED→MATCHED→EN_ROUTE→COMPLETED) ≈ eBay auction (OPEN→CLOSING→CLOSED).
**Same pattern:** explicit states, valid transitions, `WHERE status = expected`.

### Bridge: Spatial index across location systems
Yelp (geohash, static businesses) → Tinder (geohash, moving users, bloom dedup) → Uber (geohash + quadtree, driver matching) → Nearby Friends (geohash, frequent updates, pub/sub events).
**Same spatial foundation**, progressively adding: movement, matching, real-time.

### Bridge: Precompute vs compute-on-read
News Feed (fan-out-on-write, precompute per user) = Leaderboard (Redis ZSET maintained in real time) = YouTube Top-K (Flink pre-aggregates).
**Opposite:** Yelp search (compute-on-read, because query is location-dependent and can't be precomputed).
**Rule:** Precompute when the query parameters are known in advance. Compute-on-read when they depend on the requester's context (location, time, personalization).

### Bridge: Reconciliation everywhere
Payments (PSP vs settlement file) = Ad Click (streaming count vs batch recount) = Digital Wallet (sum of events vs cached balance).
**Every distributed system needs a reconciliation layer.** It's the safety net that catches what exactly-once mechanisms miss.

---

## Part 7: How to Use This Document

### For revision
1. Pick any system from the mind map.
2. Classify it into an archetype (Part 3).
3. Run through the relevant decision frameworks (Part 1).
4. Check which patterns it uses (Part 2).
5. Walk the cross-problem bridges (Part 6) — "what's the same pattern used differently?"
6. Run the anti-pattern guards (Part 4) on your design.

### For a new, unseen problem
1. Clarify requirements → identify consistency posture (§1.1).
2. Estimate scale → identify if you need streaming, sharding, caching.
3. Classify into archetype(s) — most problems are a blend of 2-3.
4. Pull the relevant patterns from each archetype.
5. Use the decision frameworks to pick specific tools.
6. Check anti-pattern guards before finalizing.
7. Walk the interview spine (Part 5).

### For coaching a mock
Give this document as context. It enables the coach to:
- Ask probing questions grounded in the frameworks
- Check if the candidate names bottlenecks before tools
- Verify vocabulary precision
- Test cross-system reasoning ("how is this different from X?")
- Score against the anti-pattern guards

---

## Part 8: Infrastructure Internals — "How Does the Tool Itself Work?"

The application-level designs in Parts 1-7 treat tools like Redis, Kafka, and consistent
hashing as black boxes. This section opens those boxes. When an interviewer asks "you said
use Kafka — what happens if a broker goes down?", the answer comes from here. These are
also standalone interview problems in their own right.

### 8.1 Distributed Cache (Design Redis) [source: HI Distributed Cache + general]

**What it is:** An in-memory key-value store distributed across multiple nodes. Each node
holds a hash table (O(1) lookups) + a doubly-linked list (LRU eviction tracking). Every
get/set/delete is O(1).

**Core data structure — LRU cache on each node:**
Hash table maps key → Node. Doubly-linked list tracks access order. On access, move node
to head. On capacity overflow, evict from tail. TTL tracked per entry; a background
"janitor" process periodically scans from the LRU end and removes expired entries
(lazy deletion on read + periodic active cleanup).

**Scaling to 1TB / 100K req/sec:**
Single node ≈ 24GB usable RAM, ≈ 20K req/sec. So: 1024GB / 24GB ≈ 43 nodes for storage,
100K / 20K = 5 nodes for throughput. Storage dominates → ≈50 nodes. This is the same
estimation pattern as every application-level design.

**Sharding — consistent hashing:**
Naive `hash(key) % N` remaps almost all keys when N changes. Consistent hashing arranges
nodes on a ring; each key maps to the next clockwise node. Adding/removing a node remaps
only the keys in that segment. Virtual nodes (multiple positions per physical node)
smooth out load imbalance.

**Replication — three options, same tradeoff axis as every DB choice:**

| Approach | Mechanism | Tradeoff |
|---|---|---|
| Synchronous | Write to all replicas, wait for all ACKs | Strong consistency, but write latency = slowest replica. Any down replica blocks all writes. |
| Asynchronous (Redis default) | Write to primary, ACK immediately, propagate async | Low write latency, high availability. Replicas may serve stale data. Primary failure can lose recent writes. |
| Peer-to-peer (Dynamo-style) | Any node accepts writes, gossip propagates | No SPOF, maximum availability. Needs conflict resolution (vector clocks / LWW). Most complex. |

For a cache (eventual consistency acceptable), async replication is the standard choice.
Redis specifically uses async replication with optional `WAIT` for semi-synchronous behavior.

**Hot key handling:**
- Hot reads: copies of hot keys with random suffixes (`key#1`, `key#2`, `key#3`) distributed
  across nodes. Client randomly picks a suffix → load spreads. Same pattern as the
  predictable-hotness suffix sharding in Ad Click / Social Feed.
- Hot writes: write batching (buffer 50-100ms, apply as single update) or suffix sharding
  (split counter into N sub-keys, sum on read). Trade-off: read complexity increases.

**Performance at scale:** Connection pooling (avoid TCP handshake per request), request
batching (pipeline multiple commands in one round-trip), consistent hashing on the client
side (no central router needed → one fewer network hop).

**When this appears as an interview question:** It's part low-level design (the LRU
cache implementation) and part system design (the distribution, replication, sharding).
Senior candidates should breeze through LRU and spend time on the distributed concerns.

**Cross-links:** Every application design that uses Redis as a cache or ephemeral store
(Yelp, Ticketmaster, Leaderboard, News Feed, Tinder) benefits from knowing these internals
when the interviewer probes "what if that Redis node goes down?"

---

### 8.2 Key-Value Store (Dynamo / Cassandra internals) [general]

**What it is:** A distributed, partition-tolerant key-value store optimized for high write
throughput and availability. Used when you pick Cassandra or DynamoDB in application designs.

**Core architecture:**
- **Partitioning:** Consistent hashing ring. Each node owns a range of the hash space.
  Data placed on N consecutive nodes (replication factor N, typically 3).
- **Write path:** Client → coordinator node (any node) → write to commit log (sequential,
  fast) → write to memtable (in-memory sorted structure) → ACK to client. Periodically
  flush memtable to SSTable on disk (immutable sorted file). Background compaction merges
  SSTables.
- **Read path:** Check memtable → check bloom filter per SSTable (skip if definitely not
  there) → read SSTable → merge results. Bloom filters are critical — without them, every
  read would scan all SSTables.

**Consistency model — tunable quorums:**
- Write quorum W: how many replicas must ACK before write succeeds
- Read quorum R: how many replicas must respond before read succeeds
- If W + R > N: strong consistency (at least one overlapping replica)
- Common: N=3, W=1, R=1 (fastest, eventual consistency) or N=3, W=2, R=2 (strong)
- Our application designs mostly use W=1, R=1 (Cassandra for chat writes, Tinder swipes,
  crawler metadata) because the cost of a stale read is low.

**Conflict resolution:**
- Last-Write-Wins (LWW) with timestamps — simplest, some data loss on concurrent writes
- Vector clocks — track causal ordering, detect conflicts, let application resolve
- CRDTs — conflict-free data types that merge automatically (counters, sets)

**Failure detection:** Gossip protocol — each node periodically exchanges heartbeats with
random peers. If a node misses heartbeats for a threshold period, it's marked as suspected
down. Phi-accrual failure detector adjusts the threshold based on observed heartbeat
intervals.

**Key internal concepts to know:**
- **Hinted handoff:** When a replica is down, the coordinator stores the write as a "hint"
  and delivers it when the replica recovers. Prevents data loss during transient failures.
- **Anti-entropy (Merkle trees):** Periodic background process compares hash trees between
  replicas to find and repair inconsistencies. The safety net for missed hinted handoffs.
- **Read repair:** On a read, if replicas return different versions, the coordinator sends
  the latest version back to stale replicas. Piggybacks consistency repair on normal reads.

**When this appears as an interview question:** The interviewer often wants to see the
tradeoff between consistency and availability, and your understanding of quorum math.
The write path (commit log → memtable → SSTable → compaction) is the other key topic.

**Cross-links:** Every application design that uses Cassandra (WhatsApp writes, Tinder
swipes, Web Crawler metadata) or DynamoDB (Social Feed posts) is backed by these internals.

---

### 8.3 Consistent Hashing [general]

**The problem:** With `hash(key) % N`, adding one node remaps ~100% of keys. For a cache,
this means a near-total cache miss storm. For a database, it means massive data migration.

**The solution:** Map both nodes and keys onto a circular hash space (0 to 2^32). Each key
is assigned to the first node found clockwise from its position on the ring.

**Virtual nodes:** Each physical node gets multiple positions (100-200) on the ring.
Benefits: even load distribution (a node with 150 virtual nodes owns 150 small segments
rather than one large one), graceful scaling (adding a node redistributes small slices
from many existing nodes rather than a large chunk from one).

**What happens on node add/remove:**
- Add: new node takes over a portion of the ring from its clockwise neighbor. Only keys
  in that segment move. With virtual nodes, segments are small and spread across many nodes.
- Remove: the removed node's segments are absorbed by clockwise neighbors. Again, only
  those keys move.
- Fraction of keys remapped: ~1/N (where N = number of nodes). Contrast with modulo: ~100%.

**Bounded-load variant:** Standard consistent hashing can still create imbalance. The
bounded-load variant (Google, 2017) caps each node at (1 + ε) × average load, redirecting
overflow to the next node clockwise. Guarantees no node exceeds the cap.

**Where it appears in application designs:**
- Distributed cache: shard key → node mapping (§8.1)
- WhatsApp: user → chat server assignment (before we chose Redis Pub/Sub)
- Web crawler: URL → worker assignment (before we chose URL-hash partitioning)
- Any sharded database: partition key → shard mapping

---

### 8.4 Unique ID Generator [general]

**The problem:** Generate globally unique, roughly time-ordered IDs at high throughput
across distributed nodes without coordination.

**Options and tradeoffs:**

| Approach | Ordering | Throughput | Coordination | Tradeoff |
|---|---|---|---|---|
| UUID (v4) | Random, no order | Unlimited (local) | None | 128-bit, not sortable, bad for B-tree indexes (random inserts) |
| Database auto-increment | Strictly ordered | Limited by DB | Single point | Simple, but SPOF and throughput ceiling |
| Database with range allocation | Roughly ordered within ranges | High | Periodic (get next range) | Each server pre-allocates a range (e.g., 1-1000, 1001-2000). Fast locally, needs coordinator for ranges. |
| Snowflake (Twitter) | Roughly time-ordered | Very high (local) | Clock only | 64-bit: timestamp (41 bits) + machine ID (10 bits) + sequence (12 bits). 4096 IDs/ms/machine. |
| ULID | Lexicographically sortable | Very high (local) | Clock only | 128-bit: 48-bit timestamp + 80-bit random. Sortable in string form. Good for Cassandra/DynamoDB. |

**Snowflake deep mechanics:**
- 41-bit timestamp → ~69 years from epoch
- 10-bit machine ID → 1024 machines
- 12-bit sequence → 4096 IDs per millisecond per machine
- Clock skew risk: if system clock goes backward, IDs could collide. Solutions: wait until
  clock catches up, or use logical clock.

**When this matters in application designs:** Any entity with an ID (messages in WhatsApp,
posts in Social Feed, payments, bookings) needs an ID strategy. Snowflake/ULID gives you
sortability (time-range queries become range scans on the primary key) while UUID doesn't.
Cassandra-based designs especially benefit from ULID (sort key = time ordering for free).

---

### 8.5 URL Shortener [general]

**What it is:** Map long URLs to short keys, redirect on access. Classic estimation +
storage + caching interview problem.

**Core design:**
- **Encoding:** Generate a unique ID (Snowflake/counter), base62-encode it. 7 characters
  of base62 → 62^7 ≈ 3.5 trillion possible URLs.
- **Storage:** Simple key-value: `short_code → {long_url, created_at, user_id, expiry}`.
  Write-once, read-many. Perfect for a heavily cached KV store.
- **Read path:** client → CDN/cache (hit? redirect) → DB lookup → cache fill → redirect.
  Read-heavy (100:1 ratio typical) → cache absorbs most reads.
- **Write path:** client → generate ID → base62 encode → store in DB → return short URL.

**Estimation exercise (classic):**
- 100M URLs/day → ~1200 writes/sec. Trivial for a single DB.
- Read: 100:1 → 120K reads/sec. Needs caching (Redis) + CDN.
- Storage: 100M/day × 365 × 5 years × 500 bytes ≈ 90 TB. Eventually needs sharding.
- Short URL length: 100M/day × 365 × 5 = 182B URLs → need ceil(log62(182B)) = 7 chars.

**Deep dives:** Hash collision handling (check-and-retry or use unique counter),
analytics (store click events in a separate analytics store, not the redirect path),
custom aliases (reserve namespace, check uniqueness), expiration (TTL + background cleanup).

**Cross-links:** The read-heavy caching pattern is the same as Yelp (small data, high QPS
→ cache + replicas). The ID generation connects to §8.4. The estimation exercise is a
good warm-up for any interview.

---

### 8.6 S3 / Object Storage [general]

**What it is:** Store and retrieve arbitrarily large binary objects (files, images, videos)
by key. Separates metadata (small, queryable) from data (large, opaque).

**Two-service architecture:**
- **Metadata service:** Stores object metadata (name, size, ACLs, version, location
  pointers). Backed by a strongly consistent database (needs transactions for versioning).
  This is a standard sharded KV/relational store.
- **Data service:** Stores actual bytes. Objects split into chunks (e.g., 64MB). Chunks
  replicated across data nodes (typically 3 copies or erasure coding).

**Write path:**
1. Client calls metadata service: "I want to upload object X"
2. Metadata service allocates chunk locations, returns presigned upload URLs
3. Client uploads chunks directly to data nodes (not through metadata service)
4. Data nodes replicate chunks to peers
5. Client confirms upload complete → metadata service commits the object record

**Read path:**
1. Client calls metadata service: "Give me object X"
2. Metadata service returns chunk locations
3. Client downloads chunks directly from data nodes (or CDN edge if cached)

**Durability — replication vs erasure coding:**
- **Replication (3 copies):** Simple, fast reads (any copy serves). 3× storage overhead.
- **Erasure coding (e.g., Reed-Solomon 6+3):** Split data into 6 data chunks + 3 parity
  chunks. Can survive loss of any 3 chunks. 1.5× storage overhead (vs 3×). Slower reads
  (need to assemble from multiple chunks). Used for cold/archival data.

**Consistency model:** Strong consistency for metadata (you must see the latest version).
Eventual consistency for data propagation across replicas (a brief window where a just-
written chunk hasn't replicated to all copies yet, but metadata points to the primary copy).

**Garbage collection:** Deleted objects aren't immediately removed. A background GC
process marks objects for deletion, waits for a grace period (in case of concurrent reads),
then reclaims storage. Same lazy-cleanup pattern as the LRU janitor in §8.1.

**Cross-links:** Every design that uses "presigned URLs to S3" (WhatsApp media, YouTube
upload, Web Crawler HTML storage) is backed by this architecture. Understanding the
metadata/data split explains why presigned URLs bypass your API servers — the client talks
directly to the data service.

---

### 8.7 Distributed Message Queue (Design Kafka) [general]

**What it is:** A durable, ordered, partitioned log that decouples producers from consumers.
Used as the event backbone in Ad Click, YouTube Top-K, Payments, CDC relay, and more.

**Core abstractions:**
- **Topic:** A named stream of events (e.g., `ad-clicks`, `payment-events`)
- **Partition:** A topic is split into N partitions. Each partition is an ordered,
  append-only log. Ordering is guaranteed within a partition, not across partitions.
- **Producer:** Writes events to a topic. Chooses partition by key (hash) or round-robin.
  Partitioning by entity key (videoId, paymentId) guarantees all events for one entity
  are ordered.
- **Consumer group:** A set of consumers that divide partitions among themselves. Each
  partition is assigned to exactly one consumer in the group. Multiple groups each see
  every event independently (the fan-out mechanism).
- **Offset:** Each event has a sequential offset within its partition. Consumers track
  their offset (committed after processing). On restart, resume from last committed offset.

**Write path (producer):**
1. Producer sends event to partition leader broker
2. Leader appends to local log
3. Follower replicas pull from leader (or leader pushes, depending on config)
4. With `acks=all`: leader waits for all in-sync replicas (ISR) to ACK before confirming
   to producer. With `acks=1`: leader confirms immediately after local write.
5. `min.insync.replicas` setting prevents writes if too few replicas are alive.

**Durability guarantee:** `acks=all` + `min.insync.replicas=2` + `replication.factor=3`
means at least 2 of 3 brokers have the event before the producer gets confirmation. If the
leader dies, a follower with the latest data is elected leader. No data loss as long as
at least `min.insync.replicas` brokers survive.

**Consumer failure and rebalancing:**
When a consumer dies, its partitions are reassigned to other consumers in the group
(rebalancing). The new consumer starts from the last committed offset for those partitions.
Events between the last commit and the crash may be reprocessed → consumers must be
idempotent. This is why idempotency keys appear in every design that consumes from Kafka.

**Retention:** Events are retained for a configurable period (7 days default) regardless
of whether they've been consumed. This is what makes Kafka a "replayable log" — Flink
crash recovery works by rewinding to a checkpoint offset and replaying. If Flink is down
longer than retention, those events are lost (the durability floor concept from YouTube
Top-K).

**When this appears as an interview question:** The interviewer wants to see partition-level
ordering, the consumer group model, the durability guarantees (`acks`, ISR, replication),
and failure handling (consumer rebalancing, leader election). The key insight: Kafka is a
log, not a queue — events aren't deleted after consumption.

**Cross-links:** Every design that uses Kafka (Ad Click, YouTube Top-K, Payments outbox,
CDC relay, News Aggregator, Digital Wallet) relies on these internals. The consumer group
model explains why CDC + Kafka gives "free fan-out to N independent consumers."

---

### 8.8 Google Drive (File Sync) [general]

**What it is:** Sync files across devices with conflict detection, chunked transfer,
deduplication, and versioning. Distinct from Google Docs (real-time collaborative editing
via OT/CRDT) — this is about the file sync protocol.

**Core architecture:**
- **Block server:** Splits files into chunks (typically 4MB), deduplicates by content hash
  (SHA-256). Only changed chunks are uploaded on file edit (delta sync). Chunks stored in
  blob storage (§8.6).
- **Metadata service:** Tracks file tree (folders, names, permissions), file→chunk mappings,
  version history. Backed by a relational DB with strong consistency.
- **Notification service:** Pushes sync events to other devices. Long polling for mobile
  (saves battery), WebSocket for desktop (lower latency).

**Upload flow (file edit):**
1. Client detects file change (OS file watcher)
2. Client chunks the file, computes content hash per chunk
3. Client asks metadata service: "which chunks do you already have?" (dedup check)
4. Client uploads only new/changed chunks to block server
5. Metadata service updates file version, records new chunk list
6. Notification service pushes "file X changed" to other devices

**Download flow (sync to another device):**
1. Device receives notification "file X changed"
2. Device fetches new metadata (which chunks changed)
3. Device downloads only changed chunks
4. Device reassembles file locally

**Conflict handling:**
- If two devices edit the same file offline, both upload their versions
- Metadata service detects the conflict (two edits to the same version)
- Resolution: save both versions (e.g., "file (conflict copy)"), let user resolve
- Not the same as Google Docs OT/CRDT — file sync uses whole-file or chunk-level
  versioning, not character-level merging

**Key optimizations:**
- **Delta sync:** Only upload changed chunks, not entire file. For a 1GB file with one
  changed paragraph, upload ~4MB instead of 1GB.
- **Content-addressed storage:** Chunks keyed by SHA-256 hash. Two users uploading the
  same file → same chunks → stored once. Same pattern as Web Crawler content dedup.
- **Compression:** Chunks compressed before upload (gzip/LZ4). Same as crawler storage.

**Cross-links:** The content-hash dedup is the same pattern as Web Crawler (§8.6, content
addressing). The notification service uses the same transport picker logic (§1.5) —
WebSocket for desktop, long polling for mobile. The metadata/data split mirrors S3 (§8.6).

---

### 8.9 How to Use Part 8

These infrastructure internals serve three purposes:

**1. Defend your tool choices.** When you say "I'd use Redis here" and the interviewer
asks "what happens if that Redis node crashes?", you can explain: async replication means
the replica may have slightly stale data, it gets promoted to primary, clients retry
failed commands. The data in the commit log is safe; only in-flight writes to the crashed
primary may be lost. For a cache, this is acceptable — the backing DB is the source of truth.

**2. Answer infrastructure-as-the-problem questions.** "Design a distributed cache",
"Design a key-value store", "Design a URL shortener" are all standalone interview problems.
The internals here are the core of those designs.

**3. Deepen your estimation intuition.** Knowing that a single Redis node handles ~20K
req/sec and stores ~24GB helps you estimate node counts. Knowing that Kafka partitions
give per-partition ordering helps you pick the right partition key. Knowing that Snowflake
generates 4096 IDs/ms/machine tells you whether ID generation is a bottleneck.
