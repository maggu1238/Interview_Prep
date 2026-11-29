# Web Crawler — Detailed Discussion Notes (Staff-Level)
## For Future Deep-Dives and Pressure Testing

> **Status:** Complete design. This version closes the requirements/API/capacity gaps that the Socratic session skipped early, and resolves all parked deep-dives with concrete answers rather than open questions. New/expanded sections are marked **[ADDED]**.

---

## 0. Requirements **[ADDED]**

### Functional Requirements

**Core (in scope):**
1. Given a set of seed URLs, crawl the reachable web by following links recursively.
2. Fetch and store the raw content of each page.
3. Extract links from each page and feed them back into the crawl.
4. Respect politeness (per-domain rate limits) and `robots.txt`.
5. Avoid crawling the same URL twice (URL dedup).
6. Avoid storing the same content twice (content dedup).
7. Re-crawl pages periodically to keep content fresh.

**Out of scope (state explicitly to bound the problem):**
- Ranking / PageRank computation (downstream consumer of our output).
- Search indexing / query serving (downstream — the FB Post Search / Elasticsearch problem).
- Content understanding / NLP (downstream).
- Rendering JavaScript is a **stretch goal** — covered as a deep-dive.

### Non-Functional Requirements

| NFR | Target | Why |
|---|---|---|
| **Scale** | 10B pages, 100M domains | Approximate size of the crawlable web |
| **Throughput** | 10K–400K pages/sec (tunable by cluster size) | Full crawl in days-to-weeks |
| **Politeness** | ≤ 1 req/sec/domain default; respect `Crawl-delay` | Don't get IP-banned; be a good citizen |
| **Fault tolerance** | No progress lost on worker crash | Crawl takes weeks — can't restart |
| **Freshness** | High-churn pages re-crawled hourly | News/prices go stale fast |
| **Extensibility** | New content processors added without touching crawl path | Decouple crawl from processing |
| **Cost efficiency** | Don't re-fetch unchanged pages | Bandwidth + storage are the dominant costs |

**Consistency stance:** Eventual consistency everywhere. No correctness requirement demands strong consistency (see decision rule below). This is a throughput-and-coverage problem, not a correctness problem.

**CAP framing:** Choose **AP** (availability + partition tolerance). If a metadata shard is briefly unavailable, we'd rather re-crawl a URL (cheap, self-correcting) than block the crawl.

---

## 1. Capacity Estimation **[ADDED]**

### Storage

```
Raw HTML:
  10B pages × 100 KB avg = 1 PB uncompressed
  With gzip (~10× on HTML) = ~100 TB

Text-only extraction (if we discard markup):
  10B × 10 KB = 100 TB uncompressed → ~10–20 TB compressed

URL metadata (Cassandra):
  10B URLs × ~300 bytes/row = 3 TB → × RF=3 = 9 TB

Content dedup index (content_hash → canonical_url):
  ~5B unique blobs × 100 bytes = 500 GB → × RF=3 = 1.5 TB

Bloom filter (URL dedup):
  10B URLs × 10 bits = 100 Gb = 12.5 GB (fits in RAM, shardable)
```

### Throughput

```
Target full-crawl window: ~1 week for 10B pages
  10B / (7 × 86400) ≈ 16,500 pages/sec sustained average
  Peak provisioning: ~50K–100K pages/sec (headroom + re-crawl load)

Metadata writes: 1 per crawled page ≈ 16K–100K/sec
  → exceeds single Postgres primary (~10K–50K writes/sec) → Cassandra

Blob writes: 1 per NEW unique page (content dedup filters re-stores)
  → S3 handles natively, effectively unbounded

DNS (naive): 1 per fetch = 100K/sec → after caching ~100–1K/sec
```

### Fleet Sizing

```
At ~400 concurrent connections/server, each completing ~1 fetch/sec
(network-bound, ~1s round trip incl. parse):
  400 pages/sec/server
  100K pages/sec ÷ 400 = ~250 crawler servers
```

The system is **network-bound**, not CPU-bound. Each worker mostly waits on I/O (DNS, TCP, HTTP), which is why hundreds of concurrent connections per server overlap the waiting.

---

## 2. API / Interfaces **[ADDED]**

### Control-plane API (operator-facing)

```
POST /crawl/seeds          { urls: [...], priority, max_depth }
    → inject seed URLs into the frontier

GET  /crawl/status         → { pages_crawled, queue_depth, error_rate, domains_active }

POST /crawl/domain/config  { domain, crawl_delay, disallow_paths, max_urls }
    → override politeness / limits for a domain

POST /crawl/pause          { domain? }   → pause a domain or the whole crawl
```

### Internal contracts (the important ones)

```
Frontier message (Kafka):
    { url, depth, discovered_from, priority, enqueued_at }

Metadata record (Cassandra):
    { domain, crawl_day, last_crawl_time, url, content_hash,
      http_status, depth, next_crawl_time, recrawl_interval,
      change_count, crawl_count, s3_path, etag, last_modified }

Content dedup record (Cassandra):
    { content_hash → canonical_url, first_seen_at, dup_count }

Downstream output (Kafka topic "crawled-pages"):
    { url, content_hash, s3_path, crawled_at }
    → consumed by indexer, ranking, NLP independently
```

The **`crawled-pages` output topic** is the extensibility hook: any number of downstream systems subscribe as independent Kafka consumer groups without touching the crawl path.

---

## 3. Architecture Decisions (with Reasoning)

### 3.1 URL Frontier: Kafka partitioned by URL hash

**Decision:** Partition by `hash(URL) % N_partitions`, not by domain.

**Why not by domain:** Skew. `nytimes.com` = 10M URLs; `myblog.xyz` = 50. Domain partitioning concentrates load — one worker drowns.

**Why URL hash:** Even distribution. Any worker can crawl any domain.

**Trade-off:** Politeness can no longer ride on partition ownership → requires centralized coordination (Redis Lua, §3.2).

**Alternative considered:** Partition by domain (one worker/domain → local politeness, no coordination). Rejected due to skew; valid if the domain set is bounded and even.

**Priority tiers [ADDED]:** Use separate topics (`frontier-high/normal/low`) rather than one topic — Kafka has no in-topic priority. Workers weight consumption toward high-priority topics.

---

### 3.2 Politeness: Redis Lua script (atomic GET-CHECK-SET)

**Decision:** Before crawling, worker runs a Lua script on `politeness:{domain}`: read `last_crawl_time` + `crawl_delay`, compare to `now`, return `GO` (update timestamp) or `WAIT` (re-enqueue).

**Why Lua, not a lock:** Entire read-compare-write stays inside Redis. No external work in the critical section. Single-threaded Redis serializes it → atomic. A lock is over-engineering.

**When a lock IS needed:** Critical section leaves Redis for external work (payment, warehouse API) — that gap allows interleaving. Example: Ticketmaster seat reservation.

**Worst case race:** Lua serializes; one `GO`. Pathological double-`GO` = two requests in one second = minor violation, self-correcting.

**Per-domain crawl-delay [ADDED — resolves PD-5]:** Store delay in the same key:
```
politeness:{domain} → { last_crawl_time, crawl_delay }
```
`crawl_delay` populated when robots.txt is parsed (may say `Crawl-delay: 10`); default 1s. Lua reads both; compares `now - last_crawl_time >= crawl_delay`. One structure, both facts.

---

### 3.3 URL Dedup: Bloom Filter, sharded by domain

**Sizing:** ~10 bits/element @ 1% FP. 1B → ~1.25 GB; 10B → ~12.5 GB; 1T → ~1.25 TB (distribute).

**Shard by `hash(domain)`:** URLs from a domain hit the same shard — dedup + politeness metadata co-located.

**Property:** No false negatives. False positives → skip an unseen URL → harmless.

**Placement:** Before enqueuing.

**Distributed bloom consistency [ADDED — resolves PD-2]:**
- **Shard down → fail open.** Enqueue anyway; worst case a redundant crawl (content dedup absorbs the store). Blocking the crawl for a self-correcting problem is the wrong trade.
- **Rebalancing false negatives:** A URL hashing to a fresh shard with no history → false "not seen." Mitigate with (a) Cassandra as ground-truth confirmation on high-value domains, (b) a **scalable bloom filter** (growth adds layers, no rehash), (c) accepting transient re-crawls as bounded cost.
- **Persistence:** Bloom is RAM; rebuild from Cassandra `url_metadata` (durable record of every URL seen). Snapshot to disk periodically to shorten rebuild.

---

### 3.4 Content Dedup: SHA-256 + SimHash

**SHA-256 (exact):** Hash full body → content bloom + Cassandra `content_hash` table. Seen → skip store, record URL→hash mapping.

**SimHash (near-dup):** Same article + different ads/timestamps → different SHA-256 but similar SimHash. Hamming distance < k → near-dup. [general] Naming it is a strong signal.

**Boilerplate stripping [ADDED]:** Strip nav/ads/footer (readability heuristic) before SimHash so the fingerprint reflects the article, not the chrome. SHA-256 runs on raw body; SimHash on stripped content.

---

### 3.5 Robots.txt: Redis cache, 24h TTL

Check at **crawl time** (robots can change; enqueue-time rejection loses the URL). `robots:{domain}` in Redis, TTL 24h; miss → fetch, parse (disallow + `Crawl-delay`), cache. On disallow → `status=blocked_by_robots`, no re-enqueue.

---

### 3.6 Re-crawl Scheduler: Cassandra + 5-min cron

**Separation:** Cassandra = schedule (`next_crawl_time`); Kafka = dispatch (ready NOW); cron = bridge.

**Cron:** Every 5 min, scan only `(domain, current_time_bucket)` for `next_crawl_time < now + 1h`. Never a full table scan. Push due URLs to frontier.

**Priority tiers:**

| Tier | Interval | Signal |
|---|---|---|
| High-churn | 1 hour | News, prices, `Cache-Control` |
| Medium | 1 day | Wikipedia, docs |
| Low | 7–30 days | Blogs, static |
| Stale | backoff → 90d | No change across 30 crawls |

**Adaptive interval [ADDED]:** Multiplicative backoff on SHA-256 comparison:
```
changed:   interval = max(min_interval, interval / 2)
unchanged: interval = min(max_interval, interval × 2)
```
Converges each URL to its natural change rate. Bounded below by `Cache-Control: max-age`, weighted by domain importance.

**Bandwidth saver:** `If-Modified-Since` / `If-None-Match` (ETag) → `304 Not Modified` bumps `next_crawl_time` with no download/re-store.

**Why not SQS visibility timeout for scheduling:** That's for retry, not scheduling. Using it to schedule turns the queue into billions of invisible messages — a storage system. Queue = now; Cassandra = future.

---

### 3.7 Metadata DB: Cassandra, compound partition key

```
PRIMARY KEY ((domain, crawl_day), last_crawl_time DESC, url)
```

**Why `(domain, crawl_day)`:** `domain` alone → `nytimes.com` ~2GB partition (max ~100MB). Time-bucket splits it (~333K rows/partition for 10M/30d). Cron scans `(domain, yesterday)`. Old partitions TTL cleanly.

**Access patterns:** point lookup `(domain, url)`; range `(domain, crawl_day, last_crawl_time < T)`.

**Eventual consistency:** stale read → one redundant fetch → content dedup absorbs it. Consistency need = cost of stale read, not size.

**Why not Postgres:** 16K–100K writes/sec > single primary; Cassandra LSM handles it.

---

### 3.8 DNS: Two-level cache

**Problem:** 100K/sec DNS; external resolvers rate-limit + add 10–100ms.

**L1:** in-memory per server (`domain → IP, TTL`), respect TTL.
**L2:** internal resolver cluster (Unbound/BIND); one external query/domain/TTL system-wide.
**Pre-warm:** resolve a domain before its batch is pulled.
**Impact:** 100K/sec → ~100–1K/sec external.

---

### 3.9 Failure Handling: Visibility timeout + DLQ

Worker crash → timeout → URL reappears → retry. N attempts (exp. backoff) → DLQ → inspection. DLQ causes: site down, robots disallow added, JS-render, crawl trap.

---

## 4. Resolved Deep-Dives **[ADDED — previously parked]**

### DD-1: JavaScript-rendered pages (SPAs)
Plain GET returns an empty shell for React/Vue.

- **Detection:** small body + big `<script>` bundles + empty containers, or known-SPA domain list; optionally compare rendered vs raw size on a sample.
- **Two-pool architecture:** fast HTTP pool (default) + headless-render pool (Puppeteer/Playwright, ~5–10× slower, high memory, few workers). SPA URLs route via `frontier-render` topic.
- **Cost control:** render only when detection fires; cache the decision per domain.
- **Trade-off:** coverage vs throughput/cost — most crawlers render only a curated fraction.

### DD-2: Crawl trap detection
Infinite URLs: `?date=…`, `?page=1..∞`, session IDs, faceted-search explosions.

- **Per-domain URL budget** in Redis (`domaincount:{domain}`); high cap for allow-listed big sites, conservative default otherwise.
- **URL canonicalization:** strip `utm_*`/session params, sort query params, normalize slashes → trap variants collapse to one.
- **Depth limit** from seed (e.g., 10–15).
- **Content-dedup feedback:** many near-dupes from a domain (SimHash) → throttle it.

### DD-3: Distributed bloom filter consistency
Resolved in §3.3 (fail-open, Cassandra rebuild + confirmation, scalable bloom).

### DD-4: Cross-domain prioritization
1B URLs / 100M domains — which first?

- **Priority score** = f(domain importance, depth, freshness need, discovery recency).
- **Domain importance:** PageRank-like from the link graph; bootstrap from Tranco/Alexa top lists before the graph exists.
- **Enforcement:** `frontier-high/normal/low` topics; workers weight toward high.
- **Starvation guard:** reserve capacity for low tiers.

### DD-5: Per-domain crawl-delay
Resolved in §3.2 (store `crawl_delay` in `politeness:{domain}`).

### DD-6: Multi-region crawling
Geo-targeted content + latency.

- **Regional clusters** (US/EU/APAC); route a domain to the nearest region (IP geolocation) for latency + representative content.
- **Coordination:** partition frontier by domain→region; each region owns its politeness + dedup shards; region-tagged bloom filters (or global dedup layer) prevent cross-region double-crawl.
- **Consistency:** regions independent; Cassandra replicates cross-region eventually (worst case: one redundant crawl).

### DD-7: Storage at PB scale
1 PB raw ≈ $20M/yr naive.

- **gzip** ~10× → ~100 TB.
- **Store text extraction** when downstream needs text → another ~5–10×.
- **Content dedup** avoids identical re-stores (big on the mirror-heavy web).
- **Tiered storage:** hot → S3 Standard; old → IA/Glacier.
- **Key by content hash:** `s3://bucket/{hash[0:2]}/{hash}` → dedup + even distribution.

---

## 5. Pressure-Test Areas (Weak Spots to Revisit)

**PT-1 — Partition skew → solution transfer.** Defaulted to "partition by domain" without seeing skew. Drill: for any partition, ask "what's the hottest key, and what breaks at 1000×?"

**PT-2 — Lock vs Lua trigger.** Reached for a lock (right instinct, wrong tool). Diagnostic: "Does the critical section leave Redis?" No → Lua; Yes → lock.

**PT-3 — Cron scan bounding.** First instinct unbounded. Rule: every Cassandra query partition-bounded; time-bucketing enables it.

**PT-4 — DNS as bottleneck.** Off radar until raised. Rule: walk per-request lifecycle (DNS+TCP+TLS+fetch+parse+store) × throughput to find hidden bottlenecks.

**PT-5 — Requirements/capacity discipline [ADDED].** Session jumped to architecture before FRs/NFRs and numbers. In a real interview, spend the first 5–8 min there — it frames everything and is scored.

---

## 6. Cross-Area Connections

| Concept | Web Crawler | Other Areas |
|---|---|---|
| Partition by unit of work | `hash(URL)` | `user_pair` (Tinder), `videoID` (YouTube), `domain` (Yelp) |
| Bloom filter dedup | URL + content | Tinder dedup |
| Redis Lua atomic ops | Politeness | Tinder match, rate limiter |
| Compound PK + time bucket | `(domain, crawl_day)` | Metrics `(metric, bucket)`, WhatsApp `(chat_id, bucket)` |
| Cron + queue separation | Cassandra schedule + Kafka dispatch | Job scheduler (Area 21) |
| Content addressing | SHA-256 fingerprint | Blob dedup, Git objects |
| Two-level cache | DNS local + cluster | CDN edge+origin, CPU L1/L2 |
| Priority via multiple topics | `frontier-high/normal/low` | Notification priority lanes |
| Fail-open on dependency loss | Bloom shard down → enqueue | AP trade-offs generally |
| Adaptive backoff | Re-crawl interval halve/double | TCP congestion control, retry backoff |
