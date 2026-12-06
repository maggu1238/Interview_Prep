# Price Tracker (CamelCamelCamel) — Revision Notes

**Area:** 2 (Web Crawler & Scraping) · **Difficulty:** Medium · **Session:** Dec 2026

---

## One-Line Summary
Track 500M Amazon product prices via crowd-sourced Chrome extension + priority-tiered crawler, serve <500ms time-series charts, deliver <1hr threshold-based notifications via CDC pipeline.

---

## Requirements (Memorize)

| | Functional | Non-Functional |
|---|---|---|
| **Core** | 1. View price history (website/extension) | 1. Availability >> consistency |
| | 2. Subscribe to price drops with threshold | 2. 500M Amazon products |
| | | 3. <500ms price history queries |
| | | 4. <1hr notification from price change |
| **Out of scope** | Search/discover products, multi-retailer comparison | Strong consistency, sub-minute real-time |

---

## Key Numbers

| Metric | Value |
|---|---|
| Products | 500M (bounded, growing ~3K/day) |
| Extension users | 1M active |
| Amazon rate limit | ~1 req/sec/IP |
| Extension report QPS (peak) | ~5K-10K |
| Price changes per day | ~5-25M (1-5% of products) |
| Price history query latency | ~5ms (single product, 30-day daily) |
| Subscription match query | ~2-5ms (B-tree range scan, 50K subscribers) |
| End-to-end notification latency | ~15 seconds (well under 1hr SLA) |

---

## Architecture — Four Layers

### Layer 1: Collection (Write Path) — Two Channels
- **Chrome Extension (passive):** 1M users browsing Amazon → extension reads price from DOM → POST /prices/report → 202 Accepted → Price Update Service processes async
- **Server-Side Crawler (active):** Scheduler (priority tiers: high=hours, mid=daily, low=weekly) → Frontier Queue (SQS or Kafka topics) → Crawler workers (~1 req/s/IP) → POST /internal/prices/update
- Both converge at **Price Update Service** which owns validation (trust-but-verify)

### Layer 2: Storage — Two Databases Split by Access Pattern
- **TimescaleDB** — prices (hypertable, weekly chunks, continuous daily aggregate, B-tree on `(product_id, timestamp DESC)`)
- **Postgres** — products (with `current_price` for change detection), subscriptions (with `last_notified_price` for dedup), users

### Layer 3: Serving (Read Path)
- Client → API Gateway → Price History Service → TimescaleDB `time_bucket` query → JSON response
- No Redis cache needed — TimescaleDB handles single-product queries in milliseconds

### Layer 4: Notification (Async Pipeline)
- Price change detected → UPDATE `current_price` on products table → CDC (Debezium/WAL) → Kafka `price-changes` → Price Change Worker → query subscriptions `WHERE product_id = ? AND threshold >= new_price AND (last_notified_price IS NULL OR > new_price)` → Email Service

---

## Five Key Design Decisions (Tradeoffs to Articulate)

### 1. Chrome Extension as Crowd-Sourced Collection
- **Why:** Amazon rate limit makes server-only crawling infeasible at 500M scale (15+ years per pass with one IP)
- **Trade:** Introduces untrusted data channel → requires validation layer
- **Staff insight:** The extension isn't just a UI feature — it's the primary data collection mechanism

### 2. Trust-But-Verify (not Consensus)
- **Why:** Asymmetric harm — delaying real price drops (missed deals, irrecoverable) is worse than accepting occasional fake drops (correction within minutes, recoverable)
- **How:** Accept immediately, apply suspicion score (drop %, reporter trust, subscriber count), queue priority verification crawl if suspicious
- **Alternative rejected:** Consensus (wait for N users to agree) — too slow for niche products, flash sales expire

### 3. TimescaleDB (not plain Postgres, not Cassandra, not ClickHouse)
- **Why:** User-controlled time-range aggregation queries need flexible `time_bucket` with chunk exclusion
- **Plain Postgres rejected:** B-tree over billions of rows → index bloat, no chunk pruning
- **Cassandra rejected:** No server-side aggregation (can't do `avg(price) GROUP BY time_bucket`)
- **ClickHouse rejected:** Higher analytical perf but separate system; TimescaleDB stays in Postgres ecosystem

### 4. CDC over Dual-Write for Notifications
- **Why:** Dual-write creates failure window — Kafka publish succeeds but Postgres write fails → phantom notification about a price drop that didn't persist
- **CDC guarantee:** Only committed DB changes produce events. No phantom notifications.

### 5. No Redis in Read Path
- **Why:** TimescaleDB serves single-product queries in milliseconds. Redis cache adds invalidation complexity for negligible gain
- **Contrast with News Aggregator:** News Agg needs Redis because 10,000:1 read:write ratio with millions of concurrent users hitting same regional feeds. Price Tracker's point lookups are fundamentally different from feed reads.

---

## Schemas (Quick Reference)

```sql
-- Products (Postgres)
products(product_id PK, amazon_id UNIQUE, product_url, title, details JSONB,
         current_price, priority, last_scraped, created_at, updated_at)

-- Prices (TimescaleDB hypertable, chunk_time_interval = 1 week)
prices(product_id, timestamp, price, source, reporter_id, created_at)
IDX: (product_id, timestamp DESC)

-- Subscriptions (Postgres)
subscriptions(subscription_id PK, user_id FK, product_id FK, price_threshold,
              last_notified_price, last_notified_at, created_at, updated_at)
IDX: (product_id, price_threshold)
UNIQUE: (user_id, product_id)
```

---

## APIs (Quick Reference)

```
POST /prices/report              → 202 (extension, async processing)
POST /internal/prices/update     → 200 (crawler, service-to-service)
GET  /products/{id}/prices?period=30d&granularity=daily  → price chart data
POST /subscriptions              → 201 (threshold alert)
```

---

## Scaling (10x Scenario)

| Component | Breaks? | Why / Fix |
|---|---|---|
| Price Update Service | No | Stateless, add instances (5-10 at 10K peak req/sec) |
| TimescaleDB | No | Time-series scales well with chunking + compression |
| Kafka | No | Partition by product_id, add partitions |
| Crawlers | No | Stateless, add instances |
| **Postgres** | **Yes** | Connection pool exhaustion (4 services competing). Fix: PgBouncer + read replicas for subscription matching and scheduler scans |
| Email service | Burst | 1M subscribers on viral product → 20-100s drain time. Fix: message queue + notification batching (30-60s window per user) |

---

## Failure Modes (Quick Reference)

| Failure | Impact | Recovery |
|---|---|---|
| Price Update Service | Extension retries | Stateless, LB routes to survivors |
| Crawler worker | URL reappears in queue | Visibility timeout / uncommitted offset |
| Kafka down | Notifications stop, reads unaffected | Debezium resumes from WAL, workers from offsets |
| Postgres primary | 10-30s outage, possible duplicate notification | Promote replica via Patroni; `last_notified_price` mitigates most dupes |
| TimescaleDB | Price chart queries fail, notifications unaffected | Failover to standby |

**Key principle:** CDC eliminates dual-write failure window. Only committed DB changes produce events → no phantom notifications.

---

## Gotchas to Name in Interview

1. **Amazon anti-scraping** — CAPTCHAs, IP blocking, page structure changes. Mitigation: rotating proxies, extraction failure monitoring, parser versioning.
2. **Extension data privacy** — behavioral data (which products users browse). Anonymize reporter_id.
3. **Detection latency for long tail** — low-priority products with few extension users may have days-long detection delay. Accepted trade-off.
4. **Data retention** — raw points 1 year, daily aggregates 5 years via TimescaleDB retention policies.
5. **New product with single data point** — UI must handle "insufficient data for chart" gracefully.

---

## Cross-Area Links

| Pattern | Where It Recurs |
|---|---|
| CDC → Kafka → derived stores | Area 10 (Ad Click), Area 11 (Payments), Area 18 (Tinder), News Aggregator |
| Time-series storage + aggregation | Area 9 (Metrics Monitoring) — same TSDB pattern |
| Priority queue with separate topics | Area 21 (Job Scheduler), Generic Crawler |
| Trust / validation of untrusted input | Area 12 (eBay bid validation) |
| Threshold matching at scale | Area 12 (Robinhood stock alerts) — different throughput → different tool |
| "Start simple, add complexity when math proves you need it" | Everywhere — the anti-pattern of reaching for heavier tools |

---

## Design Evolution (Whiteboard Narrative)

```
V1: Naive crawler (bad)         → 15+ years per pass, infeasible
V2: Priority-tiered crawling    → Pareto-based, covers popular products
V3: Chrome extension crowd      → passive collection, crawler for long tail + verification
V4: Event-driven notifications  → CDC replaces 2-hr polling cron
V5: TimescaleDB                 → <500ms flexible time-series queries
V6: Scaled                      → PgBouncer + read replicas + notification batching
```
