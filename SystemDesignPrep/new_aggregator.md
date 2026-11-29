News Aggregator (Google News) — System Design Revision Notes
Table of Contents
Problem Statement
Functional Requirements
Non-Functional Requirements
Core Entities
APIs
Back-of-the-Envelope Estimation (BOTE)
High-Level Design
Deep Dives
DD1: Pagination Consistency & Efficiency
DD2: Low-Latency Feed Reads at Scale
DD3: Ingestion Freshness — Within 30 Minutes
DD4: Efficient Media (Thumbnail) Delivery
DD5: Handling Traffic Spikes (Breaking News)
DD6: Category-Based Feeds
DD7: Personalized Feeds
Key Takeaways

1. Problem Statement

Design a news aggregation service (like Google News) that pulls articles from thousands of publishers worldwide and presents them to users in a scrollable, infinitely-paginated feed. Clicking an article redirects to the publisher's site — we don't host full article content.

1. Functional Requirements

In Scope:

Users can view an aggregated feed of news articles from thousands of global publishers
Users can scroll through the feed "infinitely" (pagination)
Users can click an article → redirected to publisher's website for full content
Users can browse category-specific feeds (Sports, Politics, Tech, Business, Entertainment, …) — DD6
Users get personalized feeds based on topic/publisher preferences and reading behavior — DD7

Out of Scope:

Save articles for later reading
Share articles on social media
3. Non-Functional Requirements

In Scope:

Availability > Consistency (CAP) — stale news is better than no news
Scale: 100M DAU baseline; 10M concurrent / region during breaking-news spikes; up to 10M peak requests for a single category
Low latency: feed load < 200ms globally (incl. thumbnails)
Freshness: articles in feeds within 30 minutes of publication — DD3
Spike resilience: per-region scale-out for breaking-news bursts — DD5

Out of Scope:

User data privacy/protection
Monitoring / observability
4. Core Entities
Entity Purpose Key Fields
Article Core content unit — appears in the feed id (ULID), title, summary, thumbnail_urls (multi-size CDN URLs), publish_date, publisher_id, region, category, url, media_urls
Publisher Source/origin of articles id, name, url, feed_url, region, priority (high/mid/low), ingestion_mode (webhook / rss / scrape)
User System user (may be anonymous) id, region, preference_vector (~few KB: topic weights, preferred publishers, behavioral signals)

Relationships:

Publisher 1 ──< Article
User.region + Article.region → regional feed selection
Article.category → category filtering (DD6)
User.preference_vector → personalization mixing (DD7)

Observations:

Metadata only — full article body lives on publisher's site.
We own thumbnails (S3 + CDN, multi-size).
region = primary partition dimension (drives caching + deployment + sharding).
category = secondary in-app filter (not a cache partition).
preference_vector is per-user but tiny — never per-article state per user.
5. APIs

Feed retrieval (final, v2):

GET /feed?cursor={cursor}&limit={limit}&region={region}&category={category?}&personalized={bool?}
   → { articles: Article[], next_cursor }
cursor = ULID of last article (monotonic).
Backed by Redis sorted set feed:<region> (DD2).
category → in-memory filter at Feed Service (DD6).
personalized=true → assemble feed by mixing category slices per user's preference vector (DD7).
Each Article carries multi-size CDN URLs for thumbnails; client uses srcset.

Earlier draft (v1, deprecated): offset pagination GET /feed?page=…&limit=… — replaced due to drift under top-of-list inserts (DD1).

Article click → redirect:

No dedicated API. Article carries publisher's url; browser navigates directly.
Real-world: Google News uses GET /article/{id} → log + 302 redirect for analytics. OOS.
Click / dwell / share events flow into the Behavior Pipeline for personalization (DD7).

Publisher webhook (DD3):

POST /webhooks/article-published
Headers: Authorization (shared secret / API key)
Body: { publisher_id, article_url, title, summary, publish_date, region, category, media_url, full_content? }
6. Back-of-the-Envelope Estimation (BOTE)
Inputs
100M DAU (baseline), 500M DAU (peak), 10M concurrent / region during breaking-news spikes
5–10 feed refreshes per user per day
p99 feed latency < 200ms
~50–100 articles/hour per regional slice during peak news
10,000+ publishers; 25+ categories; ~10 regions
Freshness target: 30 minutes
Thumbnail size: ~20–50 KB avg, 3 variants (150×100 / 300×200 / 600×400)
Redis: ~100K req/sec/instance
App server: 10K–100K concurrent connections/instance
~50M active users for personalization; preference vector ~few KB / user
Derived
Quantity Math Result
Feed requests/day (baseline) 100M DAU × 5–10 refreshes 500M – 1B requests/day
Feed QPS avg / peak (baseline) ÷ 86,400 / × 3–5 ~11K / 35–55K QPS
Feed QPS avg / peak (500M spike) 5B/day ~58K / 175–290K QPS
Cache size per region 1–2K articles × ~1 KB JSON ~1–2 MB/region
Total cache (all regions) ~10 regions × 2 MB ~10–20 MB (trivially in-memory)
RSS polls/hour (v1: every 3–6h) 10K ÷ 4h ~2,500/hour
RSS polls/hour (DD3 tiered) mixed cadence ~100,000/hour (40× increase)
Thumbnails viewed/day 100M × ~30 articles/session ~3B/day
Thumbnail egress (no CDN) 3B × 30 KB ~90 TB/day
Thumbnail egress (with CDN, ~90% hit) 90 TB × 10% ~9 TB/day from S3
Thumbnail storage/year (S3) 10K pubs × 10 articles/day × 365 × 3 sizes × ~30 KB ~3 TB/year
Redis instances (spike, per region) 10M ÷ 100K rps ~100 Redis instances/region at peak
App servers (spike, per region) 10M ÷ ~50K connections each ~200 servers/region at peak
Sorted sets — per-(region, category) caches (rejected, DD6) 25 × 10 250 separate keys
Sorted sets — regional-only caches (chosen, DD6) 1 per region ~10 keys
Per-request category filter cost (DD6) Read 1000 (~10ms) + filter (~1–2ms) <15 ms
Per-user pre-computed feed cache (rejected, DD7) 50M users × 1000 articles 50B entries — 200–500× regional caching
Preference vectors total (chosen, DD7) 50M × ~few KB ~100–500 GB (shardable)
Per-request personalization assembly cost (DD7) vector fetch (~1 ms) + regional read (~10 ms) + merge (~5 ms) <50 ms
Read : Write ratio ≈ 10,000 : 1

(~10K read QPS vs ~1 article/min per region) — the system's defining property.

Implications
10–50K feed QPS at <200ms → DB-direct serving impossible → caching mandatory (DD2)
30-min freshness target → 3–6h polling impossible → hybrid ingestion: webhooks + tiered RSS + scraping (DD3)
90 TB/day thumbnail egress → CDN mandatory (DD4); 90%+ edge hit drops origin to ~9 TB/day
10M concurrent / region → stateless Feed Service + Redis read replicas + regional deployment (DD5)
25 categories × 10 regions cache fan-out is unnecessary → rich cache values + in-memory filter (DD6)
50B per-user cache entries is infeasible → preference vectors + online assembly, not per-user pre-compute (DD7)
~1 write/min per region vs 10K reads/sec → write-side cost (CDC, workers, webhooks, image resize) is essentially free relative to read load
7. High-Level Design
Components
Component Role
Client Web/mobile app — requests feed, renders, redirects on click; uses srcset for thumbnails; sends personalized=true for logged-in users
API Gateway Routing, auth, rate limiting; request validation; entry point for publisher webhooks
Feed Service Read path — serves paginated feed from Redis. Stateless, horizontally autoscaled. Performs in-memory category filter (DD6) and personalized assembly (DD7).
Data Collection Service Hybrid ingestion (DD3): RSS pollers (tiered) + web scrapers + webhook handler. Normalizes, dedupes, extracts category, resizes thumbnails (DD4).
Webhook Endpoint POST /webhooks/article-published — push entry from publishers (DD3). HA + queue-decoupled.
Feed Generation Workers Consume CDC events from DB → update Redis regional feeds (DD2). Cached value = full article JSON (incl. category).
Behavior Pipeline (DD7) Queue + workers ingesting click / dwell / share events; updates user preference vectors asynchronously.
User Profile Store (DD7) KV store of preference_vector per user (Redis hash / DynamoDB).
Database Source of truth: Article, Publisher, User.
Redis Cache feed:<region> sorted sets with full article JSON values; master + many read replicas (DD5).
Object Storage (S3) 3 thumbnail sizes per article.
CDN (CloudFront) Edge caching for thumbnails — sub-200ms globally (DD4).
Regional Deployment (DD5) Each region runs its own Feed Service + Redis cluster, independently scaled.
Publishers (external) Thousands of RSS feeds, websites, and webhook callers.
Architecture (per-region deployment)
                          ───────────────── PER REGION ─────────────────
   Client
     │
     ▼
   API Gateway ────────────────────────────────┐
     │                                         │
     ▼                                         ▼
   Feed Service (autoscaled, stateless)    Webhook Endpoint
     │ ▲                                       │
     │ │ fetch preference_vector              ▼
     │ └─────────── User Profile Store    Queue
     │                                       │
     │ ZREVRANGE feed:<region>              ▼
     ▼                                  Data Collection Service
   Redis (master + N read replicas)    (RSS pollers + scrapers + webhook
     ▲                                  handler; image resize → S3 → CDN;
     │ CDC consumer                     dedupe, normalize, extract category)
     │                                       │
   Feed Generation Workers                   │
     ▲                                       │
     │                                       ▼
     └──────────────────────── Database (source of truth)
                                              ▲
                                              │
                                       Publishers (external)
                                       RSS / website / webhook

   ───── Click flow ─────
   Client click → browser navigates to article.url (publisher)
                → click event → Behavior Pipeline → User Profile Store

   ───── Thumbnail flow ─────
   Client <img srcset=…> → CDN edge (hit ~90%) → S3 (on miss)
Key Design Decisions
Separate Feed Service from Data Collection — different scaling profiles (read-heavy real-time vs write-heavy batch).
Hybrid ingestion (webhooks → RSS → scraping) for 30-min freshness across the long tail of publishers (DD3).
CDC-driven pre-computed regional feeds in Redis; cache is the primary read path, not an optimization (DD2).
S3 + CDN + multi-size thumbnails with srcset. Never BLOBs in DB (DD4).
Cursor pagination with monotonic ULID article IDs — single-column index, single-value cursor, no timestamp collisions (DD1).
Regional deployment + horizontal scale-out at every layer — exploit the natural regionality of news consumption (DD5).
Category = in-memory filter on rich regional cache values, not a separate cache partition (DD6).
Personalization = lightweight preference vectors + on-demand assembly from category slices — not per-user pre-computed feeds (DD7). ML offline, serving online.
8. Deep Dives
Deep Dive 1: Pagination Consistency & Efficiency

Topic: Paginating an infinite-scroll feed under constant top-of-list inserts.

Problem: OFFSET (page-1)*limit pagination breaks when new articles arrive between requests:

User on page 2 + 5 new articles publish → page 3 contains duplicates (or skips articles depending on ordering).
Also: OFFSET is O(n) at the DB — scans skipped rows.
50–100 articles/hour churn means this hits a single 10-min session multiple times.

Options:

Option Approach Pros Cons
A. Timestamp cursor WHERE published_at < cursor_ts ORDER BY published_at DESC LIMIT 20 Simple; stable reference; index on published_at Timestamp collisions (batch imports, automated systems) → missed/duplicated articles at boundary
B. Composite cursor (timestamp, article_id) Tuple comparison: WHERE (published_at, article_id) < (cursor_ts, cursor_id) Total ordering even with identical timestamps; used by Twitter, Instagram Composite cursor encode/decode; composite index (published_at, article_id)
C. Monotonic article IDs (ULID) WHERE article_id < cursor_id ORDER BY article_id DESC LIMIT 20 Simplest cursor (single value), single-column index, no collisions Must plan IDs upfront; distributed ID generation needs ULIDs or central ID service

Decision: Option C — ULIDs.

Articles ingested chronologically → newer IDs naturally rank higher.
ULIDs are lexicographically sortable + globally unique without a central ID server.
Single-column index, single-value cursor — minimum complexity.

Reference: keeps query to one index seek + 20-row scan → comfortably under 200ms budget.

Deep Dive 2: Low-Latency Feed Reads at Scale

Topic: Hitting <200ms feed latency at 10K–290K QPS.

Problem:

100M DAU × 5–10 refreshes/day = 500M–1B requests/day, ~10K avg QPS, ~50K peak.
Even with great indexes, DB-direct serving at this volume can't stay under 200ms.
This is the canonical "Scaling Reads" pattern — read:write ≈ 10,000:1, so pay any reasonable cost on the write path to make reads cheap.

Options:

Option Approach Pros Cons
A. Cache-aside with TTL Per-region Redis sorted set, 30-min TTL on whole key. Miss → query DB, populate cache. Simple; high hit rate; Redis <5ms (1) Misses still expensive; (2) up to 30-min staleness; (3) thundering herd at expiry — all users for a region hit DB simultaneously
B. CDC-driven pre-computed feeds DB → CDC stream → Feed Generation Workers update Redis sorted sets immediately. No TTL; bound size to top N (1000–2000) per region via ZADD + ZREMRANGEBYRANK. Sub-5ms reads always; immediate freshness; no thundering herd; cache is the primary read path More moving parts: CDC, queue, worker processes; data duplication; need cache-rebuild story

Decision: Option B — CDC pre-computation.

Why:

Eliminates the staleness window (news must be timely).
Removes thundering herd entirely.
Read path = single Redis sorted-set lookup; <200ms guaranteed.
Cache footprint trivial (~10–20 MB total across regions).

Implementation:

Cache key: feed:<region> → Redis sorted set.
Score: published_at timestamp (or ULID).
Member: full article JSON metadata (decision finalized in DD6 — enables in-memory category filter).
Write: ZADD feed:US <score> <article_json> then ZREMRANGEBYRANK feed:US 0 -2001 to keep only top 2000.
Read: ZREVRANGEBYSCORE feed:US (cursor_score -inf LIMIT 0 20.

Reference numbers:

10–50K QPS at <200ms → only achievable from in-memory cache.
~400 MB total cache footprint (if we include the JSON expansion) → trivially fits per Redis node; replicate for HA.
1 write/min/region vs 10K reads/sec → write-side overhead is cheap.
Deep Dive 3: Ingestion Freshness — Articles Within 30 Minutes

Topic: Reduce publish-to-feed latency from hours to minutes.

Problem:

v1 polls every 3–6 hours → users see breaking news from social media first.
NFR: articles in feeds within 30 minutes.
Constraints: 10,000+ publishers; can't unilaterally force them to do anything; not all even have RSS.

Interview tip: black-box this if junior/mid; senior candidates should ask "can I black-box?" then go one level deep on hybrid.

Options:

Option Approach Pros Cons
A. Tiered RSS polling Priority-based cadence: high 5–10 min, mid 30 min, low 2–3 h. Last-Modified + ETag to skip unchanged feeds. Simple; works with existing RSS Egress jumps 2.5K→100K req/hr; still reactive; not all publishers have RSS
B. Web scraping Crawl homepage/category pages with CSS selectors; fingerprint by URL/hash. Covers no-RSS publishers Brittle (HTML changes); slower; legal/ToS concerns; high maintenance
C. Publisher webhooks POST /webhooks/article-published with shared-secret auth. Real-time (<30s); push beats poll; lowest cost per article Requires publisher buy-in; smaller publishers may lack resources

Decision: Hybrid — Webhooks (preferred) → Tiered RSS (default) → Scraping (last-resort).

Why:

At 100M DAU, major publishers will adopt webhooks for distribution.
RSS covers the bulk (long tail of cooperative publishers).
Scraping fills the residual gap.
All paths converge into the same Data Collection Service normalization.

Trade-offs accepted:

Three pathways = three failure modes to monitor.
Scraping maintenance overhead.
Webhook endpoint needs HA + auth + idempotency (publishers may retry).
Must handle correlated bursts when a major story breaks → queue-decouple the webhook handler from downstream processing.

Reference numbers:

v1 (3–6h polling): ~2,500 req/hr → DD3 tiered: ~100,000 req/hr (40× increase, but webhooks reduce this for top sources).
Webhook end-to-end: <30s publish → feed.
Tiered RSS: 5–10 min for high-priority.
Combined: easily under 30-min freshness NFR.
Deep Dive 4: Efficient Media (Thumbnail) Delivery

Topic: Fast, cheap thumbnail loading for 100M+ users globally.

Problem:

BOTE: ~3B thumbnail loads/day × 30 KB = ~90 TB/day egress if served direct.
Publisher image URLs are unreliable → we must own copies.
Latency tail at the edge directly hurts the <200ms feed budget.

Options:

Option Approach Pros Cons
A. BLOBs in DB Store binary image data in DB rows Trivially co-located Wrecks DB perf — memory & backups bloat; slows every query. Anti-pattern.
B. S3 + URL ref Resize to thumbnail, upload to S3, store URL in DB Proper separation of concerns Global latency from distant S3 regions; egress cost; no per-device sizing
C. S3 + CDN + multi-size variants Resize on ingest to 3 sizes (150×100 / 300×200 / 600×400); upload all to S3; serve via CloudFront; client uses HTML srcset Sub-200ms global delivery; ~90%+ CDN hit drops origin egress by 10×; correct image per device 3× storage (negligible at this scale); CDN config/invalidation

Decision: Option C — S3 + CloudFront + multi-size.

Why:

3B loads/day mandates an edge cache.

90% CDN hit rate → origin egress collapses from 90 TB to ~9 TB/day.

srcset saves bandwidth on mobile while serving sharp images to retina.
Storage (~3 TB/year) is rounding error vs. egress savings.

Implementation:

Resize on ingest (Data Collection Service): one pipeline stage producing 3 outputs (WebP w/ JPEG fallback).
Store as s3://thumbs/<article_id>/{150,300,600}.webp.
Article.thumbnail_urls = map { small, medium, large } → CDN URLs.
Client <img srcset="..."> — browser picks per device pixel ratio + viewport.
Deep Dive 5: Handling Traffic Spikes (Breaking News)

Topic: Survive 10M concurrent users per region during breaking-news events.

Key insight:

News consumption is regional. Deploy infrastructure per region → each regional deployment handles only its own traffic + content. One impossible global problem → many manageable smaller ones. Spikes in one region don't degrade others.

Per-layer scaling analysis:

Layer Bottleneck at spike Scaling strategy Reference
Feed Service (app) Single server caps at 10K–100K connections Horizontal autoscaling: stateless instances behind L7 LB; autoscale on CPU/memory 10M ÷ ~50K connections = ~200 servers/region peak
Database Cannot handle 10M concurrent reads Already protected by cache (DD2) — DB only on cold/missing cache DB QPS at spike ≈ 0
Redis ~100K req/sec/instance Master + many read replicas. Writes to master; reads load-balanced across replicas. Sentinel manages master failover. Replication lag <200ms. 10M ÷ 100K = ~100 Redis instances/region peak
Object storage / media Egress + latency CDN (DD4) absorbs at edge — 90%+ hit rate Origin egress stays ~10% of total
Ingestion Webhook bursts on major stories Autoscale handlers + queue-decouple Queue absorbs correlated bursts

Decision: Regional deployments + horizontal scale-out at every layer.

Trade-offs accepted:

Replication lag <200ms — acceptable for news.
More regional clusters to operate, but each is small + uniform.
Cross-region users (expat scenarios) pay a latency cost but don't crash anything.

What does NOT change:

Basic component diagram — we're scaling out, not redesigning.
DB — cache makes it irrelevant to spikes.
Pagination — ULID cursors work identically at 100 or 100K QPS.

Generalization: without Redis, the pattern is the same — consistent-hash data across instances; keep replicas of each shard for read load + failover.

Deep Dive 6: Category-Based Feeds (Sports, Politics, Tech, …)

Topic: Support filtering the regional feed by category.

Problem:

~25+ categories; up to 10M peak requests for a single category (e.g., NBA finals → Sports).
DD2 cache is region-only — can't serve ?category=sports directly.
Without a good design, every category request hits the DB → 50M+ DB ops at peak → connection-pool exhaustion.

Options:

Option Approach Pros Cons
A. DB filter per request WHERE region=? AND category=? with composite index Minimal change Every request hits DB; cache becomes useless for category requests
B. Per-(region, category) pre-computed caches Maintain feed:sports:US, etc. CDC fans out each article to all relevant sets. <5ms reads 250 keys to manage; complex invalidation; 25× memory; cross-key consistency during high publish volume
C. Regional cache with rich values + in-memory filter Store full article JSON in feed:<region> (not just IDs). On ?category=X, read top 1000 (ZREVRANGE feed:US 0 999), filter in memory by category, paginate. Only ~10 cache keys; no fan-out; trivial code change; reuses CDC pipeline Slightly larger cache values; ~10–15 ms extra per request; rare categories may under-fill

Decision: Option C — rich regional cache + in-memory filter.

Why:

Reading 1000 from Redis (~10 ms) + in-memory filter (~1–2 ms) = <15 ms total — well under 200 ms.
Cache memory barely changes (~1–2 MB/region).
Only ~10 keys vs 250 → 25× operational simplicity at zero perf cost.
No CDC fan-out — each article lives in exactly one regional cache.
Easiest evolution from DD2 — change cache value type, add a filter step.

Trade-offs accepted:

For rare categories (e.g., only 5/1000 cached articles match), the response may come up short → fall back to DB query for older articles. Acceptable since unpopular categories have lower request volume.
Slightly more bytes Redis ↔ Feed Service.

Lesson: when faced with a new filter dimension, ask first if it can be satisfied in-app from existing cached data. Often the cheapest correct answer is also the simplest. Resist multiplying cache keys per filter dimension.

Deep Dive 7: Personalized Feeds

Topic: Tailor feeds to each user's topic preferences, preferred publishers, and reading behavior.

Problem:

Users expect feeds prioritizing topics they care about and content similar to what they've engaged with.
The ranking function is itself an ML model — we abstract it away for system design and focus on where it runs and what data it needs.
Must still hit 200ms p99; can't blow up memory; can't lose breaking-news coverage entirely.

Options:

Option Approach Pros Cons
A. Real-time scoring per request Score thousands of articles against user profile on every request (collaborative filtering, topic match, freshness, publisher pref) Maximum fidelity; always up-to-date Blows the 200ms budget — billions of ops/hr; costs explode under traffic spikes
B. Per-user pre-computed feeds feed:user:<id> sorted set per active user; workers score each new article per user Reads as cheap as DD2 (~5ms) Memory explodes: 50M × 1000 = 50B entries — 200–500× larger than category caching. Writes explode too (re-score every article × every user). Stale on rapid interest shifts. Can miss breaking news (filter bubbles).
C. Preference vector + on-demand assembly Store small (~few KB) preference vector per user (topic weights, publisher prefs, recency bias). At request time, fetch vector, take "slices" from existing category buckets (DD6 in-memory filter), weighted-merge (e.g. 60% tech + 30% business + 10% trending). Optional breaking-news boost. ~100× memory reduction vs B (vectors total ~100–500 GB across 50M users); reuses existing cache infra; ML stays offline; fits 200ms budget; breaking news handled via global boost Shallower personalization than full per-article scoring; tuning needed to avoid filter bubbles and "feels generic"; eventual-consistency lag on vector updates

Decision: Option C — preference vectors + on-demand assembly.

Why:

Memory: 50M × ~few KB = ~100–500 GB total — shardable across a KV store. Option B = 50B entries (~1000× larger and per region).
Compute: vector fetch (~1 ms) + regional read (~10 ms — already done for DD6) + bucket by category (~2 ms) + weighted merge (~5 ms) = <50 ms.
Reuses existing infrastructure: regional cache (DD2) + in-app bucketing (DD6) already gives us category slices for free. Personalization is purely an assembly layer.
Breaking-news safety: tunable weights → boost trending slice during major events even on personalized feeds.
ML separation: recommender is offline; its output is the preference vector; online serving stays simple.

Trade-offs accepted:

Lower fidelity than per-article scoring — fine for most users; power users may notice.
Preference vectors lag real-time behavior (eventual consistency via Behavior Pipeline) — acceptable since interests evolve slowly.
Mixing-ratio tuning is its own ongoing problem (filter bubbles vs. genericness) — A/B test live.

Implementation:

Vector schema (illustrative): { topic_weights: {tech: 0.6, business: 0.3, ...}, preferred_publishers: [pub_ids], recency_bias: 0.7, last_updated: ... }. Lives in per-region User Profile Store.
Behavior Pipeline: click/dwell/share events → queue → workers exponentially-weight-update topic weights from recently-clicked categories.
Feed Service assembly:
Fetch preference_vector.
ZREVRANGE feed:<region> 0 999 (already needed for DD6).
Bucket by category in-memory.
Take K from each bucket proportional to topic weights; apply publisher boost + recency.
Merge, dedupe, paginate, return.
Anonymous / cold-start: fall back to regional feed (personalized=false).
Breaking-news boost: global multiplier on trending bucket — ops-flagged or auto-triggered by publish-rate anomalies.

Internal consistency note: DD6 chose not to maintain per-(region, category) caches. DD7's "category slices" come from in-memory bucketing of the regional cache (the DD6 filter step), not from dedicated category caches. The regional read happens anyway and bucketing is essentially free.

Lesson: push the heavy lifting offline (ML → vector) and keep online serving as a thin assembly layer over existing caches. Avoid pre-computing per-user state at scale — the memory bill is brutal.

1. Key Takeaways
Patterns (reusable across problems)
Aggregator pattern: ingest from many sources, don't own content → metadata-only storage + redirects.
Separate read & write services when scaling profiles diverge (read-heavy real-time vs write-heavy batch).
Own your media — don't hot-link from upstream you don't control.
Cursor pagination + monotonic IDs (ULID) for any chronological infinite-scroll feed. Offset pagination is almost always wrong.
Pre-compute, don't cache-aside, for read-heavy timelines. Bound caches by count (ZREMRANGEBYRANK), not TTL — avoids staleness and thundering herd.
CDC as the bridge from transactional DB to read-optimized caches.
Push > pull when freshness matters. Webhooks invert polling — fewer wasted requests, near-real-time.
Tiered work scheduling — not every upstream needs the same cadence. Classify by importance/frequency and allocate resources accordingly.
Never store BLOBs in the DB. Object storage + CDN + multi-size + srcset is the standard play for media at scale.
Use natural partitioning of the domain. News = regional → regional deploys. Turn one impossible global system into many manageable smaller ones.
Statelessness is the precondition for cheap horizontal scale. Stateless services + autoscaling groups "just work."
Spike capacity = read replicas + autoscaling, not bigger machines. Scale out, not up.
The cache protects the DB from the spike, not the other way around. Once cache + CDC exists, DB is no longer in the hot path.
Secondary filters belong in the app layer, not as new cache partitions. Pick the right primary partition, then ride secondary dimensions on enriched cache values + cheap in-memory filtering.
Cache the value, not just the pointer. Rich cache values (JSON metadata vs. IDs) cost almost nothing and unlock downstream optimizations.
Personalization = offline modeling + lightweight per-user state + online assembly. Push ML offline; keep serving as a thin assembler over existing caches. Never pre-compute per-user feeds at scale.
Mix, don't multiply. When personalization is needed, blend slices from existing caches with a tunable ratio rather than creating a new cache axis per user.
Interview-worthy framings
Justify every scaling choice with BOTE numbers, not adjectives:
"1B requests/day → ~10K avg QPS, ~50K peak at 200ms target → DB is mathematically out of the question." (DD2)
"10M ÷ 100K rps = 100 Redis instances/region at peak." (DD5)
"1000 entries × ~10ms read + 2ms filter = <15ms total." (DD6)
"50B per-user entries vs ~500 GB total preference vectors → 100× memory reduction." (DD7)
Quote the read:write ratio (~10,000:1) as the system's defining property — it justifies caching, CDC, pre-computation, regional deploys, and "ML offline, serving online" all at once.
For every new feature dimension (category, personalization), ask: "Can existing caches serve this with a small enrichment?" Resist multiplying cache keys.
Lead with the simpler design, walk through how it breaks, then justify complexity only as the simple design fails. Walking the bad option first (BLOBs in DB; per-user pre-compute) shows pattern recognition.
Start API design with the simplest viable approach (offset pagination), explicitly flag its limits, and defer the fix to a deep dive.
When justifying service splits, frame in terms of workload shape (read vs write, batch vs real-time), not just "separation of concerns."
For spike handling: lead with the regional insight. Then walk through each layer asking "what breaks here?" and "how do we scale it out?"
Distinguish scale up vs scale out explicitly — at this scale, only scale-out works.
When asked about spike traffic, the first answer should be "can we exploit a natural partition?" (region, user-id, tenant, etc.). If yes, the problem mostly evaporates.
For ML-flavored features: abstract the model and focus on data flow — what feeds the model, where the output lives, how the serving path consumes it. Interviews want systems, not gradients.
For ingestion freshness: open with "can I black-box the ingestion pipeline?" — shows you know when to go deep vs. when to defer.
Named patterns to call out by name in interviews: "Scaling Reads", "push vs pull", "object storage + CDN", "regional sharding", "stateless horizontal scaling", "rich cache values + in-app filter", "offline modeling + online assembly".

End of notes.
