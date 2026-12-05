# News Aggregator (Google News) — Detailed Discussion Notes

**Area:** 2 (Web Crawler & Scraping)
**Mode:** COACHING · DEEP-DIVE · CONCEPT-FIRST
**Source:** Hello Interview — News Aggregator Google News + Alex Xu references + general knowledge
**Session date:** 2026-12-05

---

## 1. Requirements & Scope

### Functional Requirements (Core)
1. **Ingest articles from publishers** — continuously collect from thousands of publishers via RSS feeds, web scraping, or webhooks. Deduplicate at ingestion so the same story doesn't produce duplicate entries.
2. **Serve a regional news feed** — users see a feed of recent articles relevant to their region, ordered by recency.
3. **Infinite scroll** — cursor-based pagination, no manual page loads.
4. **Click-through to publisher** — clicking redirects to the publisher's original URL. We don't host article content.

### Below the Line
- Personalization by interest/genre (discussed as an enhancement)
- Save/bookmark articles
- Share articles
- Full article search (discussed as an extension, added to final architecture)
- Analytics on click-through
- Breaking news push notifications (noted as a separate CDC consumer → Notification Service)

### Non-Functional Requirements (Core)
1. **Availability >> Consistency** — stale feed acceptable, empty feed is not.
2. **Scale:** 100M DAU, spikes to 500M during breaking news.
3. **Feed latency:** < 200ms.
4. **Freshness:** high-priority articles appear in feeds within minutes (RSS) or seconds (webhooks).

### Key Estimation Numbers
| Metric | Value | Derivation |
|---|---|---|
| Read QPS (steady) | ~10K | 100M DAU × 10 refreshes/day ÷ 86,400 |
| Read QPS (spike) | Millions | 10M concurrent per region, burst in seconds |
| Write QPS | ~1/sec | 5K publishers × 20 articles/day ÷ 86,400 |
| Read:Write ratio | ~10,000:1 | Extreme read-heavy — entire design orients around making reads free |
| Article metadata size | ~1-2 KB | Title + summary + URLs + IDs + category + region |
| Storage/day | ~100-200 MB metadata, ~5 GB thumbnails | Not storage-bound |
| Storage/year | ~35 GB metadata | Single Postgres instance easily |

### Key Requirement Insight
The 10,000:1 read-to-write ratio means the entire architectural effort goes into the read path: pre-computed cached feeds, horizontal read scaling, CDN for media. The write path is trivially simple.

---

## 2. The Two-Plane Architecture

The system has two decoupled planes:

### Ingestion Plane (Write Path)
**Purpose:** Get articles from publishers into the database.

Three ingestion mechanisms, all funneling through a single Ingestion Service:

| Mechanism | How it works | Latency | Coverage |
|---|---|---|---|
| **RSS Polling** (tiered) | Pollers fetch publisher RSS feed URLs on a schedule. High-pri: 5-10 min, Mid: 30 min, Low: 2-3 hrs | 5-10 min best case | Publishers with RSS feeds |
| **Webhooks** (push) | Publishers POST to `/webhooks/article` when they publish | Seconds | Publishers who implement our API |
| **Web Scraping** (fallback) | Scraper visits publisher homepages, extracts article links and content | Variable | Publishers without RSS or webhooks |

**Key correction from session:** RSS is pull-based (we poll), not push. Webhooks are the push mechanism. This matters for the freshness story.

**Ingestion Service** is the single write gateway. All three mechanisms feed into it. It owns:
1. Content hashing (SHA-256 of article body)
2. Bloom filter dedup check
3. Postgres INSERT with ON CONFLICT
4. Thumbnail download, resize, S3 upload
5. Category extraction (from RSS tags or NLP)
6. Region assignment (from publisher metadata)

### Serving Plane (Read Path)
**Purpose:** Deliver personalized, paginated feeds to users.

**Flow:** Client → API Gateway → Feed Service → Redis (user prefs + regional feed sorted set) → in-memory category filter → cursor pagination → response.

Postgres is the fallback, not the primary read path. All happy-path reads hit Redis.

---

## 3. Content Dedup — Two Layers

### Layer 1: Bloom Filter (fast, approximate)
- **Where:** Centralized Redis (RedisBloom module), shared across all Ingestion Service instances.
- **Key:** `BF.EXISTS content_dedup {sha256_hash}`
- **Memory:** ~36M articles/year × 10 bits = ~45 MB. Trivially fits.
- **Behavior:** "Definitely not seen" → proceed to DB insert. "Maybe seen" → fall through to DB check.
- **Why centralized:** Ingestion Service scales horizontally. If the Bloom filter were in-process memory, each instance would have a partial view and duplicates would slip through. Same reasoning as centralizing politeness in the crawler session.

### Layer 2: Postgres UNIQUE Index (slow, definitive)
- **Index:** `UNIQUE (content_hash)` on articles table.
- **Query:** `INSERT ... ON CONFLICT (content_hash) DO NOTHING`
- **Behavior:** Atomic upsert. No race condition between check and insert. First publisher wins.
- **Why both layers:** Bloom filter handles 99% of duplicate rejections without touching the DB. The UNIQUE index is the safety net for Bloom false positives and the correctness guarantee.

### What's NOT Covered: Near-Duplicate Detection
- SHA-256 catches exact republished copies.
- Different articles about the same event (CNN vs Reuters earthquake coverage) produce different hashes and both get stored.
- **SimHash** could detect these via Hamming distance, but requires different data structures (bit permutation tables, not Bloom filters).
- **Interview framing:** Acknowledge the gap, name SimHash, but frame the solution as **story clustering** (group related articles) rather than aggressive dedup. Users often want multiple perspectives on the same story.

---

## 4. CDC Pipeline — The Spine of the Architecture

### Why CDC Over Dual-Write
**Problem:** Ingestion Service writes to Postgres AND needs to update Redis. If it writes to both directly (dual-write), a crash between the two creates inconsistency — article in DB but not in cache, or vice versa.

**Solution:** Write to Postgres only. Debezium reads the Write-Ahead Log (WAL) and publishes events to Kafka topic `article-events`. Downstream consumers update derived stores independently.

### Kafka Consumer Group Model
**Critical concept clarified in session:** Multiple consumer groups independently read from the same Kafka topic. Each group maintains its own offsets. They don't compete or interfere.

```
Topic: article-events (all partitions)
│
├── Consumer Group A: "feed-gen-workers"
│   → Reads every message, maintains own offsets
│   → ZADD to Redis sorted sets per region
│
└── Consumer Group B: "es-index-workers"
    → Reads every message, maintains own offsets
    → Indexes article into Elasticsearch
```

**Rule within a group:** Each partition assigned to exactly one consumer (prevents duplicate processing).
**Rule across groups:** Every group sees every message independently (fan-out).

### Crash Recovery
- Feed Gen Worker crashes → resumes from last committed Kafka offset → replays missed events → Redis catches up.
- Kafka retains events for 7 days (default). Even hours of downtime = zero data loss.
- Articles remain in Postgres (source of truth) throughout. The only impact is a temporarily stale Redis cache.
- **No custom backfill logic needed.** The architecture handles recovery natively. (Contrast with the crawler session where custom backfill was initially over-engineered.)

### Latency Budget
| Hop | Latency |
|---|---|
| Publisher publishes → Poller discovers (high-pri RSS) | 0–10 min |
| Publisher publishes → Webhook arrives | ~seconds |
| Ingestion Service: Bloom + Postgres INSERT | ~5-10ms |
| Debezium reads WAL → publishes to Kafka | ~1-5 sec |
| Feed Gen Worker consumes → ZADD to Redis | ~100ms |
| **Total ingestion-to-cache** | **~10 min (RSS) or ~5 sec (webhook)** |
| User request → Gateway → Feed Service → Redis → response | **~50-100ms** |

Bottleneck is discovery time (polling frequency), not pipeline latency.

---

## 5. Redis Cache Design

### Feed Sorted Sets
- **Key pattern:** `feed:{region}` (e.g., `feed:IN`, `feed:US`)
- **Members:** JSON strings containing full article metadata (id, title, summary, url, thumbnailUrl, category, publisherName, publishDate)
- **Score:** Timestamp (for chronological ordering)
- **Size:** ~1K–2K articles per region, pruned via `ZREMRANGEBYRANK`
- **Write:** `ZADD feed:{region} {timestamp} {article_json}` (by Feed Gen Worker)
- **Read:** `ZREVRANGE feed:{region} 0 999` (by Feed Service)
- **Pruning:** `ZREMRANGEBYRANK feed:{region} 0 -1001` (keep newest 1000)

### Why One Set Per Region (Not Per Region×Category)
- 20 regions × 25 categories = 500+ sorted sets
- Each needs separate pruning, monitoring, invalidation
- In-memory filtering adds ~2ms on 1K articles — negligible
- Category metadata included in each cached article's JSON
- **Principle:** Simple cache topology, complex application logic > complex cache topology, simple application logic

### User Preferences Cache
- **Key pattern:** `user_prefs:{userId}`
- **Value:** JSON array of category strings, e.g., `["sports","politics","tech"]`
- **Size:** ~300 bytes per user
- **TTL:** 10 minutes (cache-aside: miss → query Postgres users table → cache)
- **Cardinality:** At 10K users/sec with 10-min TTL, manageable memory footprint

### Scaling for Spike (10M Concurrent)
- One Redis master per region (handles writes from Feed Gen Worker)
- ~100 read replicas per region (handles 10M reads at 100K/instance)
- Sentinel for automatic failover
- Replication lag: typically <200ms. Acceptable because Availability >> Consistency.

---

## 6. Cursor-Based Pagination

### Why Not Offset-Based
Offset pagination (`LIMIT 20 OFFSET 40`) breaks when new articles are added: content shifts, users see duplicates or miss articles. With thousands of publishers adding articles throughout the day, this drift is constant.

### ULID Cursor Design
- Article IDs are ULIDs: monotonically increasing, lexicographically sortable, encode timestamp.
- Cursor = ULID of the last article the client received.
- Client sends: `GET /feed?region=IN&cursor=01JAR_ARTICLE_472&limit=20`
- **Redis path:** Fetch 1K articles, scan array for `id < cursor`, take next 20 passing category filter.
- **Postgres fallback:** `WHERE region = 'IN' AND id < '01JAR_CURSOR_ID' ORDER BY id DESC LIMIT 20`

### Source's Pagination Progression (Good → Great)
1. Offset-based → drift problem
2. Timestamp cursor → collision when articles share timestamps
3. Composite cursor (timestamp + article_id) → works but complex
4. **Monotonic IDs (ULID)** → simplest, single-column index, no collisions

### Edge Cases Discussed
- **New articles while scrolling:** Cursor creates a frozen view. New articles appear above the cursor. User sees them on pull-to-refresh (no cursor = start from top). Same as Twitter/Instagram.
- **Deleted cursor article:** `id < cursor` is a boundary comparison, not a lookup. B-tree finds the position where the ULID would sit, scans downward. Deletion doesn't break pagination.
- **Cursor beyond Redis cache:** All 1K cached articles have higher IDs → zero results from filter → fall back to Postgres (which has full history) or return empty page with `nextCursor: null`.

---

## 7. Data Model

### Articles Table (Postgres)
```sql
CREATE TABLE articles (
    id              VARCHAR(26) PRIMARY KEY,  -- ULID, monotonic
    title           VARCHAR(500),
    summary         TEXT,
    url             VARCHAR(2000),            -- redirect to publisher
    thumbnail_url   VARCHAR(2000),            -- S3 link
    content_body    TEXT,                      -- for search indexing (not sent to client)
    region          VARCHAR(10),
    category        VARCHAR(50),
    publish_date    TIMESTAMP,
    content_hash    CHAR(64),                 -- SHA-256
    publisher_id    UUID REFERENCES publishers(id),
    created_at      TIMESTAMP DEFAULT NOW()
);

CREATE UNIQUE INDEX idx_articles_content_hash ON articles(content_hash);
CREATE INDEX idx_articles_region_id ON articles(region, id DESC);
```

### Publishers Table
```sql
CREATE TABLE publishers (
    id              UUID PRIMARY KEY,
    name            VARCHAR(255),
    url             VARCHAR(2000),            -- homepage (scraper uses this)
    rss_feed_url    VARCHAR(2000),            -- nullable if no RSS
    scrape_type     VARCHAR(10),              -- 'rss', 'webhook', 'scrape'
    priority        VARCHAR(10),              -- 'high', 'mid', 'low'
    webhook_secret  VARCHAR(255),             -- nullable if not webhook-enabled
    region          VARCHAR(10),              -- default region for articles
    last_polled_at  TIMESTAMP,
    created_at      TIMESTAMP DEFAULT NOW()
);

CREATE INDEX idx_publishers_poll ON publishers(scrape_type, priority, last_polled_at);
```

### Users Table
```sql
CREATE TABLE users (
    id              UUID PRIMARY KEY,
    region          VARCHAR(10),
    categories      JSONB DEFAULT '[]',       -- ["sports","politics","tech"]
    created_at      TIMESTAMP DEFAULT NOW()
);
```

**Why JSONB for categories:** We only ever read one user's preferences to populate their cache entry. We never query "find all users who like sports." A join table adds complexity for no benefit.

### Index Strategy Summary
| Index | Access Pattern | Query |
|---|---|---|
| `PRIMARY KEY (id)` | Single-article lookup | `SELECT ... WHERE id = ?` |
| `UNIQUE (content_hash)` | Dedup at ingestion | `INSERT ... ON CONFLICT (content_hash) DO NOTHING` |
| `(region, id DESC)` | Fallback feed query | `WHERE region = 'IN' AND id < cursor ORDER BY id DESC LIMIT 20` |
| `(scrape_type, priority, last_polled_at)` | Poller scheduling | `WHERE scrape_type = 'rss' AND priority = 'high' AND last_polled_at < ?` |

---

## 8. API Contracts

### User-Facing
```
GET /feed?region=IN&cursor={articleId}&limit=20
Headers: Authorization: Bearer {jwt}
Response: {
  articles: [{ id, title, summary, url, thumbnailUrl, category, publisherName, publishDate }],
  nextCursor: "01JAR..."  // null = end of feed
}
```

```
GET /search?q=earthquake+india&region=IN&cursor={articleId}&limit=20
Headers: Authorization: Bearer {jwt}
Response: {
  articles: [...],
  nextCursor: "01JAR..."
}
```

### Publisher-Facing
```
POST /webhooks/article
Headers: X-Webhook-Secret: {shared_secret}
Body: { title, summary, url, imageUrl, publishDate, category?, region? }
Response: 201 Created | 409 Duplicate | 401 Unauthorized
```

### Internal (Service-to-Service)
```
POST /internal/ingest
Body: { title, summary, url, imageUrl, publishDate, category, region, publisherId, contentBody }
```
contentBody is used for SHA-256 hash computation, then stored in Postgres for search indexing (CDC → Elasticsearch). It is NOT returned to clients.

---

## 9. Technology Selection

| Component | Choice | Key Reason | Rejected Alternative |
|---|---|---|---|
| Primary DB | Postgres (single instance) | Low writes (~1/sec), need UNIQUE constraint for dedup, ACID. ~35 GB/year easily fits. | Cassandra (no uniqueness enforcement), DynamoDB (overkill) |
| Feed Cache | Redis sorted sets | Range queries (ZREVRANGE), server-side pagination, bounded pruning (ZREMRANGEBYRANK) | Memcached (no sorted structures, can't do range queries) |
| CDC | Debezium + Kafka | WAL-based guarantees (every committed row → event), 7-day replay for crash recovery | App-level dual-write (no replay buffer, crash gap between DB write and event publish) |
| Object Storage | S3 + CloudFront CDN | Immutable thumbnails, >95% CDN hit rate, global edge caching, request collapsing | Direct S3 (high latency for distant users) |
| Bloom Filter | Redis (RedisBloom module) | Shared across Ingestion Service instances (centralized), workers stay stateless | In-process memory (partial views per instance, dedup leaks) |
| Search | Elasticsearch | Inverted index for full-text search, derived view via CDC consumer group | Postgres full-text search (doesn't scale as well, mixed read/write workload) |
| Postgres HA | Read replica | Handles rare cache-miss fallback reads without loading primary | Sharding (unnecessary at this data volume) |

---

## 10. Scalability Summary

| Component | Steady State | At Spike (10M concurrent) | Strategy |
|---|---|---|---|
| Cloud LB | Managed | Auto-scales | AWS ALB/NLB, transparent |
| API Gateway | ~10 instances | 100-200 instances | Stateless, horizontal scale, ~50-100K conn/instance |
| Feed Service | ~10 instances | ~100 instances | Stateless, horizontal scale |
| Redis (per region) | Master + few replicas | Master + ~100 replicas | Write to master, reads load-balanced across replicas |
| CDN | Global edges | Same (absorbs spike) | Edge cache + request collapsing. S3 sees ~20 req while CDN serves ~10M |
| Postgres | 1 primary + 1 replica | Same (near-zero spike load) | CDC feeds Redis; DB is write-only + rare fallback |
| Ingestion Service | 2-3 instances (HA) | Same | Write volume doesn't spike with user traffic |
| Kafka | Small cluster | Same | Write volume unchanged |

**Key insight:** More users reading doesn't mean more articles being published. The write path doesn't need to scale during user-traffic spikes. This asymmetry is the defining scaling characteristic.

---

## 11. Extensions Discussed

### Elasticsearch for Article Search
- Same CDC topic, second Kafka consumer group ("es-index-workers")
- Indexes article title, summary, body, region, category
- Search Service queries Elasticsearch directly (never touches Postgres for search)
- Replication lag: 1-5 seconds (acceptable for search — users search for topics, not just-published articles)
- Postgres stores `content_body` to enable CDC propagation to ES

### Push Notifications for Breaking News
- Third CDC consumer group on the same `article-events` topic
- Consumes article events, checks if high-priority → publishes to Notification Service (Area 3)
- APNS/FCM delivers push to users in the relevant region
- Feed = pull surface (browse at your own pace). Push = interrupt surface (breaking alerts). Complementary, not competing.

### Category-Based Feeds
- Source's "Great" solution: store category in cached article JSON, filter in-memory at read time
- Avoids 500+ composite Redis keys (20 regions × 25 categories)
- In-memory filter cost: ~2ms on 1K articles — negligible vs. cache topology complexity

### Personalization
- Source's "Great" solution: lightweight preference vector per user (kilobytes), mix pre-computed category feeds at read time
- 60% tech + 30% business + 10% trending — dynamic assembly from existing category caches
- Avoids per-user feed caches (would need 50B entries for 50M active users)

### Region Mobility
- Region derived from IP at request time (GeoIP lookup by client or API Gateway)
- No DB update, no cache invalidation, no reindexing
- Simpler than Tinder (where location change requires reindexing in spatial index + affects other users)
- User prefs (categories) independent of region — travel doesn't change your interests

---

## 12. SQL Patterns Taught

### Upsert for Dedup
```sql
INSERT INTO articles (...) VALUES (...)
ON CONFLICT (content_hash) DO NOTHING;
```
Atomic: no race condition between check and insert. UNIQUE index enforces correctness + accelerates conflict detection. O(log n) B-tree lookup.

### Feed Query with Cursor
```sql
SELECT id, title, summary, url, thumbnail_url, category, publish_date, publisher_id
FROM articles
WHERE region = 'IN' AND id < '01JAR_CURSOR' ORDER BY id DESC LIMIT 20;
```
Index `(region, id DESC)` enables range scan: open "IN" section of B-tree, jump to cursor position, read 20 entries forward. Touches only the rows it returns.

### Poller Scheduling
```sql
SELECT id, name, rss_feed_url, region FROM publishers
WHERE scrape_type = 'rss' AND priority = 'high' AND last_polled_at < NOW() - INTERVAL '5 minutes'
LIMIT 100;
```
Index `(scrape_type, priority, last_polled_at)` matches the query exactly.

---

## 13. Cross-Area Connections

| Concept | Area | Connection |
|---|---|---|
| CDC-driven cache population | Area 10 (Ad Click), Area 26 (CDC) | Same pattern: DB write → WAL → Kafka → worker → derived store |
| Fan-out via Kafka consumer groups | Area 10 (Ad Click), Area 14 (Kafka) | Same topic, independent consumers. Used for Redis + ES + future notifications |
| Cursor pagination / ULID | Area 31 (Unique ID), Area 5 (WhatsApp) | Monotonic-ID-as-cursor — same pattern |
| Redis sorted sets for feed | Area 7 (Gaming Leaderboard) | ZADD + ZREVRANGE for ranked/ordered data |
| CDN / blob storage | Area 17 (Large Blobs), Area 6 (YouTube) | S3 + CloudFront for immutable media |
| Scaling Reads: read replicas | Area 24 (Scaling Reads), Area 18 (Yelp) | Cache-first, replicas for throughput, single Postgres for writes |
| Bloom filter dedup | Area 2 (Crawler), Area 27 (Big Data) | Centralized Bloom in Redis, fail-safe to UNIQUE index |
| Tiered scheduling | Area 21 (Job Scheduling), Area 2 (Crawler re-crawl) | Cron-scans-schedule → dispatch pattern |
| Rate limiting at Gateway | Area 1 (Rate Limiter) | Per-user rate limit protects system during spike |
| Push notifications | Area 3 (Notification System) | Breaking news = third CDC consumer → APNS/FCM |
| Connection saturation vs contention | Area 18 (Yelp) | "Reads don't lock, but they consume resources" — why Postgres dies at 50K+ concurrent |
| Consistency = cost of stale read | Area 2 (Crawler), Area 11 (Payments) | Redis replica lag acceptable (news); contrast with payment systems |
| Check-then-act race condition | Area 13 (Ticketmaster) | ON CONFLICT upsert avoids the race that two-step SELECT + INSERT creates |

---

## 14. Weak Areas / Corrections From This Session

1. **RSS is pull, not push.** Initially described publishers "pushing via RSS." RSS is a pull mechanism (we poll their feed URLs). Webhooks are the push mechanism.
2. **Breaking news detection:** Proposed counting dedup rejections (content hash hit frequency) as a breaking news signal. This is backwards — high dedup rejection means many publishers submitting the same content, not measuring importance. Breaking news is better detected via publisher priority flags, temporal burst of different articles on the same topic, or publisher tier.
3. **Cache topology over-complexity:** Initially proposed separate Redis keys for region+genre, separate storage for breaking news, then got tangled merging them for pagination. The simpler solution (one sorted set per region, in-memory filter) avoids all this.
4. **Dual-write instinct:** Initially described writing to DB "and also to cache." Recognized the dual-write problem when prompted and correctly identified CDC as the solution.
5. **QPS estimation too low initially:** Divided DAU by 86,400 without accounting for multiple feed refreshes per user per day. Corrected to 10× multiplier.
6. **Redis scaling:** Said "shard by region" for spike handling. Sharding isolates regions but doesn't help when 10M users all hit the same shard. Read replicas solve the within-region throughput problem. Partition for independence, replicate for throughput.
7. **Kafka consumer groups:** Confused partition-to-consumer assignment (within a group) with cross-group independence. Clarified: within a group, each partition → one consumer. Across groups, every group reads every message independently.
8. **SQL weakness acknowledged:** Needed teaching on INSERT ON CONFLICT, index-backed range scans, and how B-tree indexes serve cursor pagination.

---

## 15. Source vs General Knowledge Divergences

| Topic | Hello Interview Source | General Knowledge / Session Addition |
|---|---|---|
| Near-dup detection | Not covered in the News Aggregator guide (mentioned in Area 2 comparison table only) | SimHash + Hamming distance for near-dup; story clustering > aggressive dedup |
| Article search | Not covered | Elasticsearch via second CDC consumer group |
| CDC implementation | Says "CDC triggers" without specifying mechanism | Debezium on Postgres WAL → Kafka. Same as Area 10 |
| Bloom filter for dedup | Not mentioned | Added as a pre-DB gate. 45 MB, centralized in Redis |
| Ingestion Service | Not present — pollers/webhooks/scraper all write to DB independently | Consolidated into single service to avoid duplicate dedup logic |
| Breaking news push | Not covered (source focuses on feed freshness) | Separate CDC consumer → Notification Service (Area 3) |
| Content body storage | Source says "we don't host content" | Postgres stores content_body for search indexing via CDC → ES; body is NOT sent to clients |
| Scaling math | Source: "we need 100 Redis instances" | Derived: 10M concurrent ÷ 100K req/instance = 100 replicas per region |
