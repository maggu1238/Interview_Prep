# Confluence Top-K Pages — Revision Notes

## Problem Statement
Top-10 most frequently accessed Confluence pages (all-time, 7d, 30d windows). Per-user filtering: exclude pages the user has already viewed (all-time or within window).

## Scale Numbers to Remember
- 5M pages, 2M DAU, 30M page views/day
- Write: ~350/sec avg, ~1.5K peak
- Read: same (widget on every page load)
- User exclusion set: ~500 pages/user (all-time), ~200 (30d)

## Architecture (V4 — Real-Time, Final)

### Write Path (per page view, ~6 Redis ops pipelined)
```
POST /pages/{pageId}/views →
  DB:    INSERT page_view_events + UPSERT user_page_views
  Redis: BF.ADD (Bloom) + INCRBY (hourly bucket counters × 3 windows)
         + conditional ZINCRBY topk_live:{window} (if near Top-50 boundary)
```

### Read Path (zero DB, ~2–3ms)
```
GET /top-pages?window=7d&k=10&exclude_viewed=true →
  Redis: ZREVRANGE topk_live:7d 0 49 (Top-50)
       + pipeline 50× BF.EXISTS (Bloom filter exclusion)
  App:   in-memory filter → first 10 non-excluded → return
```

### Background
- **Hourly cron:** drop expired hourly bucket, DECRBY from sorted set (window expiry)
- **Weekly cron:** Bloom cleanup (drop > 5 weeks) + Redis↔DB counter reconciliation

## Five Bottlenecks and Their Fixes

| # | Bottleneck | Fix |
|---|---|---|
| 1 | Cron scanning 210M rows for aggregation | V2: incremental delta (~100K rows) → V4: eliminated entirely, direct INCRBY |
| 2 | Per-request DB query (ORDER BY + NOT IN) at 350/sec | Precompute global Top-50 in Redis, serve from cache |
| 3 | Redis Sets for exclusion: ~12 GB for 2M users | Bloom filters: ~1.8 GB (6.4× reduction) |
| 4 | Raw events table: 900M rows/month unbounded | Monthly partitioning + 90-day retention |
| 5 | 2–5 min staleness from cron polling | Direct Redis INCRBY → seconds-level freshness |

## Bloom Filter — Why It Works Here

- **False positive** (1% FPR): hide a page user hasn't viewed → user sees rank 11 instead of 10. Invisible.
- **False negative**: impossible. Viewed pages always excluded. Correctness preserved.
- **Power user safety**: fixed 600 bytes/user regardless of pages viewed (vs Redis Set blowup at 2000+ pages)
- **30-day windowed exclusion**: rotating Bloom filters — one per week, union last 4, drop oldest weekly. Can't remove elements from a Bloom, so rotation is the workaround.

## Redis Memory Budget: ~3.3 GB total
- Hourly buckets (7d + 30d): ~1.4 GB
- All-time counters: ~80 MB
- Bloom filters (all-time + rotating): ~1.8 GB
- Sorted sets: negligible

## Why No Kafka — Tool-Selection Ladder
1. State fits in memory? → 5M × 8B = 40 MB ✓
2. Write rate fits Redis? → 1.5K vs 100K+ ops/sec ✓
3. Spike hurts source? → 10× = 15K/sec, still 15% ✓

All pass → Redis direct. Kafka adds latency + ops for zero throughput benefit.
**Contrast:** YouTube Top-K at 700K/sec flips #2 → Kafka justified.

## Cross-Area Top-K Decision Framework

```
Step 1: Write rate < 100K/sec + cardinality fits memory?
  YES → Redis ZSET direct (Confluence, Gaming Leaderboard)
  NO  → Step 2

Step 2: Precompute via streaming
  Kafka → Flink (windowed aggregation) → materialized Top-K
  (YouTube Top-K, Ad Click Aggregation)

Step 3: Window type
  Tumbling → one bucket per interval
  Rolling  → bucketed counters, subtract expired on slide

Step 4: Per-user personalization?
  → Precompute Top-N (N >> K), filter per-user at read time
  → Bloom filter if exclusion set too large for exact sets

Step 5: Event source at risk?
  → SDK pre-aggregation (Metrics/Datadog pattern)
  → Not needed if source is fire-and-forget HTTP
```

## Key Patterns to Reference in Interviews
- **"Cost of a stale read" drives consistency choice** — sidebar widget stale for a few seconds is fine
- **Precompute wider, filter narrower** — Top-50 global → filter to Top-10 per user
- **Bloom filters for exclusion in recommendation contexts** — same as Tinder dedup
- **Bucketed counters for rolling windows** — same as YouTube Top-K
- **Real-time can be simpler than near-real-time** — removing the cron, not adding Kafka
- **Count-Min Sketch** for billion-cardinality Top-K where exact counters don't fit memory
