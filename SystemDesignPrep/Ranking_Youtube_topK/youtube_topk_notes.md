# YouTube Top-K — Revision Notes

**Area 7 · Source: Hello Interview "YouTube Top K" (Stefan Mai)**

One-liner: *NOT a leaderboard.* It's a **streaming heavy-hitters / aggregation** problem.
You can't keep 3.6B videos live-sorted at 700K events/sec → aggregate a firehose into
precomputed per-window counts and cache the answer. **The 1-minute delay is the master key**
that unlocks batching (writes) + precompute/cache (reads).

---

## Requirements
- **FR:** top-K (max 1,000) for tumbling windows: 1 hour / day / month / all-time.
- **Out of scope:** arbitrary time periods, arbitrary start/end (all queries look back from now).
- **NFR:** ≤ 1-min tabulation delay · precise (relaxable via CMS) · reads 10s of ms · massive views/sec + videos.
- **Windowing:** propose **tumbling** (snaps to clock boundary; easier than sliding).

## Numbers (re-derive)
```
Writes: 70B views/day ÷ 100k s ≈ 700K TPS   (RDBMS ~10k/node → ~70× a node)
Videos: (1hr content/s ÷ 6min/video) × 100k s = 1M/day × 365 × 10yr ≈ 3.6B
Storage: 4B × (8B id + 8B count) = 64 GB   (per window; ×4 + rollup buckets)
Shards: 700K ÷ 10k ≈ 70 naive → Flink batching (2–100×) → ~5–10
Watermark ~30s · K ≤ 1,000 · sliding@1-min over month = 43,200× memory (don't)
```

## Why the leaderboard model dies
- Throughput: 700K ops/s > one Redis node's ~100–200K.
- Size: 64 GB × 4 windows ≫ one node.
- Deeper: **per-event global sorting is the wrong SHAPE for a firehose** (O(log n) ZADD on
  billions, on every view, forever).

## What the 1-min delay unlocks
- **Batching** — sum many views/video → one write ("+50,000") → 700K/s becomes a trickle →
  shards 70 → 5–10. (Real-time forbids batching.)
- **Precompute/cache reads** — serve slightly-stale precomputed answer → hits 10s-of-ms.

## Architecture (in-scope)
```
ViewEvent (Kafka, partitioned by videoID, replicated, retention > recovery)
   → Flink (keyBy videoId; tumbling windows; ~30s watermark; BATCH; checkpoint state+offset)
   → Views DB (Postgres, sharded by videoID; VideoViewsLast{Hour,Day,Month,AllTime}, index on views)
   → Top-K Cron (scatter-gather each shard's top-K + merge, per window, warms cache)
   → Cache (Redis, key topk:{window}:{ts}, TTL hours)
   → API Gateway → Top-K Service → Cache   (hot read = pure lookup, touches nothing else)
```

## Partition by videoID — the seam
- Unit of work = "count a video" → partition by videoID → all a video's views in one lane
  (partition → consumer → shard) → **coordination-free local aggregation + batching**.
- Shard DB by the SAME scheme (alignment). Scale partitions+consumers+shards together.
- **Cost:** top-K = scatter-gather + merge (no shard knows global top-K).
- **Provably correct:** global-top-K video ∈ its own shard's top-K → merge can't miss it.
- **Hot key:** viral video = one hot partition; **batching mitigates** (compresses the skew).

## THE key distinction (drill this)
> Scatter-gather is **fine for top-K, fatal for rank/full-sort** — because of the QUERY's
> nature, not SLA/size: top-K = **bounded, locally-detectable slice**; rank = **global
> count** with no small local slice guaranteed to contain the answer. (Same reason
> hash-partition broke leaderboard rank.)

## Flink — why (not raw speed; the correctness machinery)
1. Native **tumbling windows** keyed by videoId.
2. **Watermarks** (~30s) for late events — what the 1-min budget buys.
3. **Checkpointing** = state + Kafka offset saved **atomically** → rewind + replay →
   **exactly-once** (no double-count). Makes in-memory counts safe.
4. Stateful aggregation at scale (RocksDB-backed).
- Risk: interviewer may say "do it without Flink" → be ready to explain the 4 things plainly.

## Failure model — two conditions for safe rewind (both must hold)
- **Flink:** checkpoint couples state+offset atomically → exactly-once.
- **Kafka:** events must still exist — **within retention AND replicated**. Kafka is the
  durability floor; down > retention or unreplicated broker death = tape gone.

## CDC vs Flink — the discriminator
**Where does the source live?** Raw event stream (not in a DB) → **Flink** (aggregate before
DB). A DB that already recorded the change → **CDC** (capture after, propagate). Views = pre-DB
→ Flink, no CDC.

## Data model — aggregate vs raw
- Store **aggregated counts, not raw views** (row-per-view = billions/day = the write volume
  that breaks Postgres).
- **Discriminator:** store raw when you need per-individual answers (who / dedup / undo /
  audit); aggregate-only when you need totals. **Likes** = identity-bearing/toggleable →
  store each; **views** = anonymous monotonic increments → aggregate.

## Multi-window strategy
- ❌ Sum finest at query time for big windows → hundreds of GB → too slow.
- ✅ **Live aggregate per window** (index on views, O(k) reads; cost = write-amp ×4). Yes,
  a distinct bucket/aggregate per timeline.
- ✅ **Rollup ladder** (minute→hour→day→month, coarse-from-fine via cron/Flink) → less
  write-amp, slightly staler. Finest bucket kept = smallest window you must answer.

## Read path — precompute + the cliff
- **Cron precompute > cache-on-miss.** Cron fills cache ahead of expiry → reads are pure
  lookups → DB load constant + tiny, decoupled from read volume.
- **Cache stampede (cliff):** on expiry/boundary, millions miss at once → all compute →
  (1) DB crushed (feedback spiral), (2) SLA blown (seconds vs 10s-of-ms). Binary, sudden.
- **Patches:** long TTL (serve stale if cron late) + request coalescing (one computes, rest wait).
- One-liner: *precompute the shared/slow-changing/expensive answer so the hot path is a
  lookup → turns a cliff into a flat line.*

## Variants & alternatives
- **Fully-Flink:** keep aggregates + top-K in Flink state, write top-K straight to cache,
  drop Postgres + cron. Elegant, interview-risky (deep Flink knowledge).
- **Time-series DB (Influx/Prometheus):** ❌ high cardinality (billions of series) → top()
  scans. **TimescaleDB:** ✅ continuous aggregates ≈ our rollup tables. **OLAP
  (Druid/Pinot/ClickHouse):** ✅ ingest-time rollups; good for arbitrary windows.

## Parked deep-dives
1. Arbitrary windows → OLAP tradeoffs.
2. Real-time (no 1-min delay) — what changes + limits.
3. Full list of all videos sorted (global ordering, breaks scatter-gather).
4. Count-Min Sketch approximation + sliding windows.

## Weak-areas reinforced
1. **CDC is after a DB; stream aggregation is before it.** Don't attach CDC to a raw firehose.
2. **Scatter-gather ok for bounded-local queries (top-K), fatal for global ones (rank/sort)**
   — decided by query nature, not SLA/size.
3. **Relaxed SLA (1-min) is what unlocks scaling** (batching + precompute) — same theme as
   Yelp next-day / leaderboard forgiving SLA.
4. **Aggregate vs raw** = "do you need per-individual answers?"

## Cross-links
15 (Redis/KV) · 14 (Kafka + Flink) · 27 (CMS/heap) · 24 (cache/precompute) · 25 (shard+batch) ·
26 (CDC contrast) · 9 (time-series/OLAP) · 10 (Ad Click — sibling) · 7 (Leaderboard contrast) ·
18 (Yelp analogies).
