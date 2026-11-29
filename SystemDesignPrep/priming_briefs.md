# Priming Briefs — Vetted

## Area 18: Location / Proximity

### Status: VETTED (Yelp deep-dive complete; Tinder deep-dive complete; Uber/Nearby Friends pending)

### The One Shared Pattern
A spatial index never returns the final answer. It turns "check every row" into "check a small candidate set," then you finish with exact distance math (Haversine) on that handful. Every technique is just a different way to generate that candidate set cheaply.

### The Two Families
- **Encoded cells (geohash/S2/H3):** points that move. Writes are trivial (single value update). Accept fixed-grid + boundary-ring costs.
- **Custom trees (quadtree/R-tree):** static or slow-changing data, especially shapes. Build once, enjoy balanced fast reads; hate churn.

### Key Numbers
- Proximity Service (Yelp): 100M DAU, 200M businesses, search QPS ≈ 5,000; max radius 20km
- Geohash precision: len 4 = 39×19.5km, 5 = 4.9×4.9km, 6 = 1.2km×609m
- Quadtree memory: ~1.71GB for 200M businesses (fits on one server)
- Nearby Friends: 100M DAU, 10% concurrent = 10M, 30s refresh → QPS ≈ 334K; forwarded updates ≈ 14M/sec
- Tinder: 20M DAU × 100–200 swipes/day ≈ 2–4B swipes/day

### Four-Problem Comparison

| | Yelp | Tinder | Strava | Nearby Friends |
|---|---|---|---|---|
| Location nature | Static businesses | Users, semi-static | GPS route stream | Dynamic, constant |
| Spatial index | Geohash or quadtree | Elasticsearch (BKD) | None (client records) | Geohash channels |
| Hard part | Read scaling + candidates | Match consistency + feed | Write scaling + offline | Real-time push at 14M/sec |
| Signature trick | 9-cell + post-filter | Bloom filter for seen-profiles | Client as participant | WebSocket + Redis pub/sub, channel-per-user |

### Three Key Contrasts
1. **Polling vs push.** Strava uses polling (predictable updates). Nearby Friends must push via WebSocket (unpredictable). Same "real-time" label, opposite protocol.
2. **Where the work lives.** Strava offloads to client (100× fewer requests). Nearby Friends can't (friends need your data).
3. **Consistency posture.** Tinder demands strong for matches. Strava/Nearby Friends/Yelp pick availability/eventual.

### Cross-Area Links
- Consistent hashing (area 15) → Nearby Friends pub/sub server ring
- ZooKeeper/service discovery (area 30) → hash-ring registry
- Bloom filter (area 27) → Tinder's "don't re-show swiped profiles"
- Scaling Reads (area 24) → Yelp replicas, buffer pool
- Scaling Writes (area 25) → Strava, Tinder swipes
- CDC (area 26) → Tinder ES sync
- Dealing with Contention (area 23) → Schema Option A vs B, flash sales

---

## Area 7: Top-K / Leaderboard / Ranking

### Status: VETTED (Gaming Leaderboard + YouTube Top-K complete; LeetCode pending)

### The One Shared Pattern
All three answer "give me the top K items ordered by a count/score." The unifying shape is two-stage: (1) maintain an aggregate of a score/count per entity, (2) extract the ordered top slice. What reshapes the whole design is the decisive axis: **can you keep the entire ranked set live-sorted in memory, updated per event?**
- **Yes** → maintain a live-sorted structure (Redis sorted set), shard **along the score axis**. (Gaming Leaderboard; LeetCode competition.)
- **No** (too many entities × too high a write rate) → **aggregate a firehose** into precomputed per-window counts + cache, shard by the **entity id**. (YouTube Top-K.)

### THE Distinction (sharpest in the area)
**Scatter-gather is fine for top-K, fatal for rank / full-sort.** Decided by the *query's nature*, not SLA or data size:
- **top-K** = a bounded, locally-detectable slice → a global-top-K item is guaranteed to be in its own shard's top-K → merge per-shard top-Ks can't miss it. Cheap.
- **rank / full sorted list** = a global count/ordering → no small local slice is guaranteed to contain the answer → must touch every shard's whole contents. Breaks.
This is why hash-partitioning breaks leaderboard *rank* but videoID-partitioning is fine for YouTube *top-K*.

### Key Numbers
- **Gaming Leaderboard:** 5M DAU / 25M MAU; ~500 avg / ~2,500 peak write QPS; ~26 B/entry → ~650 MB (one node). @500M DAU → ~65 GB, ~250K writes/sec → shard. Redis ops: ZADD/ZINCRBY O(log n), ZREVRANGE O(log n + m), ZREVRANK O(log n). Redis node ceiling ~100–200K ops/sec (single-threaded); write-heavy needs ~2× RAM (RDB snapshot).
- **YouTube Top-K:** 70B views/day ÷ 100k s ≈ 700K TPS; (1 hr content/s ÷ 6 min) × 100k s = 1M videos/day × 365 × 10 yr ≈ 3.6B videos; 64 GB per window (4B × 16 B); K ≤ 1,000; ≤1-min delay; reads 10s of ms; ~70 naive shards → ~5–10 after Flink batching; watermark ~30s; sliding@1-min over month = 43,200× memory (don't).
- **LeetCode (pending):** small — few hundred K users, ~4000 problems; competition 90 min, ≤100K users, results <5s; ~10K concurrent submissions × 100 tests × 100ms ≈ 1,667 cores.

### Three-Problem Comparison

| | Gaming Leaderboard | LeetCode | YouTube Top-K |
|---|---|---|---|
| Ranked-set size | ~25M | ≤100K/competition | ~3.6B videos |
| Write rate | ~2.5K peak | bursty, modest | ~700K/sec |
| Core structure | Redis sorted set | Redis sorted set (minor) | Flink rollups + cache |
| Time windows | monthly reset | fixed 90-min comp | hour/day/month/all-time |
| Exact? | yes | yes | can approximate (CMS) |
| Signature challenge | sharding a sorted set | **secure code execution** | window aggregation at firehose scale |
| "Rank of one user"? | yes (ZRANK) | yes | **not needed** — top-K only |
| Shard axis | score range (fixed) | n/a (one node) | entity id (videoID) |

### Key Contrasts / Recurring Threads
1. **Live-sorted vs aggregate-and-precompute** — decided by cardinality × write rate.
2. **Relaxed SLA unlocks cheap scaling** (recurring from Yelp) — leaderboard's forgiving SLA → async replication + rebuildable Redis; YouTube's 1-min delay → batching + precompute.
3. **Exact vs approximate** — leaderboard can relax exact rank → hash + percentile table; YouTube can relax precision → Count-Min Sketch + heap.
4. **Source-of-truth + derived-view split** (recurring from Tinder) — leaderboard = MySQL + Redis; YouTube = raw store + derived counter.
5. **Precompute + cache turns a cliff into a flat line** — leaderboard's cacheable top-10 and YouTube's cron-warmed top-K.

### Cross-Area Links
- Redis sorted set internals, Cluster hash-slots (area 15)
- Kafka + Flink windowing/watermarks/checkpointing (area 14)
- Count-Min Sketch, skip list, order-statistic tree (area 27)
- Cache stampede / precompute (area 24)
- Sharding + batching (area 25)
- CDC for strict-consistency variant (area 26)

### Parked Deep-Dives (Area 7)
- Leaderboard: fixed-partition hot-shard rebalancing; cross-shard-move correctness at 250K/sec; percentile-table staleness; transactional-outbox + CDC strict-consistency path; DynamoDB variant.
- YouTube Top-K: arbitrary windows → OLAP; real-time (no 1-min delay) variant; full sorted list of all videos (global ordering); Count-Min Sketch + sliding windows. (Full pressure-test list A–G lives in `youtube_topk_detailed_discussion.md` §18.)

---

## Area 5: Chat / Messaging / Live Comments

### Status: VETTED (WhatsApp + Alex Xu Ch11 deep-dive complete; FB Live Comments pending)

### The One Shared Pattern
All chat/messaging problems decompose into two layers: an **ephemeral real-time layer**
(Redis Pub/Sub + WebSocket) for instant delivery, and a **durable persistence layer**
(Inbox + Message table) as a guaranteed backstop. The design principle:
**durability before delivery** — every message is persisted before any real-time push
is attempted. If the real-time layer fails, the inbox catches it. Neither layer alone
is sufficient.

### The Core Tension
Real-time delivery needs stateful servers (holding WebSocket connections in memory).
Guaranteed delivery needs stateless persistence (database writes that survive any server
crash). The architecture resolves this by keeping the two layers independent — the real-time
layer can silently fail during a dead connection window, and the durability layer is
unaffected.

### Key Numbers
- 2B total users, 200M concurrent, ~1M connections/server → ~200 Chat Servers
- ~100K messages/sec, with fan-out → ~400K DB writes/sec
- Storage: ~4 TB/day, steady-state ~120 TB (30-day TTL)
- Heartbeats: ~13M pings/sec (local to Chat Servers)
- Presence (hybrid model): ~70K ops/sec (vs 3M/sec naive push)
- Redis Pub/Sub: ~200 nodes, consistent hash by userId, ~1M channels/node
- At 10×: 2B concurrent, ~2K servers, ~1M msgs/sec, ~4M DB writes/sec, ~1.2 PB storage

### Three-Problem Comparison (WhatsApp vs FB Live Comments vs Xu Ch11)

| | WhatsApp | FB Live Comments | Alex Xu Ch11 |
|---|---|---|---|
| Pattern | 1:1 dominant, small group ≤ 100 | 1-to-many broadcast (millions of viewers) | 1:1 + group ≤ 100 |
| Protocol | WebSocket (bidirectional) | SSE (server→client; writes via POST) | WebSocket |
| Delivery guarantee | Guaranteed (inbox + ACK) | Best-effort / availability > consistency | Guaranteed (message sync queue) |
| Cross-server routing | Redis Pub/Sub (per-user channels) | Partitioned pub/sub + viewer co-location | Message sync queue per recipient |
| Hard part | Routing between 200 servers; guaranteed delivery | Broadcasting to millions; mega-stream celebrity | Service discovery; message sync |
| Media | Presigned URLs to blob storage | No (text comments only) | Text only |

### Key Design Decisions
- **WebSocket over L4 LB** — bidirectional; L4 lower overhead (no HTTP after upgrade)
- **Redis Pub/Sub over Kafka** — near-zero cost channels; inbox is durability backstop; Kafka = 50TB waste at 1B users
- **Per-user channels default, per-chat for groups ≥ 25** — 1 sub/user for 1:1; 1 publish vs N for large groups
- **Persist before push** — message survives regardless of recipient state
- **Cassandra/DynamoDB** — 400K writes/sec with fan-out; write-optimized; native TTL
- **Message + Inbox as separate tables** — different keys (chatId vs recipientClientId); same index+record pattern as Yelp
- **Round-robin server assignment (NOT consistent hashing)** — state rebuilds in ms; servers interchangeable
- **Hybrid presence (push + pull)** — 70K vs 3M ops/sec; no presence for large groups

### Key Architectural Patterns
1. **Two-layer architecture:** real-time (best-effort) + durability (guaranteed) — the spine
2. **Index + record store:** Inbox → Message table = geo_index → business = Redis ZSET → MySQL
3. **Adaptive fan-out:** per-user for small, per-chat for large (ref-count subscribe/unsubscribe)
4. **Dead window safety:** 0-30s where pushes to dead socket fail silently; inbox catches it
5. **Jittered reconnect:** client-side random delay prevents thundering herd

### Cross-Area Links
- Consistent hashing (area 15) → Redis Pub/Sub cluster sharding
- Redis Pub/Sub internals (area 15) → channels, fire-and-forget
- Nearby Friends (area 18) → same per-user channel + WebSocket pattern
- Stateless vs Stateful (area 18, Yelp) → Chat Servers are stateful; contrast with LBS
- Write-optimized DB (area 18, Tinder) → Cassandra for 400K writes/sec
- Dealing with Contention (area 23) → per-client inbox avoids shared-row contention
- Scaling Writes (area 25) → Cassandra partitioning, fan-out amplification
- Real-time Updates (area 22) → WebSocket vs SSE vs polling framework
- Unique ID (area 31) → time-sortable messageId (Snowflake/ULID)
- Notification (area 3) → APNS/FCM for offline users

### Parked Deep-Dives (Area 5)
- Message ordering (NTP vs causal vs vector clocks)
- End-to-end encryption (key exchange, server can't read)
- Multi-device sync (per-client inbox, cur_max_message_id)
- Read receipts / typing indicators (ephemeral, no persistence)
- Message search (Elasticsearch + CDC)
- FB Live Comments (broadcast variant, SSE, mega-stream sampling)

---

## Area 2: Web Crawler / Scraping

### Status: VETTED (Generic Web Crawler deep-dive complete; Price Tracking + News Aggregator pending)

### The One Shared Pattern
A crawler is a **distributed graph traversal with a politeness governor**. The engine is a feedback loop: discover URLs → dedup at the gate → enqueue → fetch (respecting per-domain rate limits) → parse → store → discover more. Everything hard is a variant of one of two problems: **(a) not doing the same work twice** (URL dedup + content dedup) and **(b) not overwhelming any one domain or dependency** (politeness, DNS, storage). The system is **network-bound, not CPU-bound** — workers spend their time waiting on I/O, which is why hundreds of concurrent connections per server overlap the waiting.

### The Core Tension
**Even load-balancing vs cheap politeness.** Partitioning the frontier by domain makes politeness trivial (one worker owns a domain → local rate-limit, no coordination) but creates brutal skew (nytimes.com 10M URLs vs a blog's 50). Partitioning by URL hash balances load perfectly but forces politeness into a **shared, centralized** mechanism (Redis Lua). The design picks URL-hash + centralized politeness — trading local simplicity for balanced throughput. Name this trade explicitly in an interview.

### Key Numbers
- Scale: ~10B pages, ~100M domains
- Throughput: 10K–400K pages/sec (tunable); full crawl ~1 week @ ~16.5K/sec avg; provision 50–100K peak
- Fleet: ~250 servers × 100–400 concurrent connections (network-bound)
- Politeness default: ≤ 1 req/sec/domain (respect robots.txt `Crawl-delay`)
- Storage: raw 10B × 100KB = **1 PB → gzip ~100 TB**; metadata 10B × 300B = 3 TB × RF3 = 9 TB
- Bloom filter: 10 bits/URL → 1B = 1.25 GB, 10B = 12.5 GB, 1T = 1.25 TB (must distribute)
- Metadata writes: 16K–100K/sec (> single Postgres ~10–50K/sec → Cassandra)
- DNS: 100K/sec naive → ~100–1K/sec after two-level caching

### Three-Problem Comparison

| | Generic Crawler | Price Tracking (CamelCamel) | News Aggregator (Google News) |
|---|---|---|---|
| Goal | Broad coverage of the web | Track a fixed product set's price over time | Fresh, deduped, ranked news across sources |
| Signature challenge | Scale + politeness + dedup | **Change detection + re-crawl frequency** | **Freshness + cross-source dedup + ranking** |
| Frontier size | ~10B, ever-growing | Bounded (known product URLs) | Moderate (known news domains) |
| Re-crawl driver | Adaptive per-page churn | Per-product polling interval | Aggressive (minutes) for news sites |
| Dedup emphasis | URL + exact/near content | Price *value* change over time | Near-dup articles across outlets (SimHash) |
| Storage shape | Blob (HTML) + metadata | Time-series of prices | Article store + inverted index |

### Key Design Decisions
- **Frontier = Kafka, partition by hash(URL)** — even distribution, no skew; priority via separate topics (`frontier-high/normal/low/render`), since Kafka has no in-topic priority
- **Politeness = Redis Lua** — atomic GET→compare→SET on `politeness:{domain}` = {last_crawl_time, crawl_delay}; no lock (critical section stays in Redis)
- **URL dedup = bloom filter**, sharded by hash(domain), checked *before* enqueue; fail-open if a shard is down; rebuildable from Cassandra
- **Content dedup = SHA-256 (exact) + SimHash (near-dup)** — strip boilerplate before SimHash; Hamming distance < k → near-dup
- **robots.txt = Redis cache, 24h TTL**, checked at *crawl* time (rules change; enqueue-time rejection loses the URL)
- **Metadata = Cassandra, PK (domain, crawl_day), CK last_crawl_time DESC** — compound key prevents oversized partitions AND enables bounded cron scans; eventual consistency (stale read = one redundant fetch)
- **Raw HTML = S3**, keyed by content hash; gzip + tiering (Standard→Glacier)
- **Re-crawl = Cassandra (schedule) + 5-min cron (bounded scan) → Kafka (dispatch)** — adaptive interval (changed → ÷2, unchanged → ×2, floored by Cache-Control max-age); `If-Modified-Since`/ETag → 304 skips re-store
- **DNS = two-level cache** (per-server L1 + internal resolver cluster L2) + pre-warm
- **Failure = visibility timeout (retry) + DLQ** (distinct from scheduling — don't conflate)
- **Extensibility = `crawled-pages` Kafka output topic** — indexer/ranking/NLP subscribe as independent consumer groups without touching the crawl path

### THE Distinction (sharpest in the area)
**Scheduling is not dispatch, and a queue is not a scheduler.** Cassandra holds the *future* schedule (`next_crawl_time` for 10B URLs); Kafka holds only what's *ready NOW*; a cron bridges them by scanning the current time-bucket. Using SQS visibility timeout to *schedule* re-crawls turns the queue into a billion-message storage system — the wrong mental model. Visibility timeout is strictly for retry-on-worker-crash. (Cross-links to Area 21 Job Scheduling.)

### Key Contrasts / Recurring Threads
1. **Lock vs Lua** (recurring diagnostic) — "does the critical section leave Redis?" No → Lua (politeness, Tinder match, rate limiter); Yes → lock (Ticketmaster seat+payment).
2. **Partition to avoid skew** (recurring from Tinder/YouTube) — partition by the unit of work that balances load; add a time-bucket dimension when one logical key (domain) would create oversized/hot partitions.
3. **Consistency = cost of a stale read, not system size** (recurring) — crawler stale read = redundant fetch → eventual/AP; contrast Ticketmaster/Stripe strong.
4. **Precompute/decouple to flatten cliffs** (recurring from Area 7) — bounded cron scan + adaptive re-crawl keep load flat regardless of total URL count.
5. **Source-of-truth + derived split** (recurring) — Cassandra metadata (durable) is the rebuild source for the RAM bloom filter (derived).

### Cross-Area Links
- Message queues: Kafka vs SQS vs Redis Pub/Sub vs RabbitMQ (area 14) → frontier + output topic choice
- Bloom filter, SimHash, content addressing (area 27) → URL + content dedup
- Redis Lua atomicity (area 15) → politeness; contrast Redlock (area 23 contention)
- Cassandra compound partition keys + time-bucketing (area 25 / DynamoDB-Cassandra deep dives) → metadata schema
- Scaling Writes (area 25) → write-heavy metadata, Cassandra LSM
- Job Scheduling / cron + queue separation (area 21) → re-crawl scheduler
- Blob / object storage, tiering, content-hash keys (area 17) → raw HTML at PB scale
- Two-level caching / TTL (area 24) → DNS cache, robots.txt cache
- CDC / output topic fan-out (area 26) → `crawled-pages` → downstream consumers
- The scaling framework + messaging comparison canvas (`scaling_and_infra_reference.html`) was built/expanded this session — reusable across all areas

### Parked Deep-Dives (Area 2) — NOW RESOLVED in detailed_discussion §4
- **JS-rendered pages (SPAs):** two-pool architecture (fast HTTP + headless Puppeteer via `frontier-render`), render-on-detection, cache decision per domain; coverage vs cost trade
- **Crawl traps:** per-domain URL budget (Redis) + URL canonicalization (strip utm/session, sort params) + depth cap + near-dup throttle
- **Distributed bloom consistency:** fail-open on shard loss, rebuild from Cassandra, scalable bloom for growth
- **Cross-domain prioritization:** score = f(PageRank/Tranco importance, depth, freshness) → priority topics + starvation guard
- **Per-domain crawl-delay:** stored in `politeness:{domain}` key, populated from robots.txt
- **Multi-region:** regional clusters, region-tagged bloom, eventual cross-region replication
- **PB-scale storage:** gzip + text extraction + content dedup + tiering + content-hash keys

### Still open for future sessions
- **Price Tracking (CamelCamelCamel):** change-detection focus, price time-series, alerting on threshold, bounded frontier
- **News Aggregator (Google News):** aggressive freshness, cross-source near-dup clustering, ranking, inverted index (Elasticsearch + CDC)
