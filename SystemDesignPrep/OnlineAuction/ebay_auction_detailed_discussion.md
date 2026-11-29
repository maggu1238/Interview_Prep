# Online Auction (eBay) — Detailed Discussion Notes

## Session Context
- **Area:** 12 (Trading / Bidding / Exchange)
- **Problem:** Online Auction (eBay) — Hello Interview guide
- **Mode:** COACHING — Concept-First (eBay focus within the Robinhood / eBay / Stock Exchange comparison)
- **Source:** eBay Hello Interview guide, with cross-references to Robinhood HI, Alex Xu V2 Ch13 (Stock Exchange)

---

## Step 1: Requirements

### Functional Requirements

1. **Post an item for auction** — with a starting price and end date
2. **Place a bid** on an auction — accepted only if higher than current max bid
3. **View an auction** — including the current highest bid

Below the line: bid history, search/filter by category, sort by price.

**Session note — missed FR:** Initially focused only on bidding and viewing, missing the "create the entity" FR. Rule for interviews: always ask "what creates the thing that other FRs operate on?" before diving into the interesting parts.

### Non-Functional Requirements

1. **Strong consistency for bids** — simultaneous bids must be serialized; only the legitimately higher bid wins. Cost of getting this wrong: auction integrity (two users both think they're winning).
2. **Fault tolerance / durability** — no bid can be dropped. Cost: catastrophic trust loss ("you lost because we lost your bid").
3. **Real-time max bid display** — users watching an auction see the current highest bid updating live. Cost: users bid against stale numbers, get frustrated by unexpected rejections.
4. **Scale to 10M concurrent auctions** — shapes sharding, queue throughput, connection management.

**Session note — FR/NFR blending:** Initially mixed "no bid should be lost" (NFR: durability) and "reject bids below max" (business rule inside FR2) into the FR list. The key distinction: FRs describe *what users can do*, NFRs describe *system-level qualities*.

**Decision rule applied:** "What's the cost of getting each NFR wrong?" drove the prioritization — consistency protects auction integrity, durability protects trust, real-time protects UX.

### Scale Estimation

- 10M concurrent auctions × 100 bids/auction lifetime ÷ (7 days × 86,400 sec/day)
- = 1B bids ÷ ~600K seconds ≈ **~1,650 bids/sec average**
- Source uses 100K sec/day approximation → ~1,400 bids/sec [source: eBay HI]
- **Peak (10x):** ~15K bids/sec
- **Storage:** 520M auctions/year × (1KB auction + 50KB bids) ≈ 25TB/year [source: eBay HI]
- **Key insight:** 15K writes/sec is manageable — pushes past single Postgres but not into extreme territory. Compare: Stock Exchange is 215K peak QPS. [cross-link: Xu Ch13]

---

## Step 2: Core Entities, Data Model & API

### Core Entities

1. **User** — the actor (buyer or seller)
2. **Item** — name, description, images (reusable across auctions)
3. **Auction** — time-bound event on an item (startingPrice, endDate, maxBidPrice)
4. **Bid** — a user's bid on an auction (price, status, timestamp)

**Design decision — Item vs Auction separation:** An item can be relisted if unsold. Item details update independently of auction details. Embedding item fields on Auction works too — the key is explaining the reasoning. [source: eBay HI]

### Data Model

```
User
  - id, name, email, ...

Item
  - id, name, description, imageLinks[], ...

Auction
  - id
  - itemId        → references Item
  - creatorId     → references User
  - startingPrice
  - startDate
  - endDate
  - maxBidPrice   ← denormalized; serves as OCC version AND fast read cache

Bid
  - id
  - auctionId     → references Auction
  - userId        → references User
  - price
  - createdAt
  - status        → accepted | rejected
```

**Key design decisions:**
- `maxBidPrice` on Auction is denormalized — could compute from `MAX(bids.price)` but serves dual purpose: fast reads AND OCC version field. Monotonically increasing, so no ABA problem. [source: eBay HI]
- `maxBidPrice` initialized to `startingPrice` — first bid uses same comparison logic as all others. No special-casing.
- Bids stored with status even when rejected — never destroy historical data. Audit trail for disputes. [source: eBay HI]

### API

```
POST   /auctions                        → creates Auction + Item
Body:  { item: Item, startDate, endDate, startingPrice }
Returns: Auction & Item

POST   /auctions/:auctionId/bids        → places a bid
Body:  { price }
Headers: Authorization (JWT — userId extracted server-side)
Returns: Bid (with status: accepted | rejected)

GET    /auctions/:auctionId             → view auction + current max bid
Returns: Auction & Item
```

**Interview notes:**
- User identity from JWT header, never from request body (prevents manipulation)
- Bid scoped under auction in URL (RESTful nesting, not flat `/bid`)
- Bid response includes status immediately

---

## Step 3: High-Level Design — Fulfilling FRs

### FR1: Post an Auction (CRUD)

**Flow:** Client → API Gateway → Auction Service → Database

```sql
BEGIN;
INSERT INTO items (id, name, description, image_links)
VALUES (:id, :name, :description, :image_links) RETURNING id;

INSERT INTO auctions (id, item_id, creator_id, starting_price,
                      start_date, end_date, max_bid_price)
VALUES (:id, :item_id, :creator_id, :starting_price,
        :start_date, :end_date, :starting_price) RETURNING *;
COMMIT;
```

Both inserts in a single transaction to prevent orphaned items. This is straightforward CRUD — not the interesting part of the problem. [source: eBay HI]

### FR2: Place a Bid — Service Separation

**Decision:** Separate Bid Service from Auction Service.

**Why:** Auction creation traffic and bidding traffic have very different volume profiles (~100x more bids than auctions). Independent scaling. Different optimization profiles — Auction Service is read-heavy CRUD, Bid Service is write-heavy with contention logic. [source: eBay HI]

**Happy-path flow (before adding durability):**

1. Client → API Gateway → Bid Service
2. Bid Service reads `max_bid_price` from Auctions table
3. Compares incoming bid against it
4. If higher → insert bid with `status = accepted`, update `max_bid_price`
5. If lower → insert bid with `status = rejected`
6. Return bid with status

### FR3: View Auction

**Basic case:** `GET /auctions/:auctionId` → Auction Service → DB read → return.

Real-time updates discussed under NFR3 below.

---

## Step 4: Deep Dives — Fulfilling NFRs

### NFR1: Strong Consistency for Bids

#### The Race Condition

Two users bid simultaneously. Both read `max_bid_price = $10`. User A bids $100, User B bids $20. Without concurrency control, both see their bid > $10, both get accepted. Result: two "winning" bids, broken auction integrity. [source: eBay HI]

#### Approach 1 (Bad): Row-Lock All Bids

```sql
BEGIN;
SELECT * FROM bids WHERE auction_id = :id FOR UPDATE;
SELECT MAX(price) FROM bids WHERE auction_id = :id;
-- compare, insert
COMMIT;
```

**Two problems:**
1. **Correctness:** `SELECT ... FOR UPDATE` locks *existing* rows but doesn't block *inserts*. Two concurrent transactions both read the same max, both pass the check, both insert. The race condition isn't prevented. [source: eBay HI]
2. **Performance:** Locks every bid row for the auction. As bids accumulate into thousands, lock set grows, hold time increases. Violates both principles: lock as few rows as possible, release as fast as possible. [source: eBay HI]

#### Approach 2 (Considered): Redis Cache for Max Bid

Cache max bid in Redis. Atomic read-modify-write via Lua script. [source: eBay HI]

**Problem:** Creates a cross-system consistency issue. Redis doesn't participate in Postgres transactions. No clean way to make Redis + Postgres transactionally consistent. If you find yourself needing cross-system atomicity, restructure to keep everything in one system. [source: eBay HI]

#### Approach 3 (Great): OCC on maxBidPrice in Auctions Table

Store `maxBidPrice` on the Auction row itself. Use it as the OCC version.

```sql
-- Step 1: Read (no lock)
SELECT max_bid_price FROM auctions WHERE id = :auction_id;

-- Step 2: App compares incoming bid against max_bid_price

-- Step 3: Conditional update (atomic CAS)
UPDATE auctions
SET max_bid_price = :new_bid
WHERE id = :auction_id AND max_bid_price = :original_max_bid;

-- rows_affected = 0 → someone else bid in between → retry from Step 1
-- rows_affected = 1 → we won → insert bid record

INSERT INTO bids (id, auction_id, user_id, price, created_at, status)
VALUES (:id, :auction_id, :user_id, :price, NOW(), 'accepted');
```

**Why OCC over pessimistic locking here:**
- 15K bids/sec spread across 10M auctions → collision on any single auction is rare → low contention
- OCC lets the common case (no collision) fly through unblocked
- The rare collision pays a cheap retry cost (UPDATE affects 0 rows, no rollback needed)
- Under HIGH contention, OCC would cause cascading retries → pessimistic locking better there
- Same spectrum as Hotel Reservation (CHECK constraint at 3 TPS) vs Ticketmaster (Redis locks for hot seats) [cross-link: Area 13, Area 23]

**Why maxBidPrice works as OCC version:**
- Monotonically increasing → no ABA problem
- A dedicated version counter would also work and is the safer default if the value weren't monotonic [source: eBay HI]

**Pessimistic alternative (also valid):**

```sql
BEGIN;
SELECT max_bid_price FROM auctions WHERE id = :auction_id FOR UPDATE;  -- locks ONE row
-- compare
INSERT INTO bids (...) VALUES (...);
UPDATE auctions SET max_bid_price = :price WHERE id = :auction_id;
COMMIT;
```

Locks one row for a short duration. Correct but adds unnecessary blocking given the low contention profile.

---

### NFR2: Fault Tolerance / Durability — Kafka

**Problem:** If Bid Service crashes mid-processing or gets overwhelmed during a hot auction's final minutes, bids are lost.

**Solution:** Kafka between API Gateway and Bid Service.

**Flow:**
1. Client → API Gateway → Kafka producer (bid enqueued immediately)
2. Client gets "bid received" ack
3. Kafka → Bid Service (consumer) processes at its own pace
4. Bid Service runs OCC logic against DB

**Kafka configuration:**
- **Partition by auctionId** — ordering guarantee per auction. If two bids arrive for the same auction, processed in order (fairness: if same amount, first-in wins). [source: eBay HI]
- **`acks=all`** — replication before acknowledging. No bid lost even on broker crash.
- **Replay on failure** — if Bid Service crashes, consumer restarts from last committed offset.

**Why Kafka over Redis Streams:**

| Dimension | Kafka | Redis Streams |
|---|---|---|
| Durability | Disk-first, configurable replication | In-memory primary, async AOF/RDB — crash can lose recent writes |
| Throughput | Millions of msgs/sec | Good but not Kafka's league at scale |
| Retention | Configurable period, replay from any offset | Memory-expensive for long retention |

For "no bid can be dropped," Kafka's disk-first durability is the stronger guarantee. [general]

**One-line interview answer:** "Kafka for durability-critical message queuing, Redis for ephemeral real-time coordination like Pub/Sub." They serve different roles in this design. [general]

**Latency tradeoff:** Adding Kafka introduces 2–10ms latency. Bid isn't processed instantly, but "soon." Client shows "bid received, processing..." and SSE pushes the result. Acceptable for auctions (users watch over minutes/hours, not milliseconds).

**Cross-link — queue vs sync tradeoff:**
- eBay: latency budget generous → queue ✓
- Robinhood: <200ms SLA too tight for queue backlog → synchronous Order Dispatch Gateway [source: Robinhood HI]
- Stock Exchange: microsecond budget → everything on one server via mmap [source: Xu Ch13]
- **The decision is driven by the latency budget, not architectural preference.** [general]

---

### NFR3: Real-Time Max Bid Display — SSE + Redis Pub/Sub

#### Evolution of Approaches

**Polling (bad):** Client hits `GET /auctions/:id` every few seconds. Most requests return unchanged data. Slow for hot auctions. Wasteful. [source: eBay HI]

**Long polling (better):** Server holds request open until max bid changes or timeout. Improvement, but thundering-herd problem on reconnect, timeout gaps. [source: eBay HI]

**SSE (great):** Server-Sent Events — unidirectional persistent connection. Server pushes new max bid whenever it changes. Client-side implementation is trivial (`EventSource` API). [source: eBay HI]

**Why SSE over WebSocket:** Data flow is unidirectional (server → client only). SSE is lighter weight, runs over HTTP, auto-reconnects natively. WebSocket's bidirectional capability is unnecessary overhead here. [source: eBay HI]

#### Multi-Server Coordination Problem

With multiple SSE servers, a bid lands on Server A but watchers are connected to Servers B, C, D. Server A can't notify those users directly.

**Solution:** Redis Pub/Sub.

**Flow:**
1. Bid Service commits OCC update to DB
2. Bid Service publishes to Redis Pub/Sub channel (keyed by auctionId)
3. All SSE servers subscribed to that channel receive the update
4. Each server fans out to its locally connected clients watching that auction

**SSE connection distribution:** Load balancer distributes connections naturally (round-robin or least-connections). Each server tracks `auctionId → Set<client connections>` locally and subscribes to Redis channels for its active auctions. [source: eBay HI]

#### Atomicity of DB Write + Redis Publish

**Problem identified in session:** DB update and Redis publish should both succeed. But they can't be truly atomic — Redis doesn't participate in Postgres transactions.

**Rule applied:** "Write the unrecoverable store first, let the rebuildable one lag." [cross-link: Area 7 Gaming Leaderboard]

- DB succeeds, Redis publish fails → truth is safely stored, clients temporarily stale, next bid naturally corrects. Self-healing.
- Redis succeeds, DB fails → derived view reflects nonexistent data. Broken.

**So: DB first, then publish.** Temporary staleness, not data loss.

**When would you need something stronger?** Only when partial write is unrecoverable and harmful (money movement, match commitments) → transactional outbox + CDC. Here, a missed Pub/Sub message is cosmetic. [general]

**Outbox/CDC approach (if stronger guarantee needed):**
```sql
BEGIN;
  UPDATE auctions SET max_bid_price = :new_bid ...;
  INSERT INTO outbox (event_type, payload) VALUES ('bid_accepted', ...);
COMMIT;
-- CDC tails outbox → publishes to Redis Pub/Sub
```
Guarantees reliable delivery (if DB committed, event will be published) but still eventually consistent — tens to hundreds of ms delay. [general, cross-link: Area 10 Ad Click]

**Key insight for interviews:** Strong consistency for *bid correctness* lives entirely in the DB (OCC). The Redis/SSE layer is for *display freshness* — a separate concern that tolerates brief staleness. Don't conflate the two. [general]

---

### NFR4: Scaling to 10M Concurrent Auctions

#### Kafka
15K bids/sec at peak is modest for Kafka. A few dozen partitions keyed by auctionId provide sufficient parallelism. Not a bottleneck. [source: eBay HI]

#### Bid Service / Auction Service
Stateless. Horizontal auto-scaling based on CPU/memory. Trivially scalable. [source: eBay HI]

#### Database — The Real Bottleneck
15K writes/sec at peak pushes past a single Postgres instance (~5–10K writes/sec well-provisioned).

**Solution:** Shard by auctionId.

**Why this shard key works:** Every read and write for a single auction hits the same shard. Bid lookup, max bid update, bid insert — all co-located. No scatter-gather ever needed. [source: eBay HI]

**Storage:** 25TB/year is large but manageable on modern SSDs (100+ TB capacity). The pressing constraint is write QPS, not storage. Archival of completed auctions is a secondary optimization. [source: eBay HI]

#### SSE / Redis Pub/Sub

**Math correction from session:** 15K bids/sec is the TOTAL across all 10M auctions, not per-auction. Redis Pub/Sub handles 15K publishes/sec easily.

Fan-out is per-auction: a popular auction with 10K watchers across 10 servers → one Redis publish → 10 servers notified → each pushes to ~1K local clients. Total SSE connections system-wide may be tens of millions, but each individual bid update fans out only to watchers of that specific auction. [general]

**Batching optimization** (buffer updates, push every N seconds) is relevant for FB Live Comments-scale broadcasting (millions watching one stream) but unnecessary at eBay's per-auction scale. [cross-link: Area 5 FB Live Comments]

---

## Cross-Area Connections

| Concept | This Design | Other Areas |
|---|---|---|
| OCC vs pessimistic vs CHECK constraint | OCC on maxBidPrice (low contention) | Area 13: Ticketmaster (Redis locks, high contention), Hotel Reservation (CHECK, near-zero contention), Area 23 (Contention pattern) |
| Write unrecoverable store first | DB commit before Redis publish | Area 7: Gaming Leaderboard (MySQL before Redis ZADD), Area 11: Payments (ledger before notification) |
| Kafka for durability / ordering | Partition by auctionId, acks=all | Area 10: Ad Click Aggregation (Kafka for click durability), Area 14: Kafka deep dive |
| SSE + Redis Pub/Sub for real-time | Max bid push to auction watchers | Area 5: WhatsApp (Redis Pub/Sub for presence), Area 22: Real-time Updates pattern |
| Queue vs sync dispatch | Queue acceptable (generous latency budget) | Robinhood: sync gateway (<200ms SLA), Stock Exchange: mmap on one server (microsecond budget) |
| Event sourcing as alternative | Not needed here (CRUD + Kafka sufficient) | Area 11: Digital Wallet (event-sourced ledger), Stock Exchange (mmap event store for deterministic replay) |
| Service separation for independent scaling | Auction Service vs Bid Service | Area 11: Payments (Payment Service vs Wallet Service) |
| Shard by entity natural key | Shard by auctionId (all auction data co-located) | Area 11: Payments (shard by accountId), Area 25: Scaling Writes |

---

## Session Anti-Patterns Observed

| Anti-Pattern | What Happened | Correction |
|---|---|---|
| Missing "create the entity" FR | Jumped to bidding/viewing, forgot auction creation | Always ask: "what creates the thing other FRs operate on?" |
| FR/NFR blending | Mixed durability (NFR) and rejection logic (business rule) into FRs | FRs = what users do. NFRs = system qualities. Business rules live inside FRs. |
| Consistent hashing for bid routing | Proposed routing all bids for an auction to same server | Unnecessary — DB handles consistency via OCC. Stateless services don't need sticky routing. Would create hot-spots. |
| Math error on SSE fan-out | Calculated 15K × 10M updates/sec | 15K is TOTAL across all auctions, not per-auction |
| Vague on user identity | Asked how to get userId | Standard JWT extraction from auth header — don't spend interview time on this |

---

## Deferred / Queued for Future Sessions

1. **Dynamic auction end times** — extend auction if bid arrives near end (delayed task scheduler, Redis sorted set with timestamps) [source: eBay HI]
2. **Purchasing flow** — winner notification, payment integration, fallback to next-highest bidder [source: eBay HI]
3. **Bid history real-time** — same SSE/Pub/Sub pattern but streaming all bids, not just max [source: eBay HI]
4. **Comparison deep-dive: Robinhood** — broker vs exchange, sync dispatch, order state machine
5. **Comparison deep-dive: Stock Exchange** — matching engine, event sourcing, single-server architecture, Raft failover
