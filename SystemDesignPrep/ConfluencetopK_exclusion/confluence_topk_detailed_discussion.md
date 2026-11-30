# Confluence Top-K Pages — Detailed Discussion Notes

**Problem:** Given Confluence pages, identify the Top-K most frequently accessed pages. Variation: users should not see pages in the Top-K results that they have already viewed — the result should contain the Top-K most frequently accessed pages among the remaining eligible pages.

**Mode:** Standalone practice problem (outside formal Area structure)
**Related Areas:** Area 7 (Top-K / Leaderboard), Area 18 (Tinder — Bloom filter dedup), Area 9 (Metrics Monitoring — SDK pre-aggregation)

---

## 1. Requirements & Clarifications

### Functional Requirements
- FR1: Record page views (every page load fires a view event)
- FR2: Compute Top-10 most frequently accessed pages across three windows: all-time, last 7 days, last 30 days
- FR3: Global ranking (one list for the entire Confluence instance, not per-space)
- FR4: Per-user personalization — exclude pages the user has already viewed
  - FR4a: Exclude pages viewed **all-time** (exclusion set grows monotonically)
  - FR4b: Exclude pages viewed **within the ranking window** (e.g., only last 30 days)

### Non-Functional Requirements
- Near-real-time freshness (minutes), with real-time (seconds) explored as deep dive
- < 50ms p99 latency on the read path (widget on every page load)
- High availability — graceful degradation if cache goes down

### Scale Estimation
| Dimension | Value | Derivation |
|---|---|---|
| Total pages | ~5M | "millions" — large multi-tenant Confluence |
| DAU | ~2M | large enterprise SaaS |
| Avg page loads / user / day | ~15 | workday reading |
| Total page loads / day | 30M | 2M × 15 |
| Write QPS (page-view events) | ~350/sec avg, ~1.5K peak | 30M / 86,400 |
| Read QPS (top-K widget) | ~350/sec avg, ~1.5K peak | same — widget on every page load |
| Avg pages viewed per user (all-time) | ~500 | active user over months |
| Avg pages viewed per user (30d) | ~200 | subset of all-time |

### Key Clarification That Shaped The Design
"Is the Top-K widget on every page load or an on-demand dashboard?" → **Every page load.** This meant the read path is on the critical rendering path, so DB queries per request are unacceptable — must serve from cache.

---

## 2. Core Entities & Data Model

### Entities
1. **Page** — the Confluence page
2. **PageViewEvent** — raw event: "user X viewed page Y at time T" (append-only log)
3. **PageViewCount** — aggregated count per page per window (materialized ranking input)
4. **UserPageView** — which pages a user has seen (exclusion set source of truth)

### Schema
```sql
CREATE TABLE pages (
    page_id    BIGINT PRIMARY KEY,
    title      VARCHAR(500),
    space_id   BIGINT,
    created_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE page_view_events (
    event_id   BIGINT PRIMARY KEY,
    page_id    BIGINT NOT NULL,
    user_id    BIGINT NOT NULL,
    viewed_at  TIMESTAMP NOT NULL DEFAULT NOW(),
    INDEX idx_page_viewed (page_id, viewed_at),
    INDEX idx_user_viewed (user_id, viewed_at)
);
-- Partitioned by month, 90-day retention

CREATE TABLE page_view_counts (
    page_id      BIGINT NOT NULL,
    window_type  VARCHAR(10) NOT NULL,  -- 'all_time', '7d', '30d'
    view_count   BIGINT NOT NULL DEFAULT 0,
    last_updated TIMESTAMP,
    PRIMARY KEY (page_id, window_type),
    INDEX idx_window_count (window_type, view_count DESC)
);

CREATE TABLE user_page_views (
    user_id         BIGINT NOT NULL,
    page_id         BIGINT NOT NULL,
    first_viewed_at TIMESTAMP NOT NULL,
    last_viewed_at  TIMESTAMP NOT NULL,
    view_count      INT DEFAULT 1,
    PRIMARY KEY (user_id, page_id),
    INDEX idx_user_last_viewed (user_id, last_viewed_at)
);
```

### API Endpoints
```
POST /api/v1/pages/{pageId}/views          → 202 Accepted (fire-and-forget)
GET  /api/v1/top-pages?window=7d&k=10&exclude_viewed=true&viewed_window=all_time
                                           → 200 OK, list of top pages
```

---

## 3. Bottleneck-by-Bottleneck Evolution

### V1 → V2: The Aggregation Cron Was Scanning 210M Rows

**The naive approach:** A cron job runs every few minutes and recomputes page_view_counts from raw events:
```sql
SELECT page_id, COUNT(*) FROM page_view_events
WHERE viewed_at > NOW() - INTERVAL '7 days'
GROUP BY page_id;
```

**Why it breaks:**
- 7-day window = 7 × 30M = 210M rows scanned per cycle
- 30-day window = 900M rows scanned
- GROUP BY over 5M distinct page_ids → 5M-entry hash table in memory
- Runs every few minutes → minutes-long full scans, repeatedly

**Fix: Incremental delta counting.** Cron only counts events since last checkpoint (~5 min × 350/sec = ~100K rows). For windowed counts, separately subtract events that aged out of the window. Reduced from 210M to ~100K rows per cycle.

**Alternative considered:** Flink/Kafka stream aggregation. Rejected — 350/sec is well within what a simple cron handles. Kafka adds infrastructure cost with no throughput benefit at this scale.

### V1 → V2: Per-Request DB Query for Personalized Top-10

**The naive query:**
```sql
SELECT pc.page_id, pc.view_count, p.title
FROM page_view_counts pc
JOIN pages p ON pc.page_id = p.page_id
WHERE pc.window_type = '7d'
  AND pc.page_id NOT IN (
      SELECT page_id FROM user_page_views WHERE user_id = 42
  )
ORDER BY pc.view_count DESC
LIMIT 10;
```

**Why it breaks:** Not query complexity per se — the NOT IN subquery with ~500 items is fine. The problem is running this per-request at 350/sec. The global Top-10 is **the same for every user** (before personalization), so we're re-doing identical ORDER BY + LIMIT work on every request.

**Fix: Precompute + cache.**
1. Cron precomputes global Top-50 per window, writes to Redis
2. User's exclusion set also in Redis
3. At request time: two Redis GETs + in-memory set-difference → ~2–5ms, zero DB

**Why Top-50 not Top-10:** Headroom for exclusion. If a user has viewed some top pages, we need deeper ranks to backfill. Probabilistically: a user viewing 500 out of 5M pages means ~0.005 of the Top-50 are viewed on average. Top-50 is generous headroom. Fallback to DB query if exhausted (< 0.1% of requests).

### V2 → V3: Redis Sets for Exclusion Blew Memory

**The problem Shubham caught:** storing exact viewed-page sets per user in Redis.

**The math:**
- All-time: 2M users × 500 pages × 8 bytes/entry (intset) ≈ **~8.2 GB**
- 30-day: 2M × 200 × 8 B ≈ **~3.4 GB**
- Total: **~11.6 GB** — and this is optimistic (power users with 2000+ pages blow past intset threshold, switch to hashtable at ~64 bytes/entry → 128 KB per user, a 32× blowup)

**Fix: Bloom filters.**
- 500 items, 1% FPR → 600 bytes/user
- 2M DAU × 600 B ≈ **~1.2 GB** (all-time)
- 30-day rotating Blooms (4 weekly): 2M × 4 × 75 B ≈ **~600 MB**
- Total: **~1.8 GB** — a 6.4× reduction

**Why Bloom filters are valid here:** False positive = we hide a page the user hasn't actually viewed. Cost: they see rank 11 instead of 10 in a sidebar widget. Invisible. False negatives are impossible with Bloom filters, so a truly viewed page is always excluded — the direction that matters for correctness.

**Cross-link: Same pattern as Tinder (Area 18) — Bloom filter to avoid re-showing already-swiped profiles.**

**Windowed exclusion (30d) with Bloom filters:** Bloom filters don't support element removal, so you can't expire old entries. Solution: **rotating Bloom filters** — one per week, union the last 4 for a 30-day window, drop the oldest weekly. Slightly higher effective FPR (~4% worst case on the union) but still invisible in a recommendation widget.

### V3 → V4: Real-Time Without Kafka

**Shubham's key insight:** "The write volume is not much — why do we need Kafka?"

**The tool-selection ladder proved him right:**
1. Does state fit in memory? → 5M counters × 8 B = 40 MB — trivially yes
2. Does write rate fit Redis? → 1.5K/sec vs 100K+ ops/sec — 1.5% utilization
3. Can a spike hurt the source? → 10× spike = 15K/sec → still 15% of Redis — no

All three pass → Redis absorbs the firehose directly. Kafka adds latency + ops cost with zero throughput benefit.

**Contrast with YouTube Top-K (Area 7):** At 700K/sec, answer #2 flips → Kafka justified there.

**The simplification:** Instead of a cron doing periodic aggregation, the write path does direct INCRBY on Redis counters + ZINCRBY on a Redis sorted set (topk_live:{window}). The sorted set is always current. The cron is demoted to a lightweight hourly job that only handles window expiry (dropping aged-out hourly buckets).

**Threshold optimization on the write path:** Most INCRBY hits are for pages far below the Top-50. Cache the 50th score locally in the service (refresh every few seconds). The threshold check is a local comparison — skips ~99% of ZADD attempts, so only pages actually near the Top-50 boundary trigger sorted set maintenance.

**Hourly bucketed counters for window expiry:**
```
Key: pagecount:7d:h{hourBucket}:{pageId} → count for that hour
```
7-day count = sum of 168 hourly buckets. An hourly cron drops the oldest bucket and decrements the sorted set. Same pattern as YouTube Top-K bucketed counters [source: YouTube Top-K detailed discussion].

---

## 4. Non-Functional Requirements Check

### NFR1: Near-Real-Time Freshness
V3 (cron) gives 2–5 minute staleness — acceptable for near-real-time. V4 (direct INCRBY) gives seconds — covers real-time.

### NFR2: Availability — Redis Failure
Fallback: detect Redis miss → fall back to DB query (ORDER BY + NOT IN). Slower (~10–50ms vs ~2ms) but correct. At 350 QPS on Postgres with indexes, DB handles it temporarily. Mitigation: Redis Sentinel / Cluster with replicas.

### NFR3: Consistency of Exclusion Set
Redis SADD/BF.ADD and DB UPSERT can diverge on partial failure. Both directions are benign:
- Redis succeeds, DB fails → page filtered out, but on Redis TTL expiry + re-warm from DB, page reappears. User just views it again.
- DB succeeds, Redis fails → user might see a page they just viewed. Self-corrects on next write or warm-up.

**Key principle:** "cost of a stale read" is a minor UX annoyance (seeing an already-viewed page in the sidebar), not a correctness violation. Same framework applied in Yelp, Tinder, Leaderboard sessions.

### NFR4: Storage Growth
page_view_events at 900M rows/month. Monthly partitioning + 90-day retention → max ~2.7B rows at ~50 bytes/row ≈ 135 GB. Manageable on a single Postgres node. All-time counts in page_view_counts survive partition drops because they're maintained incrementally.

### NFR5: Weekly Reconciliation (V4 safety net)
Redis counters can drift from DB due to missed events, partial failures, or Redis restarts. Weekly cron reconciles Redis counters against a DB aggregate query. If drift > 1%, reset from DB. This is the "belt and suspenders" for a system where Redis is the live serving layer but DB is the source of truth.

---

## 5. Deep Dive: Real-Time Architecture (V4)

### Write Path (per page view)
```
View Ingestion Service:
  W1. INSERT → page_view_events (DB, source of truth)
  W2. UPSERT → user_page_views (DB)
  W3. BF.ADD user_bf:{userId} {pageId} (Redis, Bloom filter)
  W4. INCRBY pagecount:7d:h{hour}:{pageId} 1 (Redis, hourly bucket)
  W5. INCRBY pagecount:30d:h{hour}:{pageId} 1 (Redis)
  W6. INCRBY pagecount:alltime:{pageId} 1 (Redis)
  W7. If count > cached_threshold → ZINCRBY topk_live:{window} 1 {pageId} (Redis sorted set)
```
Redis ops per view: ~6–8 commands, pipelined ≈ ~1ms. At 1.5K peak → ~12K ops/sec → ~5% of single Redis node.

### Read Path (per personalized Top-10 request)
```
Top-K Query Service:
  R1. ZREVRANGE topk_live:7d 0 49 WITHSCORES → live Top-50 (~0.3ms)
  R2. Pipeline 50× BF.EXISTS user_bf:{userId} {pageId} → one round-trip (~1ms)
  R3. In-memory: collect first 10 non-excluded candidates
  R4. Return enriched with page titles (from local cache or Redis hash)
```
Total: ~2–3ms. DB hit: zero on happy path.

### Background
- **Hourly cron:** Drop expired hourly bucket, DECRBY from sorted set. Lightweight — touches one hour's worth of keys.
- **Weekly cron:** Rotating Bloom cleanup (drop > 5 weeks old) + Redis↔DB counter reconciliation.

### Redis Memory Budget
| Component | Size |
|---|---|
| Hourly buckets (7d): 168h × ~100K pages/h × 16 B | ~270 MB |
| Hourly buckets (30d): 720h × ~100K × 16 B | ~1.15 GB |
| All-time counters: 5M × 16 B | ~80 MB |
| Bloom filters (all-time): 2M × 600 B | ~1.2 GB |
| Bloom filters (30d rotating): 2M × 4 × 75 B | ~600 MB |
| **Total** | **~3.3 GB** |

Fits comfortably on a single Redis node. Even at 10M users ≈ ~7.5 GB.

---

## 6. Cross-Area Top-K Decision Framework (Synthesis)

This was discussed as a revision of the unified mental model across all Top-K systems covered so far.

### Step 1: Can you maintain a live sorted structure?
Tool-selection ladder. Write rate < 100K/sec AND cardinality fits memory → **Redis ZSET directly**. 
Examples: Confluence Top-K (1.5K/sec), Gaming Leaderboard.

### Step 2: If not, precompute?
Write rate overwhelms Redis → **Kafka → Flink → materialized Top-K**.
Examples: YouTube Top-K (700K/sec), Ad Click Aggregation (millions/sec).

### Step 3: Window type?
- Tumbling (non-overlapping): one bucket per interval, simpler.
- Rolling/sliding (overlapping): bucketed counters, subtract expired bucket on each slide. Can live in Redis (low rate) or Flink (high rate).

### Step 4: Per-user personalization?
Precompute wider global Top-N (N >> K), filter per-user at read time. Exact sets if memory allows, Bloom filters if not.

### Step 5: Event source at risk?
If producing events could hurt the source (metrics agents on prod servers) → SDK-level pre-aggregation before hitting the pipeline. The Metrics/Datadog pattern. Not needed here (350/sec, fire-and-forget HTTP).

### Gap flagged: Count-Min Sketch
If cardinality were billions (unique URLs, unique search queries), exact counters don't fit in memory. Count-Min Sketch gives approximate counts in fixed memory — only overestimates, never underestimates. Valid for Top-K (overestimation might promote a wrong page but won't miss a correct one). Invalid for Bottom-K.

---

## 7. Key Learnings & Wrong Turns

### What went well
- **Shubham caught the Redis memory blowup** for per-user exclusion sets before being prompted. Correctly identified that 2M users × 500 pages wouldn't scale in exact Redis Sets.
- **Shubham challenged the Kafka introduction** for real-time, correctly reasoning that the write volume didn't justify it. Applied the tool-selection ladder independently.
- Strong cross-area connections made unprompted: Bloom filter ↔ Tinder dedup, bucketed counters ↔ YouTube Top-K, SDK pre-aggregation ↔ Metrics Monitoring.

### No major wrong turns in this session
This was a clean execution. The main coaching value was in:
1. Making the memory calculation explicit (not just "it might be too much" but exactly why 11.6 GB → 1.8 GB)
2. Proving that real-time was *simpler* than near-real-time (removing the aggregation cron instead of adding Kafka)
3. Building the unified Top-K decision framework as a cross-area synthesis

### Recurring pattern reinforced
"Name the actual bottleneck with calculations before reaching for the heavier tool." Shubham applied this correctly in this session — both for the Bloom filter decision and for rejecting Kafka. This is the same pattern tracked as his primary growth area, and this session shows strong improvement.
