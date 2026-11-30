# Robinhood (Brokerage / Trading Platform) — Detailed Discussion Notes

## Session Context
- **Area:** 12 (Trading / Bidding / Exchange)
- **Problem:** Robinhood — Hello Interview guide
- **Mode:** COACHING — Concept-First (Deep Dive)
- **Source:** Robinhood Hello Interview guide, with cross-references to eBay HI (Area 12), Alex Xu V2 Ch13 (Stock Exchange), Payments (Area 11)

---

## Part 0: Priming Brief — Area 12 Cross-Problem Comparison

Before the deep-dive, we built a priming brief comparing all three Area 12 problems. The key differentiator is **your role relative to the exchange:**

| | Robinhood (Brokerage) | eBay (Auction) | Stock Exchange (V2 Ch13) |
|---|---|---|---|
| Role | Broker — proxies to exchange | Platform — runs the auction | IS the exchange — matches orders |
| Latency budget | <200ms | Seconds (auction timescales) | Microseconds |
| Dispatch shape | Sync gateway to external exchange | Kafka queue to bid service | In-memory matching on single server |
| Consistency domain | Order state machine vs external exchange | Bid ordering (OCC on maxBidPrice) | Deterministic sequencer, event sourcing |
| Real-time push | SSE for prices, potentially for order status | SSE for max bid | Not applicable (exchange-side) |

**Cross-area insight from eBay session:** "Queue vs sync dispatch — the decision is driven by the latency budget, not architectural preference."

---

## Step 1: Requirements

### Clarifying Questions (What to Ask the Interviewer)

**Session note — reasoning vs asking:** Initially reasoned to self about what the system does rather than turning thoughts into direct interviewer questions. Interview discipline: convert observations into scoping questions.

Key questions to ask:
- "Robinhood does a lot — crypto, options, portfolio analytics. Can I focus on real-time prices and order management?"
- "Are both market and limit orders in scope?"
- "Can I assume the exchange provides a synchronous order API and an async trade feed?"
- Explicitly propose below-the-line items: after-hours trading, ETFs/options/crypto, portfolio history, order book visibility, trading fees

### Financial Concepts (Taught)

**Market order:** Buy/sell at current price immediately. Specify symbol + shares only. Fast execution, no price control. Like walking into a store and paying the listed price.

**Limit order:** Buy/sell at a specified target price. Specify symbol + shares + target price. Order sits on exchange until price is hit. May never fill. May partially fill (3 of 10 shares matched). Like posting on classifieds: "I'll buy only at this price."

**Why this matters for design:** Different lifecycles. Market order = fire-and-forget. Limit order = long-lived state (pending, partially filled, cancelled). State machine must handle both.

### Exchange Interface (Given by Interviewer) [source: Robinhood HI]

1. **Synchronous Order API** — place/cancel orders → immediate response with externalOrderId. Does NOT return fill status — just acknowledgment.
2. **Asynchronous Trade Feed** — pushes every executed trade (symbol, price, shares, orderId). This is how you learn about fills.

**Session note — key confusion corrected:** Initially confused these two paths, thinking the sync API returns fill status. Corrected: sync API = "I've accepted your order." Fills arrive later via the async feed. Understanding this distinction shapes the entire order lifecycle design.

### Functional Requirements [source]

1. Users can see live stock prices
2. Users can manage orders (market/limit, **create and cancel**)
   - Implicitly: users can list their outstanding orders

Below the line: after-hours trading, ETFs/options/crypto, order book visibility, fees.

**Session note — missed second action:** Initially only listed "place order." Had to be prompted to identify "cancel" as the second core action. Cancel is critical for limit orders (user changes mind after hours of waiting). **Interview rule: always ask "what lifecycle actions exist beyond create?"**

### Non-Functional Requirements [source]

1. **High consistency for orders** — users must see accurate, up-to-date order state when trading
2. **Scale** — 20M DAU, ~5 trades/user/day, 1000s of symbols
3. **Low latency** — price updates and order placement under 200ms
4. **Minimize exchange connections** — exchange feeds/connections are expensive; proxy the exchange, don't expose it to every client

**Session note — missed NFR #4:** Initially didn't mention minimizing exchange connections. This is the NFR unique to the brokerage model — it shapes the entire architecture (why you have processors, NAT gateway, internal fan-out instead of direct client-to-exchange communication).

### Scale Estimation

**Session note — arithmetic error corrected:** Initially said 100M orders/day = "hundred orders per second." Correct: 100M ÷ 86,400 ≈ **1,150/sec**. Dropped a zero. Peak (10×) = ~11,500/sec.

```
Orders:       100M/day ÷ 86,400 ≈ 1,150/sec avg, ~11,500/sec peak
              → single Postgres handles this (10K–50K writes/sec capacity)
Symbols:      ~5,000 (NYSE ~2,800 + NASDAQ ~3,300)
SSE:          ~20M concurrent connections during market hours
              → ~200 Symbol Service servers @ 100K connections each
Price events: ~20-50 per user connection (small watchlist, not all 5K symbols)
              but fan-out: popular symbol tick → 100+ servers
Storage:      100M orders/day × ~200 bytes ≈ 20GB/day, ~7TB/year
```

**Session note — price update math corrected:** Initially calculated 5,000 updates/sec per connection (all 1000 symbols × 5 ticks). Wrong: users watch 5–15 symbols, not all of them. Real load: 20–50 events/sec per connection ≈ 5KB/sec — negligible. The interesting number is server-side fan-out, not per-connection bandwidth.

---

## Step 2: High-Level Design

### FR1: Live Stock Prices — Three-Layer Architecture

**Session note — initial design errors corrected:**
1. Proposed SQL query on every price tick to find subscribers → too slow for hot path (ms vs ns)
2. Proposed ZooKeeper for connection mapping → recurring anti-pattern (reaching for distributed tools before checking if problem is local)
3. Didn't separate who talks to the exchange from who serves users

**Corrected three-layer architecture:**

#### Layer 1: Symbol Price Processor (talks to exchange)
- 2–3 instances, active-passive for redundancy
- Maintains connection to exchange trade feed (expensive — keep fleet small)
- On each trade event: updates Symbol Cache + publishes to Redis Pub/Sub
- Throttle optimization: batch/deduplicate to publish latest price per 100ms per symbol

#### Layer 2: Redis Pub/Sub (distributes across servers)
- One channel per symbol (e.g., price:META)
- Processor publishes, subscribed Symbol Service servers consume
- Fire-and-forget — missed tick is harmless (next one overwrites)
- Self-regulating: servers subscribe only to channels their users need
- **Why not Kafka:** prices are ephemeral, durability is wasted overhead
- **Why not ZooKeeper:** ZooKeeper is coordination, not message routing. Designed for infrequent metadata writes, not thousands of price ticks/sec

#### Layer 3: Symbol Service + In-Memory HashMap (serves users)
- ~200 stateless servers holding SSE connections
- Each server maintains **in-memory HashMap: Symbol → Set<connection>** — not in DB, not in Redis, not in ZooKeeper
- **Why in-memory:** nanosecond lookup (vs ms for DB), locality (each server only tracks its own users), ephemerality (connections are transient — nothing to persist)
- On connect: read Symbol Cache for initial prices, add to map, subscribe to Redis channels if first watcher
- On price update: receive from Redis, fan out to local connections
- On disconnect: remove from map, unsubscribe from channel if last watcher

#### Symbol Cache (Redis KV)
- Key: symbol → Value: { priceInCents, lastUpdated }
- ~5,000 × 200B = ~1MB total
- Read by Symbol Service on new SSE connection for initial prices
- Updated by Symbol Price Processor on every tick

#### Recovery on Server Crash
- All SSE connections drop, in-memory HashMap lost (ephemeral — fine)
- Client's EventSource API auto-reconnects to any available server (round-robin, no consistent hashing needed)
- New server reads Symbol Cache for fresh prices, rebuilds HashMap, subscribes to channels
- User sees prices freeze briefly (~1–2s) then resume

**Session note — consistent hashing correction:** Proposed consistent hashing for SSE reconnection. Unnecessary: Symbol Service servers are stateless in the durable sense. HashMap is rebuilt on reconnect from client's subscription list. Only need sticky sessions for the duration of an active SSE connection, not across reconnects.

### FR2: Order Management — Sync Dispatch + State Machine

**Source's progression of solutions [source]:**
1. ❌ Direct to exchange from client — too many connections, no order tracking
2. ✓ Queue + dispatch service — absorbs spikes, but queue backlog violates <200ms SLA
3. ✓✓ **Order Dispatch Gateway (NAT)** — sync dispatch, predictable latency, minimized IPs

#### Order Create Flow [source]
1. Client → API Gateway → Order Service
2. **Write to Orders DB: status = pending** (record intent before external call)
3. Call exchange synchronously via NAT Gateway → get externalOrderId
4. Write to External Order Metadata KV: externalOrderId → (orderId, userId)
5. Update Orders DB: status = submitted, store externalOrderId
6. Respond to client: "Order submitted"
7. *Later (async):* Exchange fills → trade feed → Trade Processor → KV lookup → DB update to filled/partially_filled

**Session note — "waiting" model corrected:** Initially thought Order Service blocks waiting for fill status. Wrong: HTTP cycle completes at step 6. Fills arrive asynchronously at the Trade Processor via the trade feed. Order Service does NOT block. This is critical for limit orders that may take hours to fill.

#### Order Cancel Flow [source]
1. Client → DELETE /order/:id → Order Service
2. Update Orders DB: status = pending_cancel (record cancel intent first)
3. Call exchange cancel API via NAT Gateway
4. Three outcomes:
   - **4a Success:** Update to cancelled, respond to client
   - **4b Already filled:** Update to filled (race between fill and cancel), respond to client
   - **4c Exchange call fails:** Stay pending_cancel, respond "cancellation processing," cleanup job retries

#### Why pending_cancel Exists
Cannot jump straight to cancelled — haven't told the exchange yet. If you mark cancelled but exchange never gets the cancel, exchange may fill the order → user thinks they're out but they own shares. pending_cancel = "intent recorded, working on it."

#### Cleanup Job [source]
- Background process, runs every 30–60 seconds
- Scans for stuck orders: WHERE status IN ('pending', 'pending_cancel') AND updatedAt < now() - 30s
- For pending: query exchange via clientOrderId → resolve to submitted or failed
- For pending_cancel: check exchange → resolve to cancelled or filled
- Safety net for failures between intent-write and exchange-call
- Scatter-gathers across all shards — acceptable for background ops

#### The Pattern: Intent → External Call → Confirm → Cleanup
Same pattern as Payments (Area 11): PaymentIntent created → processing → succeeded/failed, with reconciliation job for ambiguous states. **Principle: when interacting with unreliable external system, bracket the call with local state transitions and use background cleanup as safety net.** [cross-link: Area 11]

### Core Entities [source]
- **User** — the trader (auth via JWT, no explicit table in this design)
- **Symbol** — stock ticker. Not a DB table — lives in Symbol Cache (Redis KV)
- **Order** — the main entity with 7-state lifecycle

### Order State Machine [source]
```
CREATE: pending → submitted → partially_filled → filled
        pending → failed (exchange rejects/timeout)

CANCEL: submitted → pending_cancel → cancelled
        pending_cancel → filled (race: exchange filled before cancel)
        pending_cancel → pending_cancel (exchange call fails → cleanup retries)
```

---

## Step 3: APIs and Data Model

### APIs [source]

```
GET /subscribe?symbols=META,AAPL,GOOG
→ Upgrades to SSE connection
→ Initial prices from Symbol Cache, then live stream

POST /order
Body: { position: "buy", symbol: "META", priceInCents: 52210, numShares: 10 }
→ Response: Order (status: pending → submitted)

DELETE /order/:id
→ Response: { ok: true }

GET /orders
→ Response: Order[] (paginated by userId — single-shard query)
```

userId comes from JWT in auth header — never from request body (security: client can manipulate body). [source]

### Data Model

**Orders DB (Postgres, partitioned by userId):**

| Column | Type | Notes |
|---|---|---|
| orderId | UUID | PK |
| userId | UUID | Partition key |
| externalOrderId | STRING | From exchange, after submission |
| symbol | STRING | "META" — natural identifier, no surrogate ID |
| numShares | INT | Requested |
| executedShares | INT | Filled so far (partial fills) |
| priceInCents | INT | **Integer cents, not float** — critical for financial math |
| position | ENUM | buy / sell |
| type | ENUM | market / limit |
| status | ENUM | 7 states |
| createdAt | TIMESTAMP | |
| updatedAt | TIMESTAMP | |

**Indexes:**
1. `(userId, createdAt DESC)` — list orders with cursor pagination
2. `(status, updatedAt)` — cleanup job scans for stuck orders

**Session note — priceInCents rationale:** Float $522.10 might store as 522.0999999... Multiplied by 10,000 shares = wrong total. Integer cents (52210) = exact. Every financial system uses integer arithmetic. An interviewer will notice floats for money.

**External Order Metadata KV (RocksDB):**
- Key: externalOrderId → Value: { orderId, userId }
- Enables Trade Processor to resolve trades without scatter-gather on Orders DB

**Symbol Cache (Redis KV):**
- Key: symbol → Value: { priceInCents, lastUpdated }

### Why Separate KV Store Instead of Secondary Index [taught]

**Session question:** "Can we not have a secondary index on externalOrderId?"

Orders DB is partitioned by userId — data physically split across shards.

- **Local secondary index:** Each shard indexes its own externalOrderIds. Trade Processor doesn't know which shard has ext_789 → scatter-gather every shard on every trade. 49 wasted queries for 50 shards.
- **Global secondary index:** Single cross-shard index. But this = centralized index that every write must update + every trade lookup hits = functionally identical to a KV store but coupled to DB internals.
- **Dedicated KV store:** Clean, independent, O(1) lookup. Two fast hops: KV → get userId → route to correct shard.

**General principle:** When table is partitioned by key A and you frequently look up by key B, three options: scatter-gather (slow), global secondary index (complexity), or dedicated reverse-lookup store (simple and fast). Same pattern in Tinder: profile store partitioned by userId, discovery needs location-based lookups → separate geospatial index. [cross-link: Area 18]

---

## Step 4: Technology Selection

| Component | Technology | Driving Requirement | Why Not the Alternative |
|---|---|---|---|
| Orders DB | Postgres (partitioned by userId) | ACID consistency for order state machine | Cassandra/Dynamo: eventual consistency default; overkill throughput. 11.5K peak is well within Postgres. |
| Symbol Cache | Redis (KV) | Sub-ms reads for initial prices on SSE subscribe | Postgres: unnecessary disk round-trip for ~1MB of data |
| External Order Metadata | RocksDB (or Redis) | Fast reverse-lookup on trade feed hot path | Postgres: would compete with user-facing order queries |
| Price fan-out | Redis Pub/Sub | Fire-and-forget broadcast, sub-ms delivery | Kafka: durability unnecessary for ephemeral price ticks |
| Price delivery | SSE (Server-Sent Events) | Unidirectional server→client push | WebSocket: bidirectional not needed; polling: too wasteful |
| Order dispatch | AWS NAT Gateway | Minimize exchange-visible IPs + sync for <200ms | Queue: adds unpredictable latency under load |
| Trade feed | Webhook / persistent connection | Receive all trade events with minimal latency | Small fleet (2–3), exchange connections expensive |

### Queue vs Sync Dispatch — The General Tradeoff [taught]

**Decision rule:** "Is the user waiting for this result right now, and what's my latency budget?"

- **User waiting + tight SLA → synchronous dispatch.** Handle spikes with over-provisioning.
  - Robinhood orders (<200ms), payment authorization (user watching spinner), real-time search
- **User not waiting or generous SLA → queue.** Handle spikes with backpressure.
  - eBay bids (auction timescale), web crawler URLs (no user waiting), ad click aggregation (windows), async payment processing

**NAT Gateway is orthogonal.** Queue vs sync = latency decision. NAT Gateway = IP management. These are two independent decisions. You could have queue + NAT (if latency budget allowed) or sync + NAT (Robinhood's choice). [cross-link: eBay notes]

---

## Step 5: Database Design — Queries and Indexes

### All Operations and Their Shard Behavior

| Operation | Query | Index Used | Shards Hit | Hot Path? |
|---|---|---|---|---|
| List user orders | `WHERE userId = ? ORDER BY createdAt DESC LIMIT 20` | (userId, createdAt DESC) | 1 | Yes |
| Create order | INSERT | PK + composite | 1 | Yes |
| Update to submitted | `WHERE orderId = ? AND userId = ? AND status = 'pending'` | PK | 1 | Yes |
| Fill from trade feed | KV lookup → `WHERE orderId = ? AND userId = ? AND status IN ('submitted','partially_filled')` | KV + PK | 1 | No (async) |
| Partial fill | `SET executedShares = executedShares + 5 WHERE ...` | PK | 1 | No (async) |
| Cancel (pending_cancel) | `WHERE orderId = ? AND userId = ? AND status IN ('submitted','partially_filled')` | PK | 1 | Yes |
| Cancel (confirm) | `WHERE orderId = ? AND userId = ? AND status = 'pending_cancel'` | PK | 1 | Yes |
| Cleanup scan | `WHERE status IN ('pending','pending_cancel') AND updatedAt < ?` | (status, updatedAt) | ALL | No (background) |

**Key principle:** Every user-facing operation is single-shard because it always includes userId. The only scatter-gather is the cleanup job (background, latency doesn't matter).

**Defensive status checks:** Every UPDATE includes `AND status = <expected>` to make operations idempotent. Same pattern as Ticketmaster (`WHERE status = 'RESERVED'`) and Hotel Reservation (`WHERE total_reserved < total_inventory`). [cross-link: Area 13]

**Cursor-based pagination:** `WHERE userId = ? AND createdAt < <cursor_timestamp> ORDER BY createdAt DESC LIMIT 20` — efficient regardless of page depth (composite index jumps to cursor position). Avoid OFFSET for deep pages.

**Atomic partial fill increment:** `SET executedShares = executedShares + 5` — Postgres serializes via row-level locking. No application-level lock needed.

### How Sharding Actually Works (Taught)

Three approaches:
1. **Application-level routing:** Service computes hash(userId) % N, opens connection to correct shard directly.
2. **Proxy layer (Citus/Vitess):** Application sends normal SQL with userId in WHERE. Proxy extracts partition key, routes to correct shard. Application is shard-unaware.
3. **Database-native partitioning:** Postgres PARTITION BY HASH(userId). Query planner routes internally.

**Consistent hashing** for shard assignment: prevents massive data migration when adding shards (only ~1/N keys move). Databases like Citus and DynamoDB handle this internally. [cross-link: V1 Ch04]

---

## Step 6: Scalability Planning

### The Bottleneck: Price Fan-out, Not Order Writes

The scaling bottleneck is **not** the order path (11.5K writes/sec = comfortable Postgres territory). The bottleneck is **price fan-out** — broadcasting updates to millions of concurrent SSE connections. This is a read/push scaling problem, not a write scaling problem.

Different shape from prior systems: Ticketmaster (Area 13) bottleneck = write contention on inventory. Gaming Leaderboard (Area 7) = write throughput to sorted set. Robinhood = writes easy, pushes hard.

### Component-by-Component Scaling

| Component | Normal (1×) | Peak (10×) | Strategy |
|---|---|---|---|
| Symbol Service (SSE) | 200 servers, 20M conns | 2,000 servers, 200M conns | Shard Redis Pub/Sub, throttle ticks, hierarchical fan-out |
| Symbol Price Processor | 2–3 instances | 2–3 (unchanged) | Active-passive; exchange connections = constraint |
| Redis Pub/Sub | 1 instance | Shard by symbol range | 500K–1M msgs/sec per instance |
| Orders DB | 1 Postgres + replicas | 4–8 shards by userId | All hot-path queries single-shard |
| Order Service | Auto-scaled fleet | 10× fleet | Stateless; scale at 50% CPU |
| Symbol Cache | 1 Redis | 1 + read replica | ~1MB total |
| Metadata KV | 1 RocksDB | 1–2 instances | TTL old entries |
| Trade Processor | 3–5 instances | 3–5 (unchanged) | Most trades not ours |
| NAT Gateway | 1 AWS-managed | Same | Auto-scales to 55K conns |
| Cleanup Job | 1 instance / 30–60s | Same | Scatter-gather OK for background |

### Fan-out Scaling Solutions at 10× [source + general]

1. **Shard Redis Pub/Sub by symbol** — split across multiple Redis instances
2. **Throttle updates** — batch/deduplicate to 100ms per symbol (5–10× reduction)
3. **Hierarchical fan-out** — Redis → 10 relay servers → 100 Symbol Service servers each (same pattern as YouTube Live / FB Live Comments for broadcast)

---

## Cross-Area Connections

| Concept | This Design | Other Areas |
|---|---|---|
| Intent → external call → confirm → cleanup | Order state machine with cleanup job | Area 11: Payments (PaymentIntent lifecycle, reconciliation) |
| SSE for server→client push | Price delivery to users | Area 12: eBay (max bid), Area 5: WhatsApp (presence), Area 13: Ticketmaster (seat status) |
| Redis Pub/Sub for fan-out | Price distribution across servers | Area 12: eBay (bid updates), Area 5: WhatsApp (presence), Area 18: Tinder (match notifications) |
| In-memory per-server mapping | Symbol → Set<connection> HashMap | Area 5: WhatsApp (connection map per server) |
| Separate reverse-lookup store | externalOrderId → (orderId, userId) KV | Area 18: Tinder (profile by userId, discovery by location → separate geospatial index) |
| Queue vs sync dispatch | Sync chosen (<200ms SLA) | Area 12: eBay (queue chosen, generous latency), V2 Ch13: Stock Exchange (single server, microseconds) |
| Defensive status checks in UPDATE | AND status = 'pending' for idempotency | Area 13: Ticketmaster (WHERE status='RESERVED'), Hotel (WHERE total_reserved < total_inventory) |
| Integer cents for money | priceInCents | Area 11: Payments (amount_in_cents throughout) |
| Reaching for heavy tools before checking | ZooKeeper proposed for connection mapping | Areas 5, 7, 2 (recurring anti-pattern in weak_areas.md) |

---

## Session Anti-Patterns Observed

| Anti-Pattern | What Happened | Correction |
|---|---|---|
| SQL on real-time hot path | Proposed DB query on every price tick to find subscribers | In-memory HashMap — ns lookup, not ms DB query |
| ZooKeeper for message routing | Proposed ZooKeeper to track which servers want which symbols | ZooKeeper = coordination, not message routing. Redis Pub/Sub is purpose-built for this. Recurring: flagged in Areas 5, 7, 2. |
| Consistent hashing for stateless reconnect | Proposed consistent hashing for SSE server recovery | Unnecessary — servers are stateless, HashMap rebuilt on reconnect. Round-robin + sticky sessions suffices. |
| Confusing sync and async exchange interfaces | Mixed up which interface returns fill status | Sync API = acknowledgment only. Fills arrive via async trade feed. |
| Missing lifecycle actions | Only listed "place order," missed "cancel" | Always ask: "what lifecycle actions exist beyond create?" |
| Arithmetic error | 100M/86400 = "hundred" per second | Should be ~1,150/sec. Dropped a zero. Double-check division in interviews. |
| "Waiting" model for fills | Thought Order Service blocks until fill | HTTP cycle completes at submission. Fills arrive asynchronously at Trade Processor. |

---

## Deferred / Queued for Future Sessions

1. **Live order updates to client** — how Trade Processor fill events propagate to user in real-time (second SSE or polling?) [source: listed as additional deep dive #3]
2. **Excess price updates** — handling stocks with extremely high tick rates overwhelming clients [source: additional deep dive #1]
3. **Order batching** — batching orders to exchange for efficiency [source: additional deep dive #2]
4. **Historical price/portfolio data** — time-series storage for charts [source: additional deep dive #4]
5. **Comparison deep-dive: Stock Exchange (V2 Ch13)** — matching engine, event sourcing, single-server architecture [from eBay session queue]
6. **Pressure-test: Trade Processor down during fills** — started as question but session ended before answering
