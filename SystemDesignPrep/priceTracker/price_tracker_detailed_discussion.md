# Price Tracker (CamelCamelCamel) — Detailed Discussion Notes

**Area:** 2 (Web Crawler & Scraping)
**Mode:** COACHING · CONCEPT-FIRST (Price Tracker focus extracted)
**Source:** Hello Interview — Price Tracking CamelCamelCamel PDF + general knowledge
**Session date:** 2026-12-06

---

## 1. Requirements & Scope

### Functional Requirements (Core)
1. **View price history** for Amazon products via website or Chrome extension — price charts showing historical trends over configurable time periods and granularities.
2. **Subscribe to price drop notifications** with thresholds — user sets a target price, receives email when the product drops to or below that price.

[source: Price Tracking PDF §FR]

### Below the Line
- Search and discover products on the platform
- Price comparison across multiple retailers
- Product reviews and ratings integration

### Non-Functional Requirements (Core)
1. **Availability >> consistency** — eventual consistency acceptable
2. **Scale to 500M Amazon products**
3. **Price history queries < 500ms latency**
4. **Price drop notifications within 1 hour of price change**

[source: Price Tracking PDF §NFR]

### Below the Line (NFR)
- Strong consistency for price data
- Real-time price updates (sub-minute)

### Key Estimation Numbers
| Metric | Value | Derivation |
|---|---|---|
| Products | 500M | Amazon catalog size [source] |
| New products/day | ~3,000 | Amazon's growth rate [source] |
| Extension users | 1M active | Given in problem statement [source] |
| Amazon rate limit | ~1 req/sec/IP | Given constraint [source] |
| Extension report QPS (avg) | ~1,200-2,300 | 10M users × 10-20 pages/day ÷ 86,400 |
| Extension report QPS (peak) | ~5,000-10,000 | 3-5× multiplier (evening, Prime Day) |
| Price changes/day | ~5-25M | 1-5% of 500M products change price on any given day |
| Price Update Service instances needed | 5-10 | 10K peak ÷ 1-3K req/sec/instance (DB read + write per request) |
| Subscription match query | ~2-5ms | B-tree range scan on (product_id, price_threshold) |
| Price history query | ~5ms | TimescaleDB chunk exclusion + per-chunk B-tree |
| End-to-end notification latency | ~15 seconds | Write + CDC + Kafka + match + email |

### Server Throughput Estimation Model (General Reference)
| What the server does per request | Throughput per instance |
|---|---|
| Pure routing / proxy (no DB) | 50K-100K req/sec |
| In-memory lookup (Redis, local cache) | 10K-50K req/sec |
| One DB read (indexed, hot data) | 2K-5K req/sec |
| DB read + DB write | 1K-3K req/sec |
| DB read + external API call | 500-1K req/sec |

### The Core Tension
Amazon doesn't provide a pricing API, actively discourages scraping, and rate-limits to ~1 req/sec/IP. With 500M products, a single IP takes 15+ years for one full pass. Even 1,000 IPs need 5+ days per pass. The system must solve **data collection from a hostile source at massive scale** while simultaneously serving user-facing price charts and real-time notifications. This makes it a **two-sided system** (collection engine + serving engine) unlike the Generic Crawler which is write-only infrastructure.

---

## 2. Core Entities

1. **Product** — an Amazon product we're tracking (amazon_id, URL, current_price, priority tier, metadata)
2. **User** — a person using our service (email, preferences)
3. **Subscription** — links a user to a product with a price threshold that triggers notifications
4. **Price** — time-series data capturing price changes over time for each product (the chart data)

[source: Price Tracking PDF §Entities]

---

## 3. API Design

### Endpoint 1: Extension Price Report
```
POST /prices/report
Authorization: Bearer <extension_user_token>
Body: {
    "amazon_id": "B08N5WRWNW",
    "price": 149.99,
    "product_url": "https://amazon.com/dp/B08N5WRWNW",
    "currency": "USD"
}
Response: 202 Accepted
```

**Why 202 (not 200):** Tells the caller "received, will process asynchronously." The extension doesn't wait for validation, storage, or notification pipeline. Processing happens after the response.

**Why user identity is in the token, not the body:** Backend extracts `reporter_id` from the JWT for trust scoring. Extension user can't claim to be someone else.

**Product discovery:** If `amazon_id` isn't in the Products table yet, the Price Update Service creates the product record on the fly from this payload. The `product_url` enables future crawling of this newly discovered product.

### Endpoint 2: Internal Crawler Update
```
POST /internal/prices/update
X-Service-Auth: <internal_service_token>
Body: {
    "product_id": 12345,
    "price": 149.99,
    "source": "crawler"
}
```

**Why internal, not through API Gateway:** The crawler is our own service, not an external client. Service-to-service call with internal auth. Crawler already knows `product_id` from the frontier queue.

Both endpoints converge at the same Price Update Service logic: compare against `current_price` → if changed, update product, write to prices table, emit change event.

### Endpoint 3: Price History Query
```
GET /products/{product_id}/prices?period=30d&granularity=daily
Response: {
    "product_id": 12345,
    "period": "30d",
    "granularity": "daily",
    "data_points": [
        {"date": "2026-11-06", "avg_price": 179.99, "min_price": 174.99, "max_price": 179.99},
        {"date": "2026-11-07", "avg_price": 179.99, "min_price": 179.99, "max_price": 179.99},
        ...
    ]
}
```

**Path parameter** (`product_id`) identifies the resource. **Query parameters** (`period`, `granularity`) are view parameters that modify how the resource is represented — not filters in the database sense. Same resource, multiple representations.

**Response includes avg, min, max per bucket** — gives chart library enough for candlestick or range visualizations, not just a simple line. Maps directly to TimescaleDB's `time_bucket` output.

### Endpoint 4: Subscription Create
```
POST /subscriptions
Authorization: Bearer <user_token>
Body: {
    "product_id": 12345,
    "price_threshold": 129.99,
    "notification_type": "email"
}
Response: 201 Created
```

[source: Price Tracking PDF §API]

---

## 4. High-Level Design — Four Layers

### Layer 1: Collection (Write Path) — Two Input Channels

**Channel A: Chrome Extension (Passive, Crowd-Sourced)**

The staff-level insight: the Chrome extension's 1M users are a **distributed data-collection network**. When users browse Amazon with the extension installed, it reads the price from the already-loaded page DOM, packages it, and POSTs to the Price Update Service. From Amazon's perspective, nothing unusual happened — a real human loaded a real page for their own shopping. No additional request to Amazon, no rate limit hit, no scraping detection risk. [source: Price Tracking PDF §"Great Solution"]

Product popularity follows a Pareto distribution — a small percentage of products get the vast majority of browsing traffic. So the extension naturally delivers **high-frequency, fresh price data for exactly the products people care about most**, with zero crawl budget spent. [source: Price Tracking PDF §"Good Solution"]

**Channel B: Server-Side Crawler (Active, Scheduled)**

Traditional crawler with priority-tiered scheduling based on user interest:
- **High priority** (many subscribers, frequent searches): crawl every few hours
- **Mid priority** (moderate interest): crawl daily
- **Low priority** (long tail, few users care): crawl weekly

Scheduler scans products table by `next_crawl_time` → pushes URLs into frontier queue (priority-tiered topics/queues) → crawler workers fetch Amazon pages (rate-limited per IP) → extract price → send to Price Update Service.

The crawler serves two purposes:
1. **Long tail coverage** — niche products nobody is browsing via extension
2. **Verification crawls** — when extension reports a suspiciously large price drop, a high-priority verification job is queued

[source: Price Tracking PDF §Deep Dives 1-2]

**Convergence Point: Price Update Service**

Both channels feed the same service, which owns:
1. Parse and validate the incoming price report
2. Look up `current_price` from products table
3. Compare — if Δ = 0, update `last_scraped` only, no event
4. If Δ ≠ 0, UPDATE `current_price`, INSERT price point into TimescaleDB, change event emitted via CDC
5. Apply suspicion scoring for trust-but-verify (extension reports only)

### Layer 2: Storage — Two Databases Split by Access Pattern

**TimescaleDB (Prices — Time-Series)**
- Hypertable with weekly chunk intervals
- Auto-partitioned by time, compressed older chunks
- Continuous aggregate for daily buckets (avg, min, max)
- B-tree index on `(product_id, timestamp DESC)` per chunk
- Data retention policy: raw points 1 year, daily aggregates 5 years

**Postgres (Products, Subscriptions, Users — Relational CRUD)**
- Products table with `current_price` column (change detection gate)
- Subscriptions table with `last_notified_price` (notification dedup)
- B-tree index on `(product_id, price_threshold)` for subscription matching
- UNIQUE constraint on `(user_id, product_id)` — one subscription per user per product
- PgBouncer for connection multiplexing at scale
- Read replica for subscription matching and scheduler scans

**Why two databases:** Price history is append-only time-series with billions of rows needing time-range aggregation queries — fundamentally different from the relational CRUD patterns of products/subscriptions. Separating them allows independent optimization and scaling.

### Layer 3: Serving (Read Path)

Client → API Gateway → Price History Service → TimescaleDB

The query maps directly to:
```sql
SELECT time_bucket('1 day', timestamp) AS date,
       avg(price), min(price), max(price)
FROM prices
WHERE product_id = 12345 AND timestamp > now() - interval '30 days'
GROUP BY 1 ORDER BY 1
```

Returns ~30 rows in ~5ms. TimescaleDB's chunk exclusion skips irrelevant weekly chunks, per-chunk B-tree seeks to the product's rows, continuous aggregate serves pre-computed results for completed buckets.

**No Redis cache in the read path.** TimescaleDB handles single-product point lookups with time-range aggregation in milliseconds. Adding a Redis cache would introduce invalidation complexity (every price change must invalidate the cache) for negligible latency improvement. The read pattern is a parameterized analytical query on one product, not a fan-out to millions of users reading the same data.

### Layer 4: Notification Pipeline (Async, Event-Driven)

```
Price change detected
  → UPDATE current_price on products table (Postgres)
  → CDC (Debezium reads WAL)
  → Kafka topic: price-changes (only actual Δ ≠ 0 events)
  → Price Change Worker consumes
  → Query: SELECT user_id FROM subscriptions
           WHERE product_id = ? AND price_threshold >= new_price
           AND (last_notified_price IS NULL OR last_notified_price > new_price)
  → Email Service sends notification
  → UPDATE last_notified_price on subscription row
```

**Why CDC over dual-write:** Dual-write (application publishes to Kafka AND writes to Postgres) creates a failure window — if Kafka publish succeeds but Postgres write fails, you've emitted a phantom price-change event that triggers false notifications. CDC guarantees only committed DB changes produce events. The database transaction is the single source of truth.

**Why event-driven over polling:** Initial design used a 2-hour cron to scan for changes. This is polling — asking "did anything change?" when the answer is usually no. CDC flips it to event-driven — "something changed, here it is." Eliminates expensive table scans and meets the <1hr notification SLA with seconds to spare.

[source: Price Tracking PDF §Deep Dive 3]

---

## 5. Data Collection Deep-Dive — The Scale Problem

### Why Server-Only Crawling Fails

The fundamental scale arithmetic:
```
500M products ÷ 1 req/sec/IP = 15.8 years per full pass (1 IP)
500M ÷ 1,000 IPs = 5.8 days per full pass
During those 5.8 days: millions of prices change undetected
```

Even with 1,000 servers, you can't keep prices fresh. New products added daily (~3,000) might not be discovered for weeks. Popular products that change prices multiple times per day have stale data for extended periods. The infrastructure cost is economically infeasible. [source: Price Tracking PDF §Deep Dive 1]

### Solution Evolution

**V1: Naive Crawling (Bad)** — treats Amazon like any other website. Seed URLs → extract product links → recursively crawl. Fails on scale arithmetic above. [source]

**V2: Prioritized Crawling (Good)** — tier by user interest (Pareto). High-interest = hourly, mid = daily, low = weekly. Much better coverage where it matters. Gap: new/trending products without established user interest signals get missed. [source]

**V3: Chrome Extension + Selective Crawling (Great)** — the extension's 1M users passively cover popular products for free. Crawlers shift to long tail + verification. This is the staff-level insight the source explicitly calls out. [source]

### How the Chrome Extension Works

1. User browses Amazon with extension installed
2. Extension reads price from page DOM (page already loaded by user's natural browsing)
3. Extension packages `{amazon_id, price, product_url, currency}` into small payload
4. Extension POSTs to `/prices/report` with user's auth token
5. Backend processes asynchronously (202 Accepted)
6. No additional HTTP request to Amazon — zero rate-limit impact

The extension also handles **product discovery**: when a user visits a previously unknown product page, the extension reports it, and the Price Update Service creates a new product record.

---

## 6. Data Validation Deep-Dive — Trust-But-Verify

### The Problem
1M untrusted extension users reporting prices. A malicious user could report $0.01 for an iPhone, triggering false notifications to thousands of subscribers. Technical issues (browser cache, network glitches) can also produce incorrect reports. [source: Price Tracking PDF §Deep Dive 2]

### Solution 1: Consensus-Based Validation (Good) [source]
- Hold price reports in "pending" state
- Wait for N independent users to report same price within time window (1 hour)
- Dynamic threshold: popular products need 3-5 confirmations, niche products 2
- Higher consensus for larger price drops ($500 drop on iPhone → 5 confirmations)
- Track user reputation: consistently accurate users count more heavily

**Limitation:** Niche products with low traffic may take hours/days to reach consensus. Flash sales and lightning deals expire before enough users browse to validate. Popular products during major sales events create validation backlogs.

### Solution 2: Trust-But-Verify with Priority Verification (Great) [source]
- **Accept extension data immediately** and trigger notifications right away
- Apply suspicion score based on:
  - Size of price drop (percentage, not absolute — $12 on $1,200 item = 99% drop)
  - Reporter's historical accuracy (trust score built over time)
  - Number of active subscribers (higher stakes = more scrutiny)
  - Conflicting reports from different users in same time window
- If suspicion score crosses threshold → queue **high-priority verification crawl**
- Crawler checks actual Amazon page within 1-5 minutes
- If crawler confirms → no action needed
- If crawler contradicts → send correction notification, downgrade reporter's trust score

### Why Trust-But-Verify Wins — Asymmetric Harm
| Error Type | Impact | Recoverable? |
|---|---|---|
| **False positive** (accepted fake price) | Bad notification, users see normal price on Amazon, receive correction within minutes | Yes — annoying but minor |
| **False negative** (delayed real price drop) | Users miss lightning deal that sells out in 20 minutes, lose trust in service permanently | No — irrecoverable |

The asymmetry of harm pushes toward accepting fast and verifying after. Same reasoning as the crawler's eventual consistency ("cost of a stale read is one redundant fetch, not a catastrophe") but applied to trust decisions.

### Statistical Outlier Detection as Suspicion Scoring
Can use z-score of incoming price vs recent price distribution: price that's 3+ standard deviations from recent mean gets high suspicion score → triggers verification crawl. But the report is still accepted immediately, not held pending.

### Verification Queue Architecture
Verification crawls are the highest-priority tier in the frontier queue:
```
frontier-verification   ← trust-but-verify jobs (check within 1-5 minutes)
frontier-high           ← popular products (hourly)
frontier-normal         ← medium interest (daily)
frontier-low            ← long tail (weekly)
```
Workers poll in priority order. Crawl tasks are short (~1-5 seconds per page fetch), so natural polling cycle handles priority without preemption. For burst scenarios (1,000 verification jobs during flash sale), dedicated worker pool guarantees verification throughput.

---

## 7. The Filtering Funnel — Not Every Report Triggers a Notification

### Volume at Each Stage
```
Stage 1: Raw price reports arrive (~5K-10K/sec peak)
  ↓ Most are duplicate prices (500 users viewing same AirPods at $179)
Stage 2: Price Update Service compares against current_price
  ↓ Only actual price CHANGES proceed (Δ ≠ 0)
Stage 3: CDC emits change event to Kafka (~60-300 events/sec)
  ↓ Price Change Worker queries subscriptions
Stage 4: Only users whose threshold ≥ new_price get matched
  ↓ Further filtered by last_notified_price (no re-notification)
Stage 5: Email notifications sent (~1-10M notifications/day total)
```

**Key design decision:** The `current_price` column on the Products table is the change detection gate. Only actual price differences produce events. Without this, the CDC pipeline would fire on every INSERT to the prices table (even duplicate prices from multiple extension users), overwhelming the notification pipeline.

**Two approaches to the gate:**
- **Option A (preferred):** Maintain `current_price` on Products table. UPDATE only when price differs. CDC on Products table fires only on actual value changes.
- **Option B:** Price Update Service does comparison + publishes to Kafka directly (dual-write). More control over what gets published, but introduces the dual-write failure window.

---

## 8. Time-Series Serving Deep-Dive — TimescaleDB

### Why TimescaleDB (Not Alternatives)

| Alternative | Why Rejected |
|---|---|
| **Plain Postgres** | B-tree over billions of rows → index bloat, no chunk pruning, slow time-range aggregation |
| **Cassandra** | Great write throughput but no server-side aggregation — can't do `avg(price) GROUP BY time_bucket` on the server. Would need to read all raw rows to application and aggregate there. |
| **ClickHouse** | Higher analytical perf, but separate system with different query language, different ops. TimescaleDB stays in Postgres ecosystem — same driver, same SQL, same tooling. |
| **InfluxDB** | Purpose-built TSDB but different query language (Flux/InfluxQL), separate system. |
| **Pre-aggregate only (discard raw)** | Loses query flexibility permanently. Can't recompute finer granularity from discarded data. Unlike Ad Click Aggregation where individual clicks have no user-facing value after aggregation, price points have potential value (lightning deal timing, glitch detection). |

### How TimescaleDB Works — Two Mechanisms

**Mechanism 1: Raw Query on Hypertables (On-the-Fly Aggregation)**

```sql
SELECT time_bucket('1 day', timestamp) AS date,
       avg(price), min(price), max(price)
FROM prices
WHERE product_id = 12345 AND timestamp > now() - interval '30 days'
GROUP BY 1 ORDER BY 1
```

This computes on the fly — scanning actual rows. Fast because of three structural properties:

1. **Chunk exclusion:** Hypertable auto-partitions into weekly chunks. Query for 30 days touches only ~4-5 chunks. All other chunks (months, years of history) never opened. Equivalent to Cassandra's partition pruning, but automatic.

2. **Compression:** Older chunks use columnar encoding. Only reads needed columns (timestamp, price). Skips everything else (product_metadata, etc.). Can be scanned without full decompression.

3. **Per-chunk B-tree indexing:** Index on `(product_id, timestamp DESC)` exists per chunk automatically. For a single product within one week's chunk: index seek → few hundred rows. Milliseconds per chunk.

For single product, 30 days: ~10K-50K rows from compressed chunks with index seek. Total: single-digit milliseconds.

**Mechanism 2: Continuous Aggregates (Pre-Computed)**

```sql
CREATE MATERIALIZED VIEW price_daily
WITH (timescaledb.continuous) AS
SELECT product_id,
       time_bucket('1 day', timestamp) AS day,
       avg(price), min(price), max(price)
FROM prices
GROUP BY product_id, time_bucket('1 day', timestamp);
```

TimescaleDB tracks which time buckets have been "dirtied" by new inserts. A background refresh policy (every 10 minutes) recomputes **only affected `(product_id, day)` buckets** — not all products, not all time ranges. Update cost per new price point: mark one daily bucket as dirty. No combinatorial explosion.

**How They Work Together:**
- **Recent data (last 24-48 hours):** query raw hypertable directly — small volume, fine-grained
- **Historical data (weeks to years):** query continuous aggregate — pre-computed daily averages, instantaneous
- **Weekly/monthly views:** aggregate FROM daily view at query time — `SELECT week, avg(daily_avg)` over 4-12 rows, instantaneous

One level of pre-computation, not N levels. Coarser granularities derived from daily at query time.

**Real-time aggregation mode:** TimescaleDB can serve pre-computed results for completed buckets and compute the current (incomplete) bucket on the fly, merging them transparently.

### Data Retention Policy
- Raw price points: 1 year (full resolution)
- Daily continuous aggregates: 5 years
- Beyond 5 years: dropped via TimescaleDB `drop_chunks` policy
- Rationale: users viewing 2-year chart see daily aggregates (fine for trends); users viewing last-week chart see individual data points (fine-grained)

---

## 9. Database Schema — Detailed

### Products Table (Postgres)
```sql
CREATE TABLE products (
    product_id    BIGINT PRIMARY KEY,
    amazon_id     TEXT UNIQUE NOT NULL,    -- ASIN (Amazon Standard Identification Number)
    product_url   TEXT NOT NULL,           -- for crawling
    title         TEXT,
    details       JSONB,                   -- flexible metadata (category, brand, etc.)
    current_price DECIMAL(10,2),           -- CHANGE DETECTION GATE
    priority      SMALLINT DEFAULT 2,      -- 1=high, 2=mid, 3=low (crawl tier)
    last_scraped  TIMESTAMPTZ,
    created_at    TIMESTAMPTZ DEFAULT now(),
    updated_at    TIMESTAMPTZ DEFAULT now()
);
```

**`current_price`** is the most important column architecturally. The Price Update Service compares every incoming price against it. If Δ=0 → no event emitted, only `last_scraped` updated. If Δ≠0 → UPDATE triggers CDC event into the notification pipeline. This is the gate that prevents the notification pipeline from being overwhelmed by duplicate prices from multiple extension users viewing the same product.

**`priority`** drives the crawler's scheduling tier. Can be computed from: number of active subscriptions, search frequency on our platform, historical price volatility. Recomputed periodically (nightly cron).

### Prices Table (TimescaleDB Hypertable)
```sql
CREATE TABLE prices (
    product_id  BIGINT NOT NULL,
    timestamp   TIMESTAMPTZ NOT NULL,
    price       DECIMAL(10,2) NOT NULL,
    source      SMALLINT NOT NULL,       -- 1=extension, 2=crawler
    reporter_id BIGINT,                  -- user_id if from extension, NULL if crawler
    created_at  TIMESTAMPTZ DEFAULT now()
);

-- Convert to hypertable with weekly chunks
SELECT create_hypertable('prices', 'timestamp',
    chunk_time_interval => INTERVAL '1 week');

-- Index created PER CHUNK automatically
CREATE INDEX idx_prices_product_time
    ON prices (product_id, timestamp DESC);
```

**`source` and `reporter_id`:** Track provenance for the trust-but-verify system. Extension reports (`source=1`) include the reporter's user_id for trust scoring. Crawler-verified data (`source=2`) has highest confidence. When a verification crawl confirms an extension report, this feeds back into the trust scoring system.

### Subscriptions Table (Postgres)
```sql
CREATE TABLE subscriptions (
    subscription_id     BIGSERIAL PRIMARY KEY,
    user_id             BIGINT NOT NULL REFERENCES users(user_id),
    product_id          BIGINT NOT NULL REFERENCES products(product_id),
    price_threshold     DECIMAL(10,2) NOT NULL,
    last_notified_price DECIMAL(10,2),       -- prevents re-notification on oscillation
    last_notified_at    TIMESTAMPTZ,
    created_at          TIMESTAMPTZ DEFAULT now(),
    updated_at          TIMESTAMPTZ DEFAULT now(),
    UNIQUE (user_id, product_id)              -- one subscription per user per product
);

CREATE INDEX idx_subs_product_threshold
    ON subscriptions (product_id, price_threshold);
```

**`last_notified_price`** prevents the oscillation problem: if price bounces $149 → $155 → $149, don't send the $149 notification twice. Only notify if new price < last_notified_price (or last_notified_price IS NULL for first notification).

**Index `(product_id, price_threshold)`:** Critical for the subscription matching query. B-tree stores values in sorted order with leaf nodes linked. Query does O(log n) seek to first matching entry, then walks linked list forward through all entries with threshold ≥ new_price. 50K subscribers with 30K matching: one seek (microseconds) + 30K consecutive reads (few milliseconds). **B-tree handles range queries natively — this was a session correction.**

**UNIQUE `(user_id, product_id)`:** Prevents duplicate subscriptions. One user, one alert per product.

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

## 10. Technology Selection — Full Tradeoff Matrix

### Storage Decisions

| Component | Choice | Why | Alternatives Rejected |
|---|---|---|---|
| Price time-series | **TimescaleDB** | Postgres-compatible, chunk exclusion, continuous aggregates, flexible time_bucket queries | Plain Postgres (index bloat), Cassandra (no aggregation), ClickHouse (separate system), InfluxDB (separate query lang) |
| Relational data | **Postgres** | JOINs for subscription matching, ACID for CRUD, B-tree range scans on price_threshold | NoSQL (no JOINs), TimescaleDB for everything (relational CRUD doesn't need time-series features) |
| Read cache | **None** | TimescaleDB serves single-product queries in ms. Cache adds invalidation complexity for negligible gain | Redis (unnecessary — point lookups, not fan-out reads) |

### Queue/Messaging Decisions

| Component | Choice | Why | Alternatives Rejected |
|---|---|---|---|
| Notification pipeline | **Kafka** (if multiple consumers) or **SQS** (if notifications only) | CDC → Kafka if future consumers exist. SQS simpler if single consumer. Best answer: "Start with SQS, migrate to Kafka when we need fan-out." | Redis Pub/Sub (fire-and-forget, no durability), Redis Streams (lacks Kafka's retention/partitioning at scale) |
| Frontier queue | **SQS** or **Kafka topics** | Pure task dispatch. SQS natural fit (visibility timeout). Kafka justified only if already running. | Redis List/BRPOP (no visibility timeout), Redis ZSET (no crash recovery) |
| Event propagation | **CDC (Debezium)** | Only committed DB changes produce events. Eliminates dual-write failure window. | Dual-write (crash between Kafka publish and Postgres write → phantom notification) |

### Why No Redis Anywhere in Price Tracker
- **Read path:** TimescaleDB handles point-lookup + time-range aggregation in ms. No fan-out pattern to justify pre-computed cache.
- **Write path:** Price Update Service writes directly to Postgres/TimescaleDB. No buffering needed at ~5-10K req/sec.
- **Subscription matching:** Postgres B-tree range scan handles it in 2-5ms. Redis ZSET would require separate lookup for `last_notified_price`.
- **Contrast:** News Aggregator needs Redis because 10,000:1 read:write ratio with millions concurrent users hitting same regional feeds. Generic Crawler uses Redis for operational concerns only (politeness Lua, DNS cache). Same tool name, completely different role (or no role) in each system.

---

## 11. Notification Pipeline Deep-Dive

### Why Event-Driven Over Polling
Initial design: 2-hour cron scans for price changes, checks subscriptions, sends emails. Problems:
- Users wait up to 2 hours (violates <1hr SLA)
- Expensive full-table scans every 2 hours
- Most scans find no changes (wasted work)
- Scale: scanning millions of subscriptions every 2 hours crushes the database

Event-driven flips the model: "something changed, here it is." Only actual price changes trigger processing.

[source: Price Tracking PDF §Deep Dive 3]

### CDC vs Dual-Write

**CDC (Debezium reading Postgres WAL):**
- Postgres UPDATE on `current_price` → WAL entry → Debezium captures → publishes to Kafka `price-changes` topic
- Only committed transactions produce events
- If Postgres write fails → no WAL entry → no event → no phantom notification
- Application code doesn't know Debezium exists — just writes to DB

**Dual-Write (application publishes to Kafka explicitly):**
- Price Update Service writes to Postgres AND publishes to Kafka in application code
- Advantage: can filter events (skip tiny fluctuations, batch rapid changes)
- Danger: if Kafka publish succeeds but Postgres write fails → phantom event → false notifications
- Ordering: must write to Postgres first (source of truth), then Kafka. But crash between the two = inconsistency.

**Verdict:** CDC for reliability. Source favors CDC. Can add application-level filtering on the Kafka consumer side if needed (ignore events where price change is < $0.50, for example).

### Subscription Matching Query
```sql
SELECT user_id, price_threshold, last_notified_price
FROM subscriptions
WHERE product_id = 12345
  AND price_threshold >= 149.00
  AND (last_notified_price IS NULL OR last_notified_price > 149.00)
```

**How the B-tree index processes this:**
1. **Seek:** O(log n) traversal of B-tree on `(product_id, price_threshold)` to first leaf entry where `product_id = 12345 AND price_threshold >= 149.00`
2. **Scan forward:** Walk doubly-linked leaf list through consecutive entries. All entries for product 12345 with threshold ≥ 149 are physically adjacent.
3. **Filter:** Apply `last_notified_price` condition as a post-filter on matching rows.

For 50K total subscribers, 30K matching: one seek + 30K reads = few milliseconds. No Redis needed.

### Notification Dedup
- `last_notified_price` on subscriptions table prevents re-notification on price oscillation
- Only notify if new_price < last_notified_price (or first notification)
- After sending notification: `UPDATE subscriptions SET last_notified_price = 149.00, last_notified_at = now() WHERE subscription_id = ?`

### Notification Batching (Prime Day)
During major sales events, a user subscribed to 10 products that all drop price gets 10 separate notifications. Product optimization: email service holds notifications per user for 30-60 second batching window → sends one consolidated "10 items on your watchlist dropped!" email. Reduces email volume, improves deliverability, better user experience.

---

## 12. Scalability Analysis — 10x Scenario

### What Doesn't Break
| Component | Why It Scales |
|---|---|
| Price Update Service | Stateless, behind load balancer. 10K peak req/sec → 5-10 instances. |
| TimescaleDB | Time-series scales with chunking + compression. More data → more chunks, same query performance per product. |
| Kafka | Partition by product_id, add partitions. Linear scaling. |
| Crawlers | Stateless, add instances. Throughput limited by Amazon rate limit, not our infrastructure. |

### What Breaks: Postgres Connection Pool
At 10x, four services compete for Postgres connections simultaneously:
- Price Update Service (UPDATE current_price)
- Subscription Service (INSERT subscriptions)
- Price Change Worker (subscription matching queries)
- Scheduler (scan products by next_crawl_time)

Connection pool (100-200 per Postgres instance) becomes the constraint. Workers wait in pool queue → cascading delays.

**Fix:**
1. **PgBouncer** in front of Postgres: multiplexes 1000s of application connections onto 100-200 DB connections
2. **Read replicas** for read-heavy queries: subscription matching + scheduler scans offloaded from primary. Writes (Price Update, Subscription CRUD) stay on primary. Replication lag (seconds) acceptable for async notification pipeline.

### Prime Day Burst: 100K Simultaneous Price Drops
```
100K products × subscription query (~5ms each) = 500 seconds serial
÷ 50 worker instances = 10 seconds per worker (parallel)
```
Different product_ids → no lock contention. Each query touches different B-tree leaves. Manageable.

### Viral Product: 1M Subscribers
Single product price drop → scan 1M subscription rows:
- B-tree scan: ~200ms-1s (100MB data at 100-500 MB/sec from buffer pool)
- In async background worker with 1-hour SLA → not a bottleneck
- Sending 1M emails: 10K-50K emails/sec → 20-100 seconds via email service queue

### Physical vs Logical Contention
Different product_ids = different rows = no logical contention. But queries share physical resources even when touching different rows:
1. **Connection pool** — finite pipes into database
2. **Buffer pool** — finite RAM; cold products' data may require disk I/O
3. **Disk I/O bandwidth** — hundreds of concurrent scans compete for IOPS
4. **CPU** — serializing millions of result rows simultaneously

This only matters when concurrent load × data volume per query exceeds physical resources. For Price Tracker's math, it doesn't exceed them under normal conditions. Only in extreme scenario (hundreds of viral products with millions of subscribers all dropping simultaneously) would you need to offload to Redis or partition the subscriptions table.

---

## 13. Reliability & Failure Modes

### Component Failure Summary
| Component | Impact | Recovery | User Notices? |
|---|---|---|---|
| Price Update Svc | Extension reports retry (HTTP backoff) | Stateless, LB routes to survivors | No |
| Crawler worker | URL reappears in queue | Visibility timeout / uncommitted offset | No |
| Kafka | Notifications stop. Reads unaffected | Debezium resumes from WAL, workers from offsets | Notifications delayed |
| Email service | Notifications queue up | Drain backlog on recovery | Notifications delayed |
| TimescaleDB | Price chart queries fail | Failover to standby (10-30s) | Brief chart errors |
| Postgres primary | All Postgres-dependent services affected 10-30s | Promote replica via Patroni | Brief errors, possible duplicate notification |

### Postgres Failover — The Hardest Case

**Timeline:** Primary crashes → health check detects (0-5s) → promote replica (5-10s) → app reconnects (10-20s) → operational (20-30s).

**Replication lag risk:** Replica may be a few hundred milliseconds behind. If the last UPDATE to `current_price` hadn't replicated, the new primary has the old price. When the same price is reported again, it's treated as a new change → possible duplicate notification.

**Impact assessment:** Duplicate email about a price drop. Annoying, not harmful. `last_notified_price` mitigates most duplicates, but that column was also on the old primary. For a price tracker, this is acceptable (contrast: Payment System needs synchronous replication because a lost write = real financial harm).

### CDC Reliability
CDC (Debezium reading WAL) provides the critical guarantee: **only committed DB changes produce events**. If Postgres write fails mid-transaction → transaction rolls back → nothing in WAL → Debezium emits nothing → no phantom notification. This eliminates the dual-write failure window entirely.

---

## 14. Communication Patterns

### Three Boundaries, Three Patterns
| Boundary | Pattern | Why |
|---|---|---|
| Extension → Price Update Svc | **Async with sync acknowledgment** (202 Accepted) | Extension user doesn't need to wait for full pipeline. Processing happens after response. |
| Price change → Notification | **Fully async, event-driven** (CDC → Kafka → workers) | Producer (Postgres) doesn't know its consumers. Decoupled, extensible. New consumers added without changing write path. |
| Client → Price History | **Fully synchronous** request-response | User staring at empty chart, needs data now. |

### Anti-Patterns Avoided
1. **Synchronous chain:** Making extension wait for full pipeline → slow browsing for zero user value
2. **Polling where events exist:** 2-hour cron scanning vs CDC pushing changes as they happen
3. **Dual-write:** Two independent systems (Postgres + Kafka) that can get out of sync during failures

---

## 15. Remaining Gaps & Staff-Level Concerns

1. **Amazon anti-scraping countermeasures** — CAPTCHAs, IP blocking, user-agent detection, page structure changes. Mitigations: rotating proxy pools, residential IPs, headless browser rendering, extraction failure monitoring. [source: Price Tracking PDF §Staff]
2. **Extension data privacy** — behavioral data (which products users browse). `reporter_id` should be anonymized or use one-way hash. [source: Price Tracking PDF §Staff]
3. **Page structure changes** — Amazon changes HTML → extraction breaks silently. Need monitoring: failure rate spike → alert + pause notifications until parser fixed.
4. **New product with single data point** — UI must handle "insufficient data for chart" gracefully.
5. **Unsubscribe race condition** — user unsubscribes between price change and email delivery → receives unwanted email. Trivially low impact.
6. **Detection latency for long tail** — low-priority crawl tier (weekly) + few extension users → days before change detected. Accepted trade-off: crawl budget vs detection latency.

---

## 16. Cross-Area Links

| Pattern | Where It Recurs |
|---|---|
| CDC → Kafka → derived stores | Area 10 (Ad Click), Area 11 (Payments), Area 18 (Tinder), News Aggregator |
| Time-series storage + aggregation | Area 9 (Metrics Monitoring) — same TSDB pattern |
| Priority queue with separate topics | Area 21 (Job Scheduler), Generic Crawler |
| Trust / validation of untrusted input | Area 12 (eBay bid validation) |
| Threshold matching at scale | Area 12 (Robinhood stock alerts) — different throughput → different tool |
| Crawl politeness / rate limiting | Area 1 (Rate Limiter), Generic Crawler (Redis Lua) |
| Source-of-truth + derived view | Area 7 (Leaderboard MySQL+Redis), Area 5 (Chat inbox+Pub/Sub) |
| Buffer pool / physical contention | Area 24 (Scaling Reads), Area 18 (Yelp) |

---

## 17. Design Evolution (Whiteboard Narrative)

```
V1: Naive crawler                    → 15+ years per pass, infeasible
V2: Priority-tiered crawling         → Pareto-based, covers popular products
V3: Chrome extension crowd-sourcing  → passive collection for popular, crawler for long tail
V4: Trust-but-verify validation      → accept fast, verify suspicious reports with priority crawls
V5: Event-driven notifications       → CDC replaces 2-hr polling cron, meets <1hr SLA in seconds
V6: TimescaleDB for price history    → <500ms flexible time-series queries, continuous aggregates
V7: Scaled architecture              → PgBouncer + read replicas + notification batching
```
