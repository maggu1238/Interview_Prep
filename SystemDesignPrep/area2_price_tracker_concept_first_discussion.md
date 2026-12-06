# Area 2: Web Crawler & Scraping — Concept-First Discussion Notes

**Area:** 2 (Web Crawler & Scraping)
**Mode:** COACHING · CONCEPT-FIRST (all three problems compared)
**Problems:** Generic Web Crawler, Price Tracker (CamelCamelCamel), News Aggregator (Google News)
**Source:** Hello Interview PDFs (all three) + Alex Xu V1 Ch8 + prior session vetted brief + general knowledge
**Session date:** 2026-12-06

---

## 1. The One Shared Pattern

All three problems are **distributed data-collection loops with a politeness governor**. The engine shape is identical: discover targets → dedup → enqueue with priority → fetch (respecting rate limits) → parse/extract → store → trigger downstream work → schedule re-fetch. Everything hard is a variant of two universal sub-problems:
- **(a) Not doing the same work twice** (URL dedup, content dedup, near-dup detection)
- **(b) Not overwhelming any source** (politeness, DNS, anti-scraping)

The shared engine diverges on three axes: frontier shape (open vs bounded), what you extract (HTML blobs vs scalar price vs article metadata), and re-crawl driver (adaptive churn vs user-interest priority vs tiered freshness).

---

## 2. Requirements Comparison — The Three Divergent NFR Profiles

### Generic Crawler
- **Write-dominant, no user-facing read path.** It's infrastructure, not a product.
- Hard NFRs: throughput (10K–400K pages/sec), politeness (≤1 req/sec/domain), storage at PB scale.
- No latency SLA, no end-user API. Downstream reads from `crawled-pages` Kafka topic.
- Architecture weight: **100% write path.**

### Price Tracker (CamelCamelCamel)
- **Two-sided system**: write-side collection engine + read-side serving engine.
- Write side: constrained by hostile source (Amazon ~1 req/sec/IP, anti-scraping). The NFR isn't "how fast can we crawl" but "how smartly can we allocate limited crawl budget."
- Read side: price history queries <500ms, notifications <1 hour from price change.
- Scale: 500M Amazon products, 1M Chrome extension users, eventual consistency acceptable.
- Architecture weight: **~50% write, ~30% read/serving, ~20% notification.**

### News Aggregator (Google News)
- **Extreme read:write ratio (10,000:1).** Write QPS ~1/sec, read QPS ~10K steady, millions during spike.
- Write path is trivially simple. All architectural effort on the read path.
- Feed latency <200ms, freshness within minutes (RSS) or seconds (webhooks).
- Scale: 100M DAU, spikes to 500M during breaking news.
- Architecture weight: **~15% write, ~85% read/serving.**

### Key Insight
The same crawl engine upstream, but completely different downstream architectures — driven by the NFR profile. An interviewer giving "design a price tracker" who watches you spend 25 minutes on the crawl engine without touching the notification pipeline or TimescaleDB will ding you on prioritization.

---

## 3. Data Collection — The Hardest Problem in Price Tracker

### The Scale Arithmetic That Forces a Different Approach
Amazon has no pricing API. Only way to get prices: load the product page and parse the HTML. Rate limit: ~1 req/sec/IP. With 500M products, a single IP takes 15+ years for one full pass. Even 1,000 IPs need 5+ days per pass. [source: Price Tracking PDF §Deep Dive 1]

Three evolutionary solutions:

### Solution 1: Naive Crawling (Bad) [source]
Traditional crawler: seed URLs → extract product links → recursively crawl. Treats Amazon like any other website. Fails because of scale arithmetic above.

### Solution 2: Prioritized Crawling (Good) [source]
Product popularity follows Pareto distribution. Tier crawling by user interest: high-interest (hourly), mid (daily), low (weekly). Priority scoring based on subscription count, search frequency, successful notification clicks. Dramatically improves coverage where it matters. Limitation: coverage gaps for new/trending products without established user interest signals.

### Solution 3: Chrome Extension + Selective Crawling (Great — Staff-Level Insight) [source]
The Chrome extension's 1M users are a **distributed data-collection network**. When users browse Amazon with the extension, it reads the price from the already-loaded page DOM, packages `{amazon_id, price, product_url}`, and POSTs to the Price Update Service. From Amazon's perspective, nothing unusual happened — a real human loaded a real page for their own shopping. No additional request to Amazon, no rate limit hit.

**Two-channel collection model:**
- **Channel A (passive, free):** Chrome extension → covers popular products with high freshness, zero crawl cost
- **Channel B (active, scheduled):** Server-side crawler → covers long tail + verification crawls for suspicious extension reports

Both channels converge at the Price Update Service, which owns validation logic.

### Key Distinction From Other Area 2 Problems
Generic Crawler and News Aggregator collect from sources they control the connection to. Price Tracker accepts data from 1M untrusted client-side reporters, creating a unique **validation sub-problem** that doesn't exist elsewhere in Area 2.

---

## 4. Data Validation — Trust-But-Verify (Unique to Price Tracker)

### The Problem
1M untrusted extension users reporting prices. A malicious user could report $0.01 for an iPhone, triggering false notifications to thousands of subscribers. [source: Price Tracking PDF §Deep Dive 2]

### Solution 1: Consensus-Based Validation (Good) [source]
Hold price reports in "pending" state. Wait for N independent users to report the same price within a time window (1 hour). Popular products reach consensus fast (3-5 confirmations in minutes). Limitation: niche products with low traffic might take hours/days to reach consensus — by then, lightning deals are gone.

### Solution 2: Trust-But-Verify with Priority Verification (Great) [source]
Accept extension data immediately and trigger notifications right away. Simultaneously apply a suspicion score based on:
- Size of price drop (percentage, not absolute)
- Reporter's historical accuracy (trust score)
- Number of active subscribers (higher stakes = more verification)
- Conflicting reports in same time window

If suspicion score crosses threshold → queue a **high-priority verification crawl** (not instead of accepting, but alongside). Crawler checks actual Amazon page within 1-5 minutes. If crawler confirms → no action. If crawler contradicts → send correction notification, downgrade reporter's trust score.

### Why Trust-But-Verify Wins — Asymmetric Harm Analysis
- **False positive** (accepted fake price): Users get bad notification, see normal price on Amazon, receive correction within minutes. Annoying but recoverable.
- **False negative** (delayed real price drop): Users miss lightning deal that sells out in 20 minutes. Irrecoverable loss of trust.
The asymmetry pushes toward accepting fast and verifying after.

### Session Insight: Statistical Outlier Detection as Suspicion Scoring
Shubham's initial instinct was to aggregate data points and use average/distance to detect outliers. This approach is valid but as a **suspicion scoring function** rather than a gate. Z-score of new price vs recent prices → high z-score → high suspicion → trigger verification crawl. But the report is still accepted immediately rather than held pending.

---

## 5. Queue Technology Deep-Dive — Kafka vs SQS vs Redis Pub/Sub vs Redis Streams

### Why This Came Up
Shubham asked whether Redis Pub/Sub or SQS could replace Kafka in various parts of the architecture. This led to a systematic comparison of all four queuing tools.

### Redis Pub/Sub — Why It Doesn't Fit Task Queues
Redis Pub/Sub is **fire-and-forget broadcast**. A publisher sends to a channel, all current subscribers receive it instantly. If nobody is listening, the message is gone forever. No persistence, no replay, no visibility timeout. [source: Area 5 vetted brief]

Three guarantees a frontier queue needs that Pub/Sub violates:
1. **Exactly-one processing** — Pub/Sub broadcasts to ALL subscribers (every worker would crawl the same URL)
2. **Crash recovery** — no message persistence (worker dies → job gone forever)
3. **Backpressure** — no buffer (slow subscribers → messages dropped)

Redis Pub/Sub is correct when: you need instant push to live connections AND have durability handled elsewhere (chat delivery with inbox backstop, presence updates, Nearby Friends location). The diagnostic: **"if nobody is listening right now, is it OK to lose the message?"** Chat with inbox backstop → yes. Crawl job or price-change event → absolutely not.

**Redis Streams** (different from Pub/Sub) support consumer groups, acknowledgment, and replay — closer to lightweight Kafka. But lack Kafka's partitioning, replication, and multi-day retention at scale.

### SQS vs Kafka — The Deciding Factor
| Concern | SQS | Kafka |
|---|---|---|
| Delivery | Exactly-one consumer per message | Log — all consumer groups read independently |
| Crash recovery | Visibility timeout (native) | Offset replay (native) |
| Fan-out | Needs SNS → multiple SQS queues | Consumer groups (native) |
| Operational complexity | Low (managed) | High (broker cluster) |
| Best for | Task dispatch (single consumer) | Event streaming with fan-out + replay |

**The deciding question:** How many independent consumers need this event stream?
- Single consumer → SQS is simpler and sufficient
- Multiple independent consumers → Kafka wins (independent consumer groups from same topic)

### Application to Price Tracker
| Component | Decision | Reasoning |
|---|---|---|
| **Frontier queue** | SQS or Kafka topics | Pure task dispatch — each URL → one worker. No fan-out needed. SQS is natural fit. Kafka justified only if already running for notification pipeline. |
| **Notification pipeline** | Kafka (if multiple consumers) or SQS (if notifications only) | CDC → Kafka if future consumers exist (analytics, priority scoring, trend detection). SQS if notifications are the only consumer. Best interview answer: "Start with SQS, migrate to Kafka when we need fan-out." |
| **Output topic** | N/A for Price Tracker | Unlike Generic Crawler, Price Tracker doesn't need a generic output topic for arbitrary downstream consumers. |

### Why Generic Crawler Uses Kafka
Two reasons: (1) The `crawled-pages` output topic needs fan-out to indexers, NLP, analytics — Kafka's core strength. (2) Already running Kafka for the output, so using Kafka topics for the frontier avoids a second queuing system (operational simplicity).

### Session Correction: Visibility Timeout ≠ Priority
Shubham initially blended visibility timeout with priority queue mechanics. These are orthogonal:
- **Priority** = which job to do next → separate queues/topics, poll in order
- **Visibility timeout** = what happens when a job fails mid-execution → crash recovery mechanism
- Both apply independently to each queue

---

## 6. Priority Handling — Separate Queues, Not Preemption

### Price Tracker Frontier Queue Structure
```
frontier-verification   ← trust-but-verify jobs (highest priority, check within minutes)
frontier-high           ← popular products (hourly refresh)
frontier-normal         ← medium interest (daily)
frontier-low            ← long tail (weekly)
```
Workers poll in order: verification first, then high, then normal, then low.

### Why Preemption Is Unnecessary
Shubham asked how to handle priority items when all workers are busy. The answer: **crawl tasks are short** (~1-5 seconds per page fetch). A worker currently fetching a low-priority page finishes in seconds and immediately checks the verification topic on its next poll cycle. The delay is negligible relative to the 1-5 minute verification SLA.

**Preemption matters for long-running tasks** (minutes/hours — Job Scheduler Area 21 territory). For page fetches measured in seconds, natural polling cycle handles it.

**If burst scenarios are a concern** (1,000 verification jobs during flash sale) → dedicated worker pool for verification topic. Guarantees verification throughput regardless of normal crawl load.

### The Pattern Ladder
- **Short tasks (seconds):** separate queues, poll in order. (Price Tracker, Generic Crawler)
- **Long tasks (minutes/hours):** dedicated worker pools, possibly preemption/checkpointing. (Job Scheduler, Area 21)
- **Single-item contention:** locking/reservation, not priority. (Ticketmaster, Area 13)

---

## 7. Read Path Comparison — The Sharpest Concept-First Divergence

### What the User Asks For
- **Price Tracker:** "Show me this product's price over the last 30 days at daily granularity." → **Parameterized analytical query** on a single product's time-series.
- **News Aggregator:** "Give me the latest 20 articles for my region." → **Pre-computed ranked list**, same for all users in a region.
- **Generic Crawler:** No user-facing read at all.

### Why This Drives Different Storage Strategies
- **Price Tracker → TimescaleDB:** flexible time-range aggregation queries. Can't pre-compute every product × time range × granularity combination. Need a storage engine that answers ad-hoc time-series queries fast.
- **News Aggregator → Redis sorted sets:** same regional feed served to millions of users. Pre-compute once via CDC, serve from Redis `ZREVRANGE`. No computation at query time.
- **Generic Crawler → S3 + Cassandra:** no user queries. Store for durability and downstream batch processing.

---

## 8. TimescaleDB Deep-Dive — Why and How

### Why Not Plain Postgres?
B-tree over billions of price rows → index bloat, no chunk pruning, slow aggregation over long time ranges.

### Why Not Cassandra?
Great write throughput but **no server-side aggregation**. Can't do `avg(price) GROUP BY time_bucket`. You'd have to read all raw rows to the application and aggregate there — defeats the purpose.

### Why Not ClickHouse?
Higher analytical performance, but separate system. TimescaleDB stays in Postgres ecosystem — same driver, same SQL, same tooling, same operational knowledge. Operational simplicity wins unless you're at Google-scale analytics.

### Why Not Pre-Aggregate Only and Discard Raw Points?
Loses query flexibility permanently. Can't recompute finer granularity from discarded data. Differs from Ad Click Aggregation (Area 10) where individual clicks have no user-facing value after aggregation. In Price Tracker, exact prices at exact moments have potential value (lightning deal timing, glitch detection).

### TimescaleDB's Two Mechanisms

**Mechanism 1: Raw Query on Hypertables (On-the-Fly)**
```sql
SELECT time_bucket('1 day', timestamp), avg(price), min(price), max(price)
FROM prices
WHERE product_id = 12345 AND timestamp > now() - interval '30 days'
GROUP BY 1 ORDER BY 1
```
Fast because of three structural properties:
1. **Chunk exclusion:** Hypertable auto-partitions into weekly chunks. Query for 30 days touches only ~4-5 chunks. All other chunks skipped entirely.
2. **Compression:** Older chunks use columnar encoding. Only reads needed columns (timestamp, price).
3. **Indexing:** Per-chunk B-tree on `(product_id, timestamp DESC)`. Index seek to one product's data within each chunk.

For single product, 30 days: ~10K-50K rows from compressed chunks with index seek. Milliseconds.

**Mechanism 2: Continuous Aggregates (Pre-Computed)**
Define one materialized view at the most common granularity:
```sql
CREATE MATERIALIZED VIEW price_daily
WITH (timescaledb.continuous) AS
SELECT product_id, time_bucket('1 day', timestamp) AS day,
       avg(price), min(price), max(price)
FROM prices
GROUP BY product_id, time_bucket('1 day', timestamp);
```

TimescaleDB tracks which buckets are "dirtied" by new inserts. Background refresh (every 10 min) recomputes **only affected buckets** — not all products, not all time ranges. Update cost per new price point: mark one bucket as dirty. No combinatorial explosion.

**How They Work Together:**
- Recent data (last 24-48 hours) → query raw hypertable (small volume, fine-grained)
- Historical data (weeks to years) → query continuous aggregate (pre-computed daily averages)
- Weekly/monthly views → aggregate FROM daily view at query time (4-12 rows, instantaneous)

One level of pre-computation, not N levels. Each new price point dirties exactly one daily bucket.

### Session Correction: Shubham's Concern About Multiple Time Windows
Shubham worried: "if we pre-compute for 5 min, 10 min, 1 hour, 1 day — that's a combinatorial explosion." Answer: you define ONE base granularity (daily) as continuous aggregate. Coarser granularities (weekly, monthly) are computed from the daily view at query time. No separate materialized views needed.

### Cross-Link: Area 9 (Metrics Monitoring)
Same pattern as Datadog/Prometheus: raw metrics at full resolution for recent data, rolled up into coarser granularities for older data. Structurally identical, prices instead of CPU utilization.

### Cross-Link: Area 10 (Ad Click Aggregation)
Both aggregate time-series events. Differences:
| | Ad Click | Price Tracker |
|---|---|---|
| Raw events useful after aggregation? | No | Yes |
| Query flexibility needed? | Fixed windows | User-controlled range + granularity |
| Discard raw after aggregation? | Yes, safe | No, keep for flexibility |
| Aggregation engine | Flink streaming | TimescaleDB continuous aggregates |

---

## 9. Data Model & Schema

### Products Table (Postgres)
```sql
CREATE TABLE products (
    product_id    BIGINT PRIMARY KEY,
    amazon_id     TEXT UNIQUE NOT NULL,
    product_url   TEXT NOT NULL,
    title         TEXT,
    details       JSONB,
    current_price DECIMAL(10,2),        -- Change detection gate
    priority      SMALLINT DEFAULT 2,    -- 1=high, 2=mid, 3=low
    last_scraped  TIMESTAMPTZ,
    created_at    TIMESTAMPTZ DEFAULT now(),
    updated_at    TIMESTAMPTZ DEFAULT now()
);
```
**Key column: `current_price`** — Price Update Service compares incoming price against this. If Δ=0 → no change event emitted, only update `last_scraped`. If Δ≠0 → UPDATE `current_price`, INSERT price point, emit change event.

### Prices Table (TimescaleDB Hypertable)
```sql
CREATE TABLE prices (
    product_id  BIGINT NOT NULL,
    timestamp   TIMESTAMPTZ NOT NULL,
    price       DECIMAL(10,2) NOT NULL,
    source      SMALLINT NOT NULL,       -- 1=extension, 2=crawler
    reporter_id BIGINT,                  -- user_id if extension, NULL if crawler
    created_at  TIMESTAMPTZ DEFAULT now()
);
SELECT create_hypertable('prices', 'timestamp', chunk_time_interval => INTERVAL '1 week');
CREATE INDEX idx_prices_product_time ON prices (product_id, timestamp DESC);
```

### Subscriptions Table (Postgres)
```sql
CREATE TABLE subscriptions (
    subscription_id     BIGSERIAL PRIMARY KEY,
    user_id             BIGINT NOT NULL REFERENCES users(user_id),
    product_id          BIGINT NOT NULL REFERENCES products(product_id),
    price_threshold     DECIMAL(10,2) NOT NULL,
    last_notified_price DECIMAL(10,2),       -- Prevents re-notification
    last_notified_at    TIMESTAMPTZ,
    created_at          TIMESTAMPTZ DEFAULT now(),
    updated_at          TIMESTAMPTZ DEFAULT now(),
    UNIQUE (user_id, product_id)
);
CREATE INDEX idx_subs_product_threshold ON subscriptions (product_id, price_threshold);
```

### Users Table (Postgres)
```sql
CREATE TABLE users (
    user_id    BIGSERIAL PRIMARY KEY,
    username   TEXT,
    email      TEXT NOT NULL,
    created_at TIMESTAMPTZ DEFAULT now()
);
```

---

## 10. API Design

### Extension Price Report
```
POST /prices/report
Authorization: Bearer <extension_user_token>
Body: { amazon_id, price, product_url, currency }
Response: 202 Accepted
```
202 (not 200) — "received, will process asynchronously." Extension doesn't wait for validation pipeline.

### Internal Crawler Update
```
POST /internal/prices/update
X-Service-Auth: <internal_service_token>
Body: { product_id, price, source: "crawler" }
```
Internal service-to-service, not through public API Gateway. Crawler already knows product_id.

### Price History Query
```
GET /products/{product_id}/prices?period=30d&granularity=daily
Response: { product_id, period, granularity, data_points: [{ date, avg_price, min_price, max_price }, ...] }
```
Path parameter (product_id) identifies the resource. Query parameters (period, granularity) modify how the resource is represented — view parameters, not filters.

### Subscription Create
```
POST /subscriptions
Authorization: Bearer <user_token>
Body: { product_id, price_threshold, notification_type }
Response: 201 Created
```

---

## 11. Technology Selection — Full Tradeoff Analysis

### TimescaleDB for Prices
| Alternative | Why Rejected |
|---|---|
| Plain Postgres | B-tree over billions of rows → index bloat, no chunk pruning, slow time-range aggregation |
| Cassandra | No server-side aggregation — can't do avg(price) GROUP BY time_bucket |
| ClickHouse | Higher analytical perf, but separate system; TimescaleDB stays in Postgres ecosystem |
| InfluxDB | Purpose-built TSDB but different query language, separate ops; TimescaleDB uses standard SQL |
| Pre-aggregate only | Loses query flexibility permanently; raw data has value |

### Postgres for Relational Data
| Alternative | Why Rejected |
|---|---|
| Put everything in TimescaleDB | Products/subscriptions are relational CRUD, not time-series. JOIN support needed for subscription matching |
| NoSQL (DynamoDB/Cassandra) | Need relational JOINs, B-tree range scans on price_threshold, ACID for subscription CRUD |

### Kafka vs SQS for Notification Pipeline
| Scenario | Choice | Reasoning |
|---|---|---|
| Notifications only consumer | SQS | Simpler, managed, visibility timeout built in |
| Multiple consumers (notifications + analytics + priority scoring) | Kafka | Independent consumer groups from same topic |
| Already running Kafka for CDC | Kafka | Avoid second queuing system |
| **Best interview answer** | "Start with SQS, migrate to Kafka when we need fan-out" | Shows you're not reaching for the heavier tool before confirming you need it |

### SQS or Kafka for Frontier Queue
Pure task dispatch — SQS is natural fit. Kafka justified only if already running for notification pipeline (operational simplicity argument, not technical requirement).

### No Redis in Read Path
TimescaleDB serves single-product time-range queries in milliseconds. Adding Redis cache would add invalidation complexity for negligible latency improvement. Contrast with News Aggregator where Redis IS the primary read store (10,000:1 read:write ratio, millions concurrent users hitting same regional feeds).

**Same tool name ("Redis"), three completely different roles across Area 2:**
- Generic Crawler: operational concerns only (politeness Lua, DNS cache, robots.txt TTL)
- Price Tracker: not needed in read or write path
- News Aggregator: primary read store (sorted sets per region), not a cache

---

## 12. Database Performance — Index Mechanics and the B-Tree Correction

### Session Correction: B-Tree Range Queries
Shubham incorrectly stated that a B-tree index "can only take us to the point where the price is 149 but cannot give all rows greater than 149." This is wrong — **range queries are exactly what B-trees are designed for.**

B-tree stores values in sorted order. Leaf nodes are linked as a **doubly-linked list**. For composite index `(product_id, price_threshold)`:
1. **Seek:** O(log n) tree traversal to first entry where `product_id = 12345 AND price_threshold >= 149`
2. **Scan forward:** Walk linked list through consecutive leaf nodes. All entries for product 12345 with threshold ≥ 149 are physically adjacent.

For 50K subscribers with 30K matching: one tree seek (microseconds) + 30K consecutive index reads (few milliseconds). This is an **index range scan** — B-tree's bread and butter.

This is different from a hash index, which genuinely can only do equality lookups. B-tree handles `=`, `>`, `>=`, `<`, `<=`, `BETWEEN` — all efficiently.

### Shubham's Instinct to Add Redis ZSET for Subscription Matching
Premise was wrong (B-tree can't do range queries) → solution was unnecessary. Postgres handles the subscription matching query natively:

```sql
SELECT user_id, price_threshold, last_notified_price
FROM subscriptions
WHERE product_id = 12345
  AND price_threshold >= 149.00
  AND (last_notified_price IS NULL OR last_notified_price > 149.00)
```

Postgres returns user_id, threshold, AND last_notified_price in one index scan. With Redis, you'd get matching subscribers but need separate lookup for last_notified_price — either back to Postgres (defeating the purpose) or duplicated in Redis (consistency headache).

### When Redis WOULD Be Needed
Stock price alerts (Robinhood, Area 12): prices change every millisecond during trading hours → thousands of price updates per second per ticker. Can't run Postgres subscription query on every tick. That's where Redis ZSET or in-memory matching makes sense.

Price Tracker products change price maybe once or twice per day. Same pattern (threshold matching), completely different throughput profile → different tool choice.

**Principle: Name the bottleneck, then solve it. Don't preemptively cache what isn't slow.**

### Three Performance-Critical Query Paths
| Query | Index | Performance |
|---|---|---|
| Price history: `WHERE product_id = ? AND timestamp > ?` | TimescaleDB chunk exclusion + B-tree `(product_id, timestamp DESC)` | ~5ms for 30-day daily aggregation |
| Subscription match: `WHERE product_id = ? AND threshold >= ?` | Postgres B-tree `(product_id, price_threshold)` | ~2-5ms for 50K subscribers |
| Product lookup: `WHERE amazon_id = ?` | Postgres B-tree `UNIQUE (amazon_id)` | <1ms |

---

## 13. Scalability Analysis — 10x Scenario

### What Doesn't Break at 10x
- **Extension intake:** 10M users → ~5K-10K reports/sec peak. Stateless Price Update Service, 5-10 instances. Unremarkable.
- **TimescaleDB:** time-series scales well with chunking + compression. More data → more chunks, same query performance per product.
- **Kafka:** partition by product_id, add partitions. Linear scaling.
- **Crawlers:** stateless, add more instances.

### What Breaks: Postgres Connection Pool
At 10x, Postgres handles concurrent requests from:
- Price Update Service (UPDATE current_price)
- Subscription Service (INSERT subscriptions)
- Price Change Worker (subscription matching queries)
- Scheduler (scan products by next_crawl_time)

Connection pool (100-200 per instance) becomes the constraint. Too many concurrent callers competing for limited database connections.

**Fix:** Read replicas for read-heavy queries (subscription matching, scheduler scans). PgBouncer for connection multiplexing. Write primary handles only Price Update and Subscription writes.

### Prime Day Burst: 100K Simultaneous Price Drops
100K products drop price → 100K subscription queries. At 50 worker instances:
```
100K queries ÷ 50 workers = 2,000 per worker × 5ms = 10 seconds per worker
```
Manageable. Different product_ids → no lock contention. Each query touches different B-tree leaves.

### Viral Product Edge Case: 1M Subscribers
Single product with 1M subscribers gets a price drop. B-tree scan of 1M rows: ~200ms-1s. In async background worker with 1-hour SLA → not a bottleneck. Sending 1M emails is the actual constraint (10K-50K emails/sec → 20-100 seconds). Message queue between worker and email service handles this.

### Physical vs Logical Contention (Session Correction)
Shubham correctly reasoned that different product_ids → different rows → no logical contention. The gap: **logical isolation doesn't mean physical isolation.** Even queries touching different rows share:
1. **Connection pool** — finite pipes into database
2. **Buffer pool** — finite RAM; cold products' subscription data may require disk I/O
3. **Disk I/O bandwidth** — hundreds of concurrent scans for different products compete for IOPS
4. **CPU** — serializing millions of result rows simultaneously

This only matters when **concurrent load × data volume per query exceeds physical resources.** For Price Tracker's math, it doesn't exceed them during normal operation. Only in extreme Prime Day + hundreds of viral products scenario.

**The buffer pool argument** — flagged as a recurring weak spot. The question isn't "do the rows conflict?" but "do they all fit in RAM at the same time?"

### Server Throughput Estimation Mental Model
| What the server does per request | Throughput per instance |
|---|---|
| Pure routing / proxy (no DB) | 50K-100K req/sec |
| In-memory lookup (Redis, local cache) | 10K-50K req/sec |
| One DB read (indexed, hot data) | 2K-5K req/sec |
| DB read + DB write | 1K-3K req/sec |
| DB read + external API call | 500-1K req/sec |

---

## 14. Reliability & Failure Modes

### Component Failure Summary
| Component | Impact | Recovery |
|---|---|---|
| Price Update Service | Extension reports retry (HTTP retry) | Stateless, LB routes to survivors |
| Crawler worker | URL reappears in queue (visibility timeout / uncommitted offset) | Another worker picks it up |
| Kafka | Notifications stop. Reads unaffected (TimescaleDB serves directly) | Debezium resumes from WAL position, workers from committed offsets |
| Email service | Notifications queue up, drain on recovery | Delayed but within SLA (probably) |
| TimescaleDB | Price history queries fail. Notifications unaffected (Postgres + Kafka independent) | Failover to standby |
| Postgres primary | All services writing/reading Postgres affected for 10-30 seconds | Promote replica via Patroni; connection pools reconnect |

### The Hardest Failure: Postgres Primary Crash

**Replication lag during failover:** Old primary had `current_price = $179`, accepted UPDATE to $149 but replica hadn't received it yet. Primary crashes. Replica promoted at $179 — the $149 update is lost.

**Result:** Extension reports $149 again → Price Update Service reads $179 from new primary → sees change → writes $149 → emits event → notifications go out. Correct behavior, slightly delayed.

**Duplicate notification risk:** If old primary had already processed $179→$149 AND sent notifications, then new primary processes $149 as a "new" change → duplicate notifications. Mitigated by `last_notified_price` column, but that column was also on old primary and may not have replicated.

**Impact assessment:** Duplicate email about a price drop. Annoying, not harmful. For a price tracker, this is acceptable. Contrast with Payment System (Area 11) where a lost write = real financial harm → synchronous replication required.

### CDC vs Dual-Write: Critical for Reliability
With **CDC** (Debezium reading WAL): Postgres UPDATE never committed → never in WAL → never emitted. No phantom notification. Safe.

With **dual-write** (app publishes to Kafka then writes Postgres): If Kafka publish succeeds but Postgres write fails → phantom notification about a price drop that didn't persist. Users see wrong price. Trust destroyed.

**Verdict:** CDC eliminates the failure window between two independent writes. Same conclusion as News Aggregator session. [source: Price Tracking PDF §Deep Dive 3]

---

## 15. Communication Patterns

### Three Boundaries, Three Patterns
| Boundary | Pattern | Why |
|---|---|---|
| Extension → Price Update Service | Async with sync acknowledgment (202 Accepted) | Extension user doesn't need to wait for full pipeline |
| Price change → Notification pipeline | Fully async, event-driven (CDC → Kafka → workers) | Producer doesn't know its consumers; decoupled extensibility |
| Client → Price History | Fully synchronous request-response | User staring at empty chart, needs data now |

### Three Anti-Patterns Named
1. **Synchronous chain:** Making extension wait for full pipeline → slow browsing for zero user value
2. **Polling where events exist:** 2-hour cron scanning for changes vs CDC pushing changes as they happen
3. **Dual-write instead of single-write + event:** Two independent systems that can get out of sync during failures

### The Universal Pattern (Recurs Across Entire Curriculum)
```
Sync write to source-of-truth DB
  → Async event propagation (CDC or output topic)
    → Independent consumers update derived stores
```
Seen in: Price Tracker, News Aggregator, Generic Crawler, Ad Click (Area 10), Payment System (Area 11), Tinder (Area 18).

---

## 16. Review & Validation — Remaining Gaps

### Gaps Identified
1. **Amazon anti-scraping countermeasures** — CAPTCHAs, IP blocking, page structure changes. Staff-level concern. Mitigations: rotating proxies, residential IPs, headless browsers, extraction failure monitoring. [source: Price Tracking PDF §Staff expectations]
2. **Extension data privacy** — behavioral data with privacy implications. `reporter_id` should be anonymized. [source: Price Tracking PDF §Staff expectations]
3. **Page structure changes** — Amazon changes HTML → extraction breaks silently. Need monitoring: failure rate spike → alert + pause notifications.
4. **Data retention policy** — not addressed in source. Proposal: full resolution 1 year, daily aggregates 5 years, drop raw beyond 1 year via TimescaleDB retention policies.
5. **New product with single data point** — extension reports first price, user asks for chart → insufficient data. UI must handle gracefully.
6. **Unsubscribe race condition** — user unsubscribes between price change and email delivery → receives unwanted email. Trivially low impact, not worth distributed coordination.
7. **Price oscillation during async pipeline** — price drops, user clicks email, sees higher price (bounced back). Inherent to async notification systems. Email represents point-in-time snapshot.
8. **Detection latency for long-tail products** — low-priority crawl tier (weekly) + few extension users → days before price change detected. Accepted trade-off: crawl budget vs detection latency.

---

## 17. Concept-First Comparison Summary

### Architecture Weight
| System | Write | Read | Notification |
|---|---|---|---|
| Generic Crawler | 100% | 0% | 0% |
| Price Tracker | ~50% | ~30% | ~20% |
| News Aggregator | ~15% | ~85% | 0% |

### What Breaks First at 10x
| System | Bottleneck | Fix |
|---|---|---|
| Generic Crawler | Kafka frontier throughput + Cassandra write rate | Shard Kafka cluster, add Cassandra nodes |
| Price Tracker | Postgres connection pool (concurrent reads + writes from multiple services) | Read replicas + PgBouncer |
| News Aggregator | Redis memory per region + replica count for spike reads | Shard by sub-region, CDN for static content |

### Recurring Patterns Across All Three
1. **Lock vs Lua** — "does the critical section leave Redis?" No → Lua. Yes → lock.
2. **Scheduling ≠ dispatch** — DB holds future schedule; queue holds what's ready now; cron bridges them.
3. **CDC as the spine** — single write to source-of-truth, derive everything else from WAL events.
4. **Precompute + cache turns a cliff into a flat line** — News Aggregator's Redis feeds, Price Tracker's continuous aggregates.
5. **Consistency = cost of a stale read** — all three accept eventual because stale read is cheap.
6. **Source-of-truth + derived-view split** — when derived store fails, rebuild from source. No custom recovery logic.

### Cross-Area Links
| Concept | Areas |
|---|---|
| Kafka as frontier / output topic | Area 14 (Message Queue) |
| Bloom filter + SimHash | Area 27 (Big Data Structures) |
| Redis Lua atomicity | Area 15 (Redis), Area 1 (Rate Limiter) |
| Cassandra time-bucketed PK | Area 25 (Scaling Writes) |
| CDC → Kafka → derived stores | Area 26 (CDC), Area 10 (Ad Click), Area 11 (Payments), Area 18 (Tinder) |
| TimescaleDB / time-series | Area 9 (Metrics Monitoring) |
| Notification pipeline | Area 3 (Notification System) |
| Job Scheduling / cron separation | Area 21 |
| Trust / validation of untrusted input | Area 12 (eBay bid validation) |
| Threshold matching at scale | Area 12 (Robinhood stock alerts) |
| Buffer pool argument | Area 24 (Scaling Reads) |
| Server throughput estimation | Area 33 (Back-of-Envelope) |
