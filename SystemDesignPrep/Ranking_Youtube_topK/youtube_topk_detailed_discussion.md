# YouTube Top-K — Detailed Discussion (seed-into-context for deep dives)

**Area 7 (Top-K / Leaderboard / Ranking) · Source: Hello Interview "YouTube Top K" (Stefan Mai)**

Purpose of this doc: a full narrative of the reasoning we walked, dense enough that
re-pasting it restores the whole mental model — every *why*, every wrong turn corrected,
every distinction. At the end: the **deep-dive queue** (things we deliberately parked) and
the **pressure-test areas** (interviewer probes to drill later).

---

## 0. The identity of the problem (say this first)

"Give me the top K most-viewed videos for a set of time windows, at massive scale."
It *looks* like a leaderboard, but it is **not** a live-sorted-set problem — it's a
**streaming heavy-hitters / aggregation** problem. The whole design turns on one fact:
**you cannot keep 3.6B videos live-sorted and updated per event at 700K events/sec.** So
you aggregate a firehose into precomputed per-window counts and cache the answer.

The unifying thread of the entire design: **the 1-minute tabulation delay is the single
relaxation that unlocks the two big levers — batching (write side) and precompute+cache
(read side).** Remove that delay and the design collapses (parked deep-dive #2).

---

## 1. Requirements

### Functional
1. Query top K videos for **all-time** (max **1,000**).
2. Query **tumbling windows** of 1 {hour, day, month} + all-time (max 1,000).

### Below the line (OUT OF SCOPE — but see deep-dive queue)
- Arbitrary time periods ("top K for June 2024, asked in Oct 2025").
- Arbitrary start/end points (all queries look back from *now*).

### Windowing — tumbling vs sliding (key clarification)
- **Sliding:** "last hour" at 10:06 = [9:06, 10:06], moves continuously.
- **Tumbling:** "last hour" at 10:06 = [9:00, 10:00], snaps to clock boundary.
- **Propose tumbling** (easier), give the interviewer a chance to object. Sliding is a
  deep-dive extension (harder — needs increment/decrement bookkeeping).

### Non-functional
1. **≤ 1-minute delay** between a view happening and it being counted.
2. **Precise** results (no approximation — revisited: can relax via Count-Min Sketch).
3. Reads in **10s of milliseconds** → forces **precomputation**.
4. Handle a **massive views/sec** (quantified below).
5. Support a **massive number of videos** (quantified below).

---

## 2. All the calculations (be able to re-derive each)

**Write throughput (the dominant number):**
```
70B views/day ÷ 100,000 s/day  ≈  700,000 TPS
```
RDBMS ≈ 10k writes/sec/node → 700K TPS ≈ **70× a single node.**

**How many videos:**
```
(1 hr content/sec ÷ 6 min/video) × 100,000 s/day = 10 videos/sec × 100,000 = 1M videos/day
1M/day × 365 × 10 yr ≈ 3.6B videos
```

**Naive storage (id + count per video):**
```
~4B videos × (8 B id + 8 B count) = 64 GB   ← per window; ×4 windows + rollup buckets
```
Bank the 64 GB: any structure holding a count for every video needs ≥ 64 GB.

**Sharding:**
```
700K TPS ÷ 10K writes/sec/node ≈ 70 shards (naive, too many)
+ Flink batching (2–100× fewer writes) → ~5–10 shards (manageable)
```

**Other numbers:** K capped at **1,000** (no pagination). Flink watermark
`BoundedOutOfOrderness` ≈ **30s** (< 1-min SLA). Naive Flink sliding window @1-min slide
over a month = 60×24×30 = **43,200× memory** blowup (why you don't do it).

---

## 3. Why the leaderboard model dies here (the core diagnostic)

Leaderboard assumption: *"apply every event to one live-sorted structure instantly, hold
the whole ranked set on one node."* Test both claims against YouTube:

- **Throughput:** 700K events/sec = 700K sorted-set ops/sec; one Redis node caps at
  ~100–200K ops/sec → can't ingest the firehose on one node.
- **Size:** ~64 GB × 4 windows → hundreds of GB, far past one node.
- **The deeper reason (state this):** even sharded, a `ZADD` per view is an O(log n)
  skip-list op on a set of billions, paid on the *entire firehose* forever. It's not that
  Redis is too small/slow — **per-event global sorting is the wrong SHAPE for a firehose.**

## 4. What the 1-minute delay unlocks (two doors)

- **Door 1 — Batching/aggregation.** If real-time, every view is its own write. With a
  delay, you **sum many views per video and write once** ("+50,000" instead of 50,000
  writes) → collapses 700K/sec into far fewer writes → drops shards ~70 → ~5–10. The delay
  is the *permission slip* for batching.
- **Door 2 — Precompute/caching reads.** A read can be served from a **slightly-stale
  precomputed answer** and still be "correct" per SLA → hits the 10s-of-ms bar.

Same theme as Yelp/leaderboard: **relaxed SLA unlocks cheap scaling** — here specifically
batching + precompute.

---

## 5. Partitioning by videoID (everything about it)

**Mechanism:** Kafka key = videoID → `partition = hash(videoID) % N`. All views of a video
land in the **same partition, in order.**

**Why videoID is the right seam:** the unit of work is "count a video," so the unit of
parallelism is the video. Keying on videoID **co-locates all of a video's views in one
lane** (partition → consumer → shard). Each consumer owns a disjoint subset of videos and
maintains their counts **locally, zero coordination** — same principle as leaderboard
`user_pair` and Tinder partition keys.

**End-to-end alignment:** shard the DB by the SAME videoID scheme as Kafka partitions →
a video's whole lifecycle stays on one lane; scale partitions + consumers + shards together.

**What it buys the write path:** co-location is the *precondition for batching by video* —
one consumer sees all of a video's views, so it can sum them into one write. If scattered,
no consumer has the full count to batch.

**What it costs the read path (name this):** no single shard knows the global top-K — each
knows only its local top-K. So Top-K = **scatter-gather across shards + merge.**

**Why the merge is provably correct:** a globally-top-K video must be in the top-K of *its
own* shard (its shard is a subset, so local rank ≤ global rank) → merging each shard's
top-K can't miss it. Gather K × shards candidates, merge, take top K. Cheap (K≤1000,
~5–10 shards).

**THE KEY DISTINCTION (sharpest in the whole area):**
> Scatter-gather is **fine for top-K** but **fatal for rank** — NOT because of the SLA or
> data size, but because of the **query's nature**: top-K's answer is a **bounded, locally-
> detectable slice** (guaranteed inside per-shard top-Ks); rank is a **global count** with
> no small local slice guaranteed to contain the answer. Prove the SLA is irrelevant: even
> with a generous delay, rank would *still* break under hash partitioning (must count the
> whole population); even real-time, top-K's merge would still be correct (just K×shards).

**The hot-partition danger:** a viral video is a hot key → all its views hash to one
partition/consumer/shard. Video popularity is power-law (skewed). Mitigation: **batching
also fixes this** — the hot consumer sees all the viral views together and compresses them
into batched writes; the skew that hurts ingestion is the skew batching compresses best.

**Ordering:** Kafka guarantees order within a partition → a video's views processed in
order (mostly irrelevant for counting since addition is commutative, but free).

---

## 6. Kafka's role

Absorb + buffer the 700K/sec firehose reliably; partition by videoID for the seam; act as
a **replayable log** ("tape recorder") for Flink recovery. Durability floor = **replication
across brokers** (`replication.factor ≥ 3`, `acks=all` / min in-sync replicas) + **retention
window** longer than worst-case recovery time.

## 7. Flink — why, and its failure model

**Why Flink over plain consumer code** (it's NOT about raw speed — it's the correctness
machinery you'd otherwise hand-build and get wrong):
1. **Windowing** — native tumbling-window operators keyed by videoId; manages opening/
   closing/emitting at boundaries.
2. **Late-event / watermarks** — `BoundedOutOfOrderness ~30s` waits for stragglers before
   closing a window; exactly what the 1-min budget buys.
3. **Checkpointing / fault tolerance (the big one)** — periodically saves **in-memory state
   + Kafka offset atomically**; on crash, rewind to last checkpoint and replay from that
   offset → **exactly-once** (state rewound to match offset → replay recomputes the same
   counts, no double-count). This is what makes holding counts in memory *safe*.
4. **Stateful aggregation at scale** — managed state, spillable to RocksDB on disk.

**Interview risk (source warns):** some interviewers don't know Flink or will say "do it
without Flink / explain the internals." Be ready to explain the 4 things above in plain
terms → see pressure-test #8.

**Failure model — the two conditions for safe rewind (both must hold):**
- **Flink's:** checkpoint couples state + offset atomically → recovery restores a matching
  (state, offset) pair → exactly-once, no double-count.
- **Kafka's:** the events must still exist — **within retention** AND **replicated**. If
  Flink is down longer than retention, or an unreplicated broker's disk dies, the tape is
  gone → those views unrecoverable. **Kafka is the durability floor.**
- Pragmatic note: for a *view counter*, minor bounded undercounting in a rare double-outage
  is tolerable (match durability effort to stakes — same as rebuildable Redis). Payments
  would demand stronger.

## 8. CDC vs Flink discriminator (generalized)

**The single question: where does your source data live?**
- **Raw event stream (not yet in a DB)** → **Flink** (aggregate before the DB). Views,
  likes-as-stream, clicks.
- **A DB that already recorded the change** → **CDC** (capture after the DB, propagate
  elsewhere, e.g. Postgres→Elasticsearch in Tinder).
CDC has nothing to capture here — raw views arrive from the video-serving system as a
stream; we aggregate *before* any DB write (so we don't write 700K rows/sec).

## 9. The ingestion endpoint (assumed away — defend it)

We assume view events already arrive on a Kafka topic (the video-serving system publishes
them). Why assume rather than design: it's generic boilerplate (POST → publish to Kafka),
and spending interview time on it signals you can't tell trivial from hard components (a
senior anti-signal). State the assumption + who produces the events, move on. Contrast
LeetCode, where the *submit* endpoint IS interesting (triggers secure code execution) — so
you don't assume it away. **Whether an endpoint is worth designing = whether anything hard
happens behind it.**

---

## 10. Data model — aggregate vs raw events

**We store aggregated counts, NOT individual views.** Persisting a row per view = billions
of rows/day = the write volume that broke single Postgres. So Flink aggregates → only sums
persist.

**The discriminator (generalize beyond YouTube):**
> **Store raw events when you need per-individual answers** — who liked/clicked/viewed,
> dedup, undo/toggle, audit. **Store only aggregates when the product only asks about
> totals.**
- **Likes** are usually identity-bearing, toggleable facts → store each (to render "you +
  3 friends liked," prevent double-like, allow unlike). This is why you "read that we save
  every like."
- **Views** are anonymous, monotonic increments → aggregate, discard the raw.

Even in the like case you'd often keep raw (source of truth) **and** a fast derived counter
— the same source-of-truth + derived-view split as leaderboard (MySQL+Redis) and Tinder
(Cassandra+Redis). Whether you *keep* raw depends on whether anything but the count needs it.

**Table evolution:**
```
Naive (rejected):  VideoViews(videoId, timestamp)            ← one row per view
Aggregated:        VideoViews(videoId, views, hour_bucket)   ← one row per video per hour
"Great":           VideoViewsLast{Hour,Day,Month,AllTime}(videoId, views)  ← index on views
```

## 11. Multi-window strategy (the central design question)

You support hour/day/month/all-time. Three ways:

- **Option A — retain finest bucket, sum on demand.** Keep hourly; day = sum 24, month =
  sum 720. Simple writes, but summing 720 buckets × 3.6B videos then re-ranking =
  "hundreds of GB → minutes" → **can't hit the read SLA.**
- **Option B — maintain a live aggregate per window ("great").** One indexed table per
  window; each read is O(k) index walk. Fast reads; cost = **write amplification** (×4
  tables per batch). *Yes, you create a distinct bucket/aggregate per timeline.*
- **Middle path — coarser-granularity rollups ("good").** Keep a **granularity ladder**
  (minute → hour → day → month), build coarse from fine via cron or extra Flink windows.
  month = sum ~30 days (not 43,200 minutes). Less write-amplification than B, but adds
  **latency** (coarse counts only as fresh as last roll-up) + pipeline complexity.

**Judgment:** never re-sum the finest at query time for large windows (too slow). Either
maintain each window live (fastest reads, most write-amp) or roll up coarse-from-fine (less
work, slightly staler). **Finest bucket retained = smallest window you must answer.**

## 12. Read path — precompute + cache + the cliff

**Flow (cache hit):** `API Gateway → Top-K Service → Cache` → return. Touches nothing else
(not DB, shards, Flink, cron). That insulation IS how you hit 10s of ms.

**Who fills the cache — the "great" vs "good" fork:**
- **"Good" (cache-on-miss):** reads populate cache on a miss. Fatal flaw = **cache
  stampede**.
- **"Great" (cron precompute):** a background cron computes top-K per window on an interval
  and writes it into the cache **proactively, ahead of expiry.** Reads never compute.

**The cache stampede / cliff (build the intuition):**
- Cache = a dam holding back a flood; protects the *slow, fragile* top-K computation + DB.
- On expiry/new-window-boundary, **millions of requests miss simultaneously** → all fall
  through → all run the multi-shard computation.
- **Two distinct breakages:** (1) **DB crushed** (sized to be shielded; slowdown → more
  pile-up → feedback spiral) — a **cliff** failure (fine→dead in one step); (2) **SLA
  blown** — the live computation takes seconds, ~100× the 10s-of-ms bar, even for survivors.
- **Why cron avoids it:** it **decouples the expensive computation from read volume** —
  reads are pure lookups, the cron refreshes ahead of TTL so the dam never develops a hole;
  DB load is constant + tiny (one computation per window per interval) regardless of traffic.
- **Residual (cron briefly late) patches:** **long TTL** (serve slightly-stale rather than
  nothing) + **request coalescing / single-flight** (one request computes on a true miss,
  the rest wait).

**One-liner:** *precompute the shared, slow-changing, expensive answer with a background job
so the hot path is a lookup — decouples backend load from read volume, turns a cliff into a
flat line.* (Same shape as Yelp viral hot-spot + leaderboard cacheable top-10.)

## 13. The fully-Flink variant (elegant, interview-risky)

Keep the aggregates AND the top-K in Flink's own checkpointed state; write the top-K
directly to the cache at the end of each window; **drop Postgres + the cron entirely.**
Simpler diagram, more resilient (Flink checkpoints), more efficient (in-memory). Risk:
demands deep Flink knowledge; interviewers may push back. Offer as a variant, not the base.

## 14. Alternative stores (know why each fits/fails)

- **Time-series DB (InfluxDB/Prometheus):** ❌ fails — billions of distinct videoIds =
  high cardinality → top() becomes a scan across all series. Great for one videoId's graph,
  bad for "query across all graphs."
- **TimescaleDB (Postgres + hypertables + continuous aggregates):** ✅ works — leans
  analytics; continuous aggregates ≈ our per-window rollup tables. Ends up looking like our
  design. Still needs caching + sharding.
- **Real-time OLAP (Druid/Pinot/ClickHouse):** ✅ works — ingest-time rollups /
  star-tree / materialized views pre-aggregate; good for arbitrary-window top-K (ties to
  deep-dive #1). Risk: interviewer may not know the tech; be ready to explain internals.
- **Meta-lesson (source):** master simple primitives over memorizing specialized tech; the
  right design is the one that expresses the ideal data flow — TimescaleDB resembling our
  hand-built solution is not a coincidence.

## 15. Approximation — Count-Min Sketch (parked; area 27)

If precision can be relaxed: **CMS + heap.** CMS estimates per-item counts with hundreds of
MB instead of the ~64 GB full hash table (hash items into a 2D counter array; forgets ids,
remembers counts). Pair with a heap/sorted list trimmed to K. Redis natively supports CMS +
sorted sets (`CMS.INCRBY` + `CMS.QUERY` + `ZADD`), or keep it in Flink state. Sliding
windows need **remove** (CMS.DECRBY) — only safe if you only decrement previously-incremented
items → Flink or custom, not Redis. Trade: exact → approximate; fine when top videos differ
by large margins and the product is about trends, not exact counts.

---

## 16. The unifying threads (carry these)

1. **The 1-minute delay is the master key** — unlocks batching (writes) + precompute/cache
   (reads). Remove it and both levers die.
2. **Aggregate the firehose; don't persist raw** — store counts, not events, because the
   product only needs totals.
3. **Partition by the unit of work (videoID)** — co-location enables coordination-free
   aggregation + batching; costs a cheap, provably-correct top-K merge.
4. **Top-K tolerates scatter-gather; global ordering (rank / full sort) doesn't** — the
   query's nature (bounded-local vs global) decides, not the SLA or size.
5. **Precompute + cache to turn a cliff into a flat line** — decouple expensive work from
   read volume.

---

## 17. DEEP-DIVE QUEUE (deliberately parked — drill these later)

1. **Arbitrary time periods / arbitrary windows.** In-scope design is cheap because the
   query set is finite + anchored to now → precomputable. Arbitrary windows remove that →
   can't precompute → retain fine-grained time-bucketed aggregates + general aggregate-and-
   rank queries → this is what **real-time OLAP (Druid/Pinot/ClickHouse)** exists for, at
   the cost of storage + a much looser read SLA. Same shape as leaderboard "exact rank at
   500M" — relaxing the bound drifts you toward periodic/general aggregation.
2. **"What if every view must be real-time (no 1-min delay)?"** The mirror image of the
   whole batching argument. What changes (per-event writes return, batching illegal,
   precompute weaker), what breaks, and the limits. THE key contrast that reveals why the
   delay mattered.
3. **Full list of ALL videos sorted by views (global ordering, not top-K).** Breaks
   scatter-gather the same way leaderboard *rank* did (global-ordering query, no bounded
   local slice) → back to leaderboard-rank / OLAP territory. The mirror of the top-K-vs-rank
   distinction.
4. **Count-Min Sketch approximation + sliding windows** (§15 above) — not yet drilled.

## 18. PRESSURE-TEST AREAS (interviewer probes — 🔴 hard / 🟡 medium)

### A. Correctness under failure
1. Double-counting on Flink recovery — walk a crash mid-window, why not too high. 🔴
2. **Idempotent sink** — Flink writes a batch to Postgres, crashes before checkpointing it
   → replay double-writes to the DB (the DB write isn't in Flink's checkpoint). How to make
   the sink idempotent? 🔴
3. Cron computes top-K mid-flush (shard 3 updated, shard 7 not) — is the merge wrong? Matter? 🟡
4. A whole shard down during scatter-gather — serve partial / block / stale? 🟡

### B. Estimation interrogation
5. Re-derive 64 GB; then account for 4 windows + rollup buckets → real storage + shard count. 🟡
6. **When does batching fail?** What makes compression ≈ 1× (near-useless), and what does
   that do to shard count? (Think: view distribution / the tail.) 🔴
7. Cron cost — 4 windows × 30s × 10 shards of scatter-gather; prove DB load is negligible. 🟡

### C. Attacks on design choices
8. **"Do it without Flink."** Rebuild with plain Kafka consumers — what you lose (windowing,
   watermarks, fault tolerance) and how to hand-roll it. (Source promises this.) 🔴
9. "Why not batched Redis ZSET as the aggregate store?" Defend Postgres+index vs batched ZSET. 🟡
10. "Why 4 window tables not one table + timestamp + GROUP BY?" Justify the write-amp. 🟡
11. Partition (N) vs shard (M) vs Flink parallelism (P) — must they be equal? What drifts? 🟡

### D. Skew / hot-key gauntlet
12. **Global premiere: one video = 30% of all views for an hour.** Every component that
    hot-spots + defense for each. (Most likely deep-dive.) 🔴
13. Does the hot key threaten correctness or just capacity? Distinguish. 🟡
14. Would you ever NOT partition by videoID for the hot key? What else, at what cost? 🔴

### E. Requirement mutations
15. **Top-K per country/region** — segmented top-K; does aggregation change? 🔴
16. **Top-K trending** (velocity / rate of increase, not raw count) — counts don't capture
    acceleration; redesign. 🔴
17. K jumps 1,000 → 1,000,000 — what assumptions break? 🟡
18. **Exactly-once view per user** (refresh 50× counts once) — dedup on ingestion; cost. 🔴
19. Views retractable (fraud clawback) — monotonic-counter assumption breaks. 🟡

### F. Consistency & semantics edges
20. What does "top-K last hour" mean at 10:00:00 when the window just closed but 30s of
    late events still trickle in? What do you serve in the gap? 🔴
21. Ties at rank K → list "flickers" across cron runs. Care? Fix? 🟡
22. Reads during rollover — "last hour" number *drops* when the window tumbles. Bug? Handle? 🟡

### G. Operational
23. Backfill/reprocessing after a 3-hour Flink bug — recompute correctly (ties to retention). 🟡
24. Cold start — fresh Flink job, empty windows; bootstrap "last month" without a month
    of runtime. 🔴
25. Monitoring — 3 health metrics; which is the leading indicator of the cliff. 🟡

**Highest-signal five to drill first:** #12 (hot key), #2 (idempotent sink), #6 (batching
failure), #8 (no Flink), #16/#15 (trending/segmented).

---

## 19. Cross-area links
| Concept | Area | Connection |
|---|---|---|
| Kafka partitioning, replayable log, retention/replication | 14 (Message Queue) | ingestion + durability floor |
| Flink windowing, watermarks, checkpointed exactly-once state | 14 (Stream Processing) | aggregation engine |
| Count-Min Sketch, heap, high cardinality | 27 (Data Structures for Big Data) | approximation |
| Cache stampede, precompute, coalescing | 24 (Scaling Reads) | read path |
| Sharding + batching the firehose | 25 (Scaling Writes) | 700K/sec ingestion |
| CDC (after-DB) vs stream (before-DB) | 26 (CDC) | the discriminator |
| OLAP / time-series fit + cardinality | 9 (Metrics/Time-Series), 16 (Search/ES) | alternative stores |
| **Leaderboard** (live-sorted vs aggregate; top-K vs rank; shard axis) | 7 | the central contrast |
| **Yelp** (viral hot-spot cache; scatter-gather; relaxed-SLA-unlocks-scaling) | 18 | recurring analogies |
| **Ad Click Aggregation** (same Kafka→Flink→aggregate shape) | 10 | sibling problem |
