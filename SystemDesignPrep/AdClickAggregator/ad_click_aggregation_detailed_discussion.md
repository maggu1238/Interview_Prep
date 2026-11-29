# Ad Click Aggregation — Detailed Discussion Notes

**Area 10 | Coaching Concept-First | Sources: Hello Interview (Evan King), Alex Xu V2 Ch06**

---

## 1. Why This Problem Is Hard

Ad click aggregation is a **write-heavy event-aggregation pipeline** where click counts are tied directly to **billing**. This creates a fundamental tension:

- **Correctness is a money problem.** Overcounting → advertiser overpays and disputes. Undercounting → platform loses revenue. Even 0.1% error across billions of clicks = millions of dollars.
- **Low latency matters.** Advertisers need near-real-time dashboards (within minutes) to react to campaign performance.
- **Correctness and low latency are in tension** — and this tension drives every architectural decision.

The system is massively write-heavy: 10K–50K clicks/sec inbound vs. a few hundred advertiser dashboard queries/sec on the read side.

---

## 2. Why Querying Raw Events Fails

### The naive approach

Store every raw click in a database, let advertisers query with GROUP BY:

```sql
SELECT COUNT(*), COUNT(DISTINCT user_id)
FROM click_events
WHERE ad_id = 123
  AND timestamp BETWEEN '2:00' AND '2:05'
```

### Why it breaks

**Write side:**
- A single Postgres primary tops out at ~5–10K simple inserts/sec with good tuning.
- At 50K peak CPS, a single node can't survive the write load.
- Read replicas don't help — writes all go to the primary.

**Read side:**
- Even with an index on `(ad_id, timestamp)`, the DB seeks to the right position (O(log N)) but then **walks every matching row** to count them. 50K clicks in 5 minutes = 50K row reads.
- Postgres stores rows in heap pages in **insertion order**, not sorted by index. The index gives 50K pointers to potentially different disk pages → **random I/O**, orders of magnitude slower than sequential reads.
- After a week: 700M rows. The query goes from slow to unusable.
- Multiple advertisers refreshing dashboards = hundreds of concurrent aggregation queries competing with writes for buffer pool and disk I/O.

**Core problem:** aggregation cost is paid at query time, every time. If 20 advertisers ask the same question, you compute COUNT 20 times. Work is O(clicks), not O(1).

### The sharding trap

Sharding by ad_id helps write throughput but makes cross-ad queries worse. "Top 100 most clicked ads" requires scatter-gather across all shards — query coordinator waits on slowest shard (tail latency), merging huge intermediate result sets.

---

## 3. The Core Insight: Pre-Aggregate on the Write Path

Instead of aggregating at read time, **pre-aggregate on the write path** — count clicks as they arrive, store the result so queries just look up a number.

Same tradeoff as fan-out-on-write in news feed (Area 4): make writes slightly more expensive, reads become trivially cheap.

**Before (raw):** 50,000 rows for ad 123 in one minute
**After (pre-aggregated):** 1 row: `{ad_id: 123, minute: 14:00, click_count: 50000, unique_users: 41200}`

Five-minute query reads 5 rows instead of 250,000. O(time-range) instead of O(clicks).

---

## 4. Entities / Data Model

### Raw Click Event

```json
{
  "impression_id": "abc-123-def",
  "ad_id":         "ad_456",
  "user_id":       "user_789",
  "event_time":    1718460058,
  "ip":            "207.148.22.22",
  "country":       "USA",
  "device_type":   "mobile"
}
```

**Why each field:**
- `impression_id`: idempotency key. Each ad render gets a fresh UUID. Double-tap or replay → same impression_id → dedup. Retargeting (same ad shown again later) → new impression_id → counts. This is NOT the user_id — user_id + ad_id would kill legitimate retargeting.
- `ad_id`: what we aggregate by.
- `user_id`: for COUNT(DISTINCT) and fraud detection, NOT the dedup key.
- `event_time`: client-side timestamp. Flink windows by this (more accurate for billing than processing time).
- `ip`, `country`, `device_type`: filter dimensions for advertiser queries ("US mobile clicks only"). Country derived from IP via geo-lookup at ingestion time.

HMAC signature is verified at Click Processor and discarded — it's a gate, not stored data.

### Aggregated Data — Base

```
ad_id:        "ad_456"
click_minute: "2025-06-15T14:00"
click_count:  50000
unique_users: 41200
```

One row per ad per minute.

### Aggregated Data — With Filter Dimensions (Star Schema)

```
ad_id: "ad_456", click_minute: "14:00", country: "USA", click_count: 30000
ad_id: "ad_456", click_minute: "14:00", country: "GBR", click_count: 12000
ad_id: "ad_456", click_minute: "14:00", country: "others", click_count: 8000
```

One row per ad × minute × filter dimension. Tradeoff: more rows (combinatorial explosion) but queries against any dimension are a key lookup. 2M ads × 3 countries × 3 device types = 18M rows per minute worst case. [source: Xu Tables 9-10, "star schema"]

### Top-N Table

```json
{
  "window_size": 1,
  "update_time_minute": "2025-06-15T14:00",
  "most_clicked_ads": ["ad_456", "ad_789", "ad_012"]
}
```

Pre-computed by Flink's Reduce step. Single row lookup at query time.

---

## 5. API Endpoints

### POST /v1/ads/{ad_id}/click — click tracking

```
Body: { impression_id, signature, event_time }
Response: HTTP 302 → advertiser's landing page
```

Server-side redirect: user never touches advertiser URL directly, guaranteeing tracking. Click Processor validates HMAC, dedup-checks via Redis, writes to Kafka, redirects user.

### GET /v1/ads/{ad_id}/aggregated_count — per-ad metrics

```
Params: from (long), to (long), filter (string, optional)
Response: { ad_id, count }
```

Reads pre-aggregated rows from OLAP DB. Sums a handful of rows (one per minute in range).

### GET /v1/ads/popular_ads — top N most clicked

```
Params: count (int), window (int, minutes), filter (string, optional)
Response: { ad_ids: [...] }
```

Lookup against pre-computed top-N table. No aggregation at query time.

---

## 6. Scale & Capacity Numbers (Xu's scale)

| Metric | Value | Derivation |
|---|---|---|
| Active ads | 2M | Given |
| Avg clicks/sec | 10K | 1B / 86,400 |
| Peak clicks/sec | 50K | 5× average |
| Clicks/day | ~1B | Given |
| Event size | ~0.1 KB | impression_id + ad_id + user_id + timestamp + ip + country |
| Daily raw storage | ~100 GB | 1B × 0.1 KB |
| Monthly raw storage | ~3 TB | 100 GB × 30 |
| Kafka peak throughput | 5 MB/sec | 50K × 0.1 KB (trivial for Kafka) |
| Redis dedup cache | ~16 GB | 1B impressions × 16 bytes, 24h TTL |
| Growth | 30% YoY | Doubles every ~3 years |

---

## 7. The Streaming Architecture — Derived from First Principles

### The derivation (Shubham's reasoning)

1. Can't query raw DB with GROUP BY → too slow, O(clicks) per query
2. Need to pre-aggregate on the write path → count as clicks arrive
3. Clicks arrive in bursts → need a buffer to absorb spikes → **Kafka**
4. Partition Kafka by ad_id → ordering guarantee, one consumer per ad set
5. Consumer accumulates counts in memory per ad per minute → **Flink (tumbling window)**
6. At window close, flush aggregated count to database → **OLAP DB**

### Pipeline

```
Browser click → Click Processor → [HMAC verify] → [Redis dedup] → Kafka → Flink → OLAP DB
                                                                      ↓
                                                               Raw → S3 (archive)
                                                                      ↓
                                                               Spark reconciliation
```

### Evolution of approaches (interview progression)

**Bad:** Store raw events, query with GROUP BY → breaks at scale.

**Good:** Batch pre-aggregation. Raw → Cassandra. Cron triggers Spark every N minutes → OLAP. Works but minutes of delay, traffic spikes cause cascading batch delays.

**Great:** Real-time streaming. Raw → Kafka → Flink → OLAP. Near-real-time with configurable flush intervals.

### Why Flink over raw Kafka consumers

Building on raw Kafka consumers requires reinventing: windowed aggregation with event-time semantics, watermarks for late events, exactly-once guarantees, fault tolerance with state recovery. Flink provides all of this natively.

---

## 8. Event Time vs Processing Time

| | Event Time | Processing Time |
|---|---|---|
| What | When user clicked (client clock) | When Flink received event (server clock) |
| Accuracy | High — reflects real user behavior | Low — network delays shift events to wrong buckets |
| Reliability | Client clock might be wrong/faked | Server controls clock, reliable |
| Recommendation | **Use this** for billing accuracy | Useful for debugging only |

A network hiccup delaying 10K clicks by 30 seconds misattributes all of them to the wrong bucket. For billing, that's unacceptable. Client-clock-tampering risk is mitigated by HMAC-signed impression IDs.

---

## 9. Watermarks — Handling Late Events

### The borderline problem

Click at 2:00:58, arrives at Flink at 2:01:03. If Flink closed the [2:00–2:01) window at 2:01:00 by wall clock, click gets missed or lands in wrong bucket.

### Watermarks

A watermark is Flink's declaration: "I believe I've received all events with event time ≤ this value."

```
watermark = max(event_time seen so far) - allowed_lateness
```

With `allowed_lateness = 15 seconds`:

```
2:01:00  Clock hits 2:01, watermark = 2:00:47 → window stays OPEN
2:01:03  Click arrives, event_time = 2:00:58 → lands in [2:00-2:01) ✓
2:01:25  Later events advance watermark past 2:01:00 → window CLOSES, flush
```

### Very late events (hours late)

Don't solve in streaming layer. Accept "fast, mostly-correct" results. Reconciliation batch catches drift. This is the Lambda architecture principle.

### Watermark tradeoff

Long watermark → catches more late events, but adds latency (windows stay open longer).
Short watermark → lower latency, but more missed late events.
Both sources say: ~15 seconds is reasonable, reconciliation handles the rest.

---

## 10. Dedup via Redis — Complete Flow

### Why duplicates happen

- Network retries (browser resends POST on timeout)
- Double-tap (user clicks twice quickly)
- Malicious replay (captured request replayed)
- Infrastructure retries (Kafka ack lost, processor retries write)

### Step 1: Impression ID born at ad render time

Ad Placement Service generates fresh UUID per ad render. Every render gets its own ID — even same user seeing same ad again (retargeting). This is the idempotency key for the entire system.

### Step 2: HMAC signing

```
signature = HMAC-SHA256(secret_key, impression_id + ad_id)
```

Signs impression_id TOGETHER with ad_id → binds impression to specific ad. Prevents fabricated IDs and cross-ad replay. Microsecond-fast (single hash, no asymmetric crypto).

### Step 3: Three-gate validation at Click Processor

```
Gate 1: HMAC verify (CPU only)
  └── FAIL → 403 Forbidden

Gate 2: Redis GET "impression:{impression_id}"
  └── EXISTS → duplicate, silently drop (still redirect user)

Gate 3: Kafka.produce(click event)    ← KAFKA FIRST
  then  Redis SET "impression:{id}", TTL=24h    ← REDIS SECOND
```

### Why Kafka-first, Redis-second (critical ordering)

**If Redis-first, Kafka-fails:** impression marked "seen" but click never recorded → **lost forever** (unrecoverable).

**If Kafka-first, Redis-fails:** click is in Kafka (safe!), but impression not marked → possible future duplicate → **recoverable** via reconciliation.

**Principle: bias toward occasional duplicates over lost clicks.** Duplicates are recoverable; lost clicks are not.

### Redis data model

```
Key:   "impression:{impression_id}"
Value: 1 (existence check only)
TTL:   24 hours
```

16 GB footprint at 1B impressions/day. Fits single Redis instance. Run Redis Cluster with replica + persistence (RDB/AOF) for availability.

### Redis outage strategy: fail open

Accept all clicks during outage (no dedup check). Raw events in Kafka have impression_ids — reconciliation job dedupes after the fact via GROUP BY impression_id.

### What this does NOT catch

- **Click fraud:** bot farm generating thousands of legitimate impressions, each clicked once. Every ID unique, every HMAC valid. Needs ML-based fraud detection (out of scope).
- **Very late duplicates:** retry after 24h TTL expires (extremely unlikely). Reconciliation handles.

---

## 11. Database Choice — Why OLAP Wins

### Requirements for aggregated data store

- **Writes:** periodic bursts (Flink flushes every minute, up to 33K upserts/sec)
- **Reads:** range scans with column aggregation ("clicks for ad 123, minute by minute, 24 hours")
- **Filtering:** multi-dimensional (country, device, campaign)

### Why not Postgres (row-oriented)

Stores all columns contiguously per row. Query needing only click_count still reads ad_id, country, device_type → wasted I/O (6× more data from disk than needed). At billions of rows, adds up. MVCC/row-locking overhead unnecessary for bulk upserts.

### Why not Cassandra

Write-optimized (LSM), good for raw events. But no native SUM/COUNT/GROUP BY (must aggregate client-side), and multi-dimensional filtering requires rigid compound keys or slow secondary indexes. Using Cassandra for analytical queries is "using a screwdriver as a hammer."

### Why OLAP (ClickHouse, Druid, Snowflake)

**Columnar storage:** each column stored as separate file. SUM(click_count) reads only click_count column — never touches other columns.

**Extreme compression:** same-type values stored sequentially → dictionary encoding, run-length encoding, delta encoding. 5–10× compression ratios → more fits in memory, fewer disk reads.

**Vectorized execution:** batches of column values loaded into CPU cache lines, processed with SIMD instructions. 10–100× faster than row-at-a-time for analytical queries.

### Best fits

ClickHouse or Druid for sub-second real-time analytics dashboards. Snowflake/Redshift/BigQuery for heavier batch analytics where a few seconds of latency is acceptable.

### TSDB vs OLAP

TSDBs (InfluxDB, TimescaleDB) work for low-cardinality single-metric time-range queries. Our system: 2M ad_ids × multiple filter dimensions = high cardinality, multi-dimensional → OLAP wins. Mention TSDB as defensible if interviewer constrains to simple per-ad queries.

---

## 12. Hot Shard Problem

### Scenario

Nike Super Bowl ad: 50K clicks/sec on one ad_id → all go to one Kafka partition → one Flink consumer overwhelmed → events back up → latency spikes → potential data loss.

**Same pattern as:** Tinder celebrity profiles (Area 18), Gaming Leaderboard viral games (Area 7).

### Why "add more partitions" doesn't work

Partitioning guarantee IS the point. All clicks for ad_456 must go to same partition for correct counting without cross-consumer coordination.

### HI approach: virtual sub-partitions

For hot ads (known via ad spend or real-time detection):

```
Normal:  partition_key = "ad_456"
Hot:     partition_key = "ad_456:" + rand(0,9)  → spread across 10 partitions
```

10 Flink consumers each aggregate a slice. On OLAP write, strip suffix → original ad_456 key. OLAP upsert-with-SUM merges concurrent writes correctly. Clean for query performance.

### Xu approach: dynamic resource allocation

Overloaded aggregate node requests additional workers from resource manager (YARN-like). Node splits events across workers, local Reduce merges results. More complex, handles unpredictable hotspots.

### Interview recommendation

Lead with partition-key-split (simple). Mention dynamic allocation as alternative for unpredictable hotspots.

---

## 13. Fault Tolerance

### Kafka broker failure

Replication factor 3, leader failover to replica (seconds). `acks=all` ensures data on all in-sync replicas. 7-day retention enables downstream replay.

### Flink consumer failure — the checkpointing debate

In-memory state (running counts) lost on crash. Recovery: new node reads last committed offset, replays from Kafka.

**Xu:** periodic snapshots (checkpointing) of Flink state to S3/HDFS. New node loads snapshot + replays since.

**HI's counter-argument:** for 1-minute windows, max loss is 1 minute of counts. Replaying ~3M events from Kafka takes seconds. Checkpointing overhead not worth it.

**Seniority signal:** proposing checkpointing without considering window size is a "well-studied but not thoughtful" tell. Ask: "is the overhead justified given window size?"

**When checkpointing IS needed:** large windows (7-day sliding window) where replaying a week from Kafka is catastrophic.

### Exactly-once semantics

**The problem:** Flink processes events 100-110, writes to OLAP. Crashes before committing offset 110.

- Offset committed first, OLAP write fails → events **lost**
- OLAP written first, offset not committed → events **double-counted**

**Solution:** atomic transaction wrapping OLAP write + offset commit + upstream ack. Flink's two-phase commit with Kafka's transaction API.

**Pragmatic view (HI):** without formal exactly-once, worst case is re-counting 1 minute. Reconciliation corrects within hours. Formal setup adds latency and operational complexity.

### Redis failure → fail open (reconciliation dedupes later)

### OLAP failure → replication; data regenerable from Kafka/reconciliation

---

## 14. Reconciliation — Lambda vs Kappa

### Why it's needed

Streaming path (Flink) optimized for speed, not perfect correctness. Sources of drift: very late events past watermark, Flink crashes, code bugs, Redis outage allowing duplicates.

### How it works

Separate Kafka consumer group sinks raw events to **S3** via Kafka Connect S3 Sink Connector (zero load on Flink).

**Two copies of truth:**
1. OLAP DB — fast, possibly slightly wrong (speed layer)
2. S3 raw archive — complete, immutable (batch layer)

**Spark batch job** (hourly or daily): reads raw from S3 → dedup by impression_id → re-aggregate from scratch → compare with OLAP → overwrite mismatches.

### Lambda vs Kappa

| | Lambda | Kappa |
|---|---|---|
| Speed layer | Flink (real-time) | Flink (real-time) |
| Batch layer | Spark (separate codebase) | Flink replay (same codebase) |
| Codebases to maintain | Two (risk of divergence) | One |
| Operational complexity | Higher (two engines) | Lower (one engine, two modes) |

HI uses Lambda (Spark reconciliation). Xu describes Kappa (replay through same Flink pipeline via dedicated recalculation Flink job). Mention both in interview, explain tradeoff.

---

## 15. Top-N Computation: Map → Aggregate → Reduce

### Three-stage DAG (runs continuously inside Flink)

**Stage 1 — Map:** Routes each click to correct Aggregate node via `hash(ad_id) % num_nodes`. Ensures all clicks for one ad_id go to one node. Also handles cleaning/normalization.

**Stage 2 — Aggregate:** Each node maintains:
- Hash map `{ad_id → count}` for all its ad_ids (in-memory, ~60 MB per node at 600K ads)
- At window close, extracts **local top-N** using min-heap:

```
min_heap = MinHeap(capacity=100)
for (ad_id, count) in counts:
    if heap.size < 100: heap.push((count, ad_id))
    elif count > heap.peek(): heap.pop(); heap.push((count, ad_id))
emit heap contents → Reduce node
```

O(M log N) where M = distinct ad_ids on node. With M=600K, N=100: fast.

**Stage 3 — Reduce:** Receives local top-N lists from ALL Aggregate nodes. Merges into global top-N:

```
all_candidates = concat(all local top-100 lists)  // e.g., 20 nodes × 100 = 2,000 candidates
global_top_100 = nlargest(100, all_candidates, key=count)
```

Writes single row to OLAP/top-N table.

### Correctness guarantee

Global top-N can only contain ads that appear in at least one node's local top-N. Proof: each ad_id lives on exactly one node (hash partitioning). If ad X has global rank ≤ N, all its clicks are counted on one node where it also has rank ≤ N in that node's local ranking.

### Data narrowing

2M ads across 20 nodes → each emits 100 → Reduce processes 2,000 candidates. Dramatic reduction from 2M.

### Sliding window variant

"Top ads in last 5 minutes, updated every minute": maintain per-ad counts for each of last 5 minute-windows. At each slide, add new minute, drop oldest. Top-N heap over summed counts. More memory (5× state) but avoids redundant recomputation. Flink's sliding window operator handles natively.

### Connection to Area 7 (YouTube Top-K)

Same MapReduce pattern. Difference: YouTube Top-K used **count-min sketch** (probabilistic, sub-linear memory) for massive video_id cardinality. Ad Click uses **exact hash map counts** because 2M ads fits in memory (~60 MB). At 1B+ distinct IDs, count-min sketch becomes relevant.

---

## 16. Scaling End to End

| Component | At 50K peak CPS | Solution |
|---|---|---|
| Click Processor | Stateless, ~10ms/req | Horizontal auto-scale (~500 instances) |
| Kafka | 5 MB/sec (trivial) | Pre-allocate partitions, virtual sub-partitions for hot ads, topic sharding by geo/business |
| Flink | One task per partition | Scales with partition count, ~10 MB state per task |
| OLAP DB | Analytical queries | Shard by advertiser_id (co-locate advertiser's ads), managed solutions auto-scale |
| Redis | ~100K ops/sec | Single instance sufficient, cluster + replicas for HA |

### Kafka operational notes

- Pre-allocate partitions: changing count in production causes rebalancing, temporarily breaks ad_id → partition mapping.
- Topic physical sharding by geography (topic_north_america, topic_europe) or business type (topic_web_ads, topic_mobile_ads): increases throughput, reduces rebalance time, but adds operational complexity.
- Consumer rebalance with hundreds of consumers can take minutes. Add consumers during off-peak.

### Hierarchical pre-aggregation

Nightly cron rolls up minute → hourly → daily tables:
- "Last 7 days" → 7 rows from daily table (not 10,080 from minute table)
- "Last 3 hours" → 3 rows from hourly table
- Drill into specific minute → minute table

Same concept as caching: trade storage for speed on common access patterns.

---

## 17. Source Divergences

| Dimension | Hello Interview | Alex Xu V2 Ch06 |
|---|---|---|
| Scale | 10K peak CPS, 10M ads | 50K peak QPS, 2M ads, 1B/day |
| Redirect | Client-side (good) vs server-side 302 (great) | Assumes server-side |
| Dedup | Impression ID + HMAC + Redis (deep) | Mentions dedup sources, defers fraud |
| Aggregation | Flink + Spark reconciliation = Lambda | MapReduce DAG; names Lambda AND Kappa |
| Hot shard | Random suffix on partition key | Dynamic resource allocation via resource manager |
| Exactly-once | Pragmatic: replay + reconciliation | Formal: distributed transaction (2PC) |
| Windowing | "Minute boundary" + flush intervals | Tumbling vs Sliding windows with diagrams |
| Fault tolerance | Stream retention + replay; checkpointing debated | Snapshots to external storage + replay |
| Recalculation | Lambda (separate Spark job) | Kappa (replay through same Flink pipeline) |

---

## 18. Cross-Area Links

| Concept | Area | Connection |
|---|---|---|
| Kafka partitioning, consumer groups, exactly-once | 14 (Message Queue) | Kafka Deep Dive |
| Flink windowing, watermarks, checkpointing | 14 | Flink Deep Dive |
| Scaling writes (LSM, append-only, partition by write key) | 25 | Scaling Writes pattern |
| Top-N MapReduce, count-min sketch | 7 (YouTube Top-K) | Same DAG, exact vs probabilistic |
| Hot shard / celebrity problem | 18 (Tinder), 7 (Leaderboard) | Same partition-overload pattern |
| Reconciliation (batch corrects speed layer) | 11 (Digital Wallet) | Balance reconciliation |
| Fan-out-on-write (pre-aggregate) | 4 (News Feed) | Same read/write tradeoff |
| Bloom filter / probabilistic dedup | 27 (Big Data), 2 (Web Crawler) | Exact vs approximate dedup |
| Star schema / filter dimensions | 9 (Metrics Monitoring) | Data warehouse pattern |
| Cassandra for write-optimized storage | 15 (NoSQL/KV) | LSM tree architecture |

---

## 19. Interview Signals

### Seniority tells (positive)

- Deriving streaming architecture from "write-heavy → pre-aggregate" observation
- Choosing event time over processing time with billing justification
- Questioning whether checkpointing is needed for small windows
- Identifying Kafka-first, Redis-second ordering and explaining why
- Naming Lambda vs Kappa unprompted
- Proactively raising hot shard problem before interviewer does
- Explaining why OLAP beats TSDB for high-cardinality multi-dimensional queries

### Common mistakes

- Querying raw events directly at scale
- Using processing time for billing aggregation
- Proposing checkpointing without considering window size
- Writing to Redis before Kafka in dedup flow
- Confusing TSDB with OLAP
- Forgetting reconciliation layer ("how do you know counts are correct?")
- Over-engineering exact dedup when reconciliation handles edge cases
