# Web Crawler — Revision Notes (Staff-Level)

> Updated: requirements, capacity, API added up front; all deep-dives resolved. **[+]** marks additions beyond the raw session.

---

## Problem Signature

**What:** Distributed system that fetches, stores, and indexes pages across the web recursively.
**Hard parts:** Scale (10B+ pages), politeness (don't hammer domains), dedup (URL + content), freshness (re-crawl), coordination (which worker crawls what).

---

## Requirements **[+]**

**Functional:** recursive crawl from seeds · fetch + store content · extract + follow links · respect robots.txt + politeness · URL dedup · content dedup · periodic re-crawl.
**Out of scope:** ranking, search indexing, NLP (all downstream). JS rendering = stretch.
**NFR:** 10B pages / 100M domains · 10K–400K pages/sec · ≤1 req/sec/domain · no progress lost on crash · hourly freshness for high-churn · extensible to new processors · don't re-fetch unchanged.
**Consistency:** eventual everywhere. **CAP:** AP — re-crawl (cheap) beats blocking.

---

## Capacity **[+]**

```
Raw HTML:  10B × 100KB = 1 PB → gzip ~100 TB
Metadata:  10B × 300B = 3 TB × RF3 = 9 TB (Cassandra)
Bloom:     10B × 10 bits = 12.5 GB (RAM, shardable)
Full crawl: ~16.5K pages/sec avg for 1 week; provision 50–100K peak
Metadata writes: 16K–100K/sec → exceeds Postgres → Cassandra
DNS: 100K/sec naive → ~100–1K/sec after caching
Fleet: 100K ÷ 400 conn/server ≈ 250 servers. NETWORK-bound, not CPU.
```

---

## API **[+]**

```
POST /crawl/seeds          { urls, priority, max_depth }
GET  /crawl/status         → { pages_crawled, queue_depth, error_rate }
POST /crawl/domain/config  { domain, crawl_delay, disallow_paths, max_urls }
POST /crawl/pause          { domain? }

Frontier msg (Kafka):  { url, depth, discovered_from, priority }
Output topic "crawled-pages": { url, content_hash, s3_path } → indexer/ranking/NLP subscribe independently
```

---

## Core Components

### URL Dedup — Bloom Filter
- Check **before enqueuing**. Shard by `hash(domain)`.
- No false negatives; false positives → skip unseen URL → harmless.
- **[+]** Rebuildable from Cassandra `url_metadata` on node loss; snapshot to disk.
- **[+] Two params, don't conflate:** ~10 bits/element = total storage (gives 1% FP); ~7 hash functions = bits each element flips. Don't multiply storage × k. 1B = 1.25 GB flat, not × 7.
- **[+] Layered defense:** bloom = optimization (avoids wasted fetch); content hash = correctness backstop. Lose the bloom → redundant fetches, never double-store.

### Frontier — Kafka
- Partition by **URL hash** (even). NOT domain (skew: nytimes 10M vs blog 50).
- **[+]** Priority via separate topics `frontier-high/normal/low` (no in-topic priority in Kafka).

### Politeness — Redis Lua
- `politeness:{domain}` → { last_crawl_time, crawl_delay }. Lua: read → compare → SET, atomic.
- Lua not lock: no external work in critical section.
- **[+]** `crawl_delay` stored in same key, populated from robots.txt parse; default 1s.
- **[+] Why Lua here but not for bloom:** bloom = single native atomic op (`BF.ADD`) AND harmless race → no Lua. Politeness = read→decide→conditional-write (no single native command) AND harmful race (IP ban) → needs Lua. Diagnostic: *single native op → already atomic; read-decide-write → needs Lua/lock.* If Redis had a native `POLITE_CHECK`, you'd drop Lua.

### Robots.txt — Redis, 24h TTL
- Check at **crawl time** (can change). Disallow → `blocked_by_robots`, no re-enqueue.

### Worker Crawl Cycle
```
Pull URL → robots.txt (Redis) → politeness (Redis Lua) → DNS (local cache)
→ HTTP GET → SHA-256 + SimHash dedup → store HTML (S3) → metadata (Cassandra)
→ parse → extract URLs → bloom check → enqueue new URLs → emit to "crawled-pages"
```

### Content Dedup
- **Exact:** SHA-256(body) → content bloom → skip if seen.
- **Near-dup:** SimHash → Hamming distance < k. **[+]** strip boilerplate before SimHash.

### DNS — Two-level cache
- L1 per-server (respect TTL) + L2 internal resolver cluster. Pre-warm before batch.
- 100K/sec → ~100–1K/sec.

### Metadata — Cassandra
```
PRIMARY KEY ((domain, crawl_day), last_crawl_time DESC, url)
```
- Compound PK prevents oversized partitions; time-bucket → bounded cron scans.
- Eventual consistency fine (stale read = redundant fetch). 16K–100K writes/sec → LSM.
- **[+] Partition vs shard:** partition = logical grouping (you design the PK); shard = physical node placement (Cassandra derives it). **partition key → hash → shard.**
- **[+] Why not Postgres (sharding, not just write rate):** Postgres "partitioning" is *within one machine*; real cross-machine sharding is manual (app-level) or Citus. Cassandra shards automatically from the PK + auto-rebalances. Crawler needs automatic horizontal write-scaling → Cassandra.

### Raw Content — S3
- Write once, read occasionally. gzip ~10×. **[+]** key by content hash `{hash[0:2]}/{hash}`.

### Re-crawl Scheduler
```
Cassandra (schedule) → 5-min cron (scans (domain, current_bucket) only) → Kafka → workers
```
- Push only URLs due in next 1h (bounded scan).
- **[+] Adaptive interval:** changed → interval/2; unchanged → interval×2; floor = Cache-Control max-age.
- `If-Modified-Since`/ETag → `304` bumps next_crawl_time, no re-store.

### Failure Handling
- Visibility timeout → crash → reappear → retry. N failures → DLQ.
- DLQ causes: site down, robots change, JS-render, crawl trap.

---

## Key Decisions — Interview Talking Points

**URL-hash partition, not domain** → domain = skew (nytimes drowns a worker); URL hash = even; politeness → centralized Redis.

**Lua, not lock** → whole op stays in Redis, no external work; atomic via single-thread. Lock only when critical section leaves Redis. **Bloom needs neither** → single native atomic op (`BF.ADD`) + harmless race. Diagnostic: single native op = already atomic; read-decide-write = needs Lua.

**(domain, crawl_day) PK** → domain alone = 2GB partition (max ~100MB); time-bucket splits it + enables bounded cron scan. (partition = logical group → hash → shard = physical node.)

**Cassandra over Postgres** → write rate exceeds one primary AND Postgres sharding is manual while Cassandra's is automatic from the PK.

**Eventual consistency** → stale read = one redundant fetch, content dedup absorbs it. Need = cost of stale read, not size.

**Cassandra + cron, not SQS timeout** → queue = ready NOW; Cassandra = future schedule; timeout is for retry.

**SHA-256 + SimHash** → SHA-256 exact only; SimHash catches same-article-different-chrome near-dups.

**Layered dedup defense** → URL bloom = optimization (avoid wasted fetch); content hash = correctness backstop (never double-store). Losing the bloom degrades performance, not correctness.

---

## Resolved Deep-Dives **[+]**

**JS rendering:** detect SPA (small body + big scripts) → route to separate headless pool (`frontier-render`); render only when needed, cache decision per domain; coverage vs cost trade.

**Crawl traps:** per-domain URL budget (Redis) + URL canonicalization (strip utm/session, sort params) + depth cap + near-dup feedback throttle.

**Distributed bloom consistency:** fail-open on shard down (redundant crawl OK); rebuild from Cassandra; scalable bloom for growth.

**Cross-domain priority:** score = f(domain importance via PageRank/Tranco, depth, freshness); enforce via priority topics; reserve capacity for low tiers.

**Multi-region:** regional clusters route domains to nearest region; region-tagged bloom prevents double-crawl; Cassandra replicates eventually.

**PB-scale storage:** gzip + text-only extraction + content dedup + tiered (Standard→Glacier) + content-hash keys.

---

## Consistency Decision Rule (Generalized)

| Cost of stale read | Consistency |
|---|---|
| Redundant fetch (crawler) | Eventual |
| Stale profile (Tinder feed) | Eventual |
| Wrong leaderboard rank | Eventual |
| Double-sold seat (Ticketmaster) | Strong |
| Double-charge (Stripe) | Strong |

## Lock vs Lua — Decision Rule

| Question | → |
|---|---|
| Critical section stays inside Redis? | Lua |
| Leaves Redis for external work? | Distributed lock |
| Cost of the race is low? | Neither — accept it |

**Lua:** politeness, Tinder match, rate limiter, leaderboard conditional update.
**Lock:** Ticketmaster seat+payment, scheduled job execution, cache-stampede rebuild.

---

## Wrong Turns This Session (Internalize)

⚠️ **Locks for politeness** → Lua (no external work in critical section).
⚠️ **"Partition by domain" without seeing skew** → always ask "what's the hottest key?"
⚠️ **Unbounded cron scan** → Cassandra queries must be partition-bounded; time-bucket enables it.
⚠️ **DNS not on radar** → walk per-request lifecycle × throughput to find fixed-cost bottlenecks.
⚠️ **[+] Skipped requirements/capacity up front** → spend first 5–8 min there; it frames every decision and is scored.

### From the recall session (precision gaps, not conceptual)
⚠️ **Bloom: bits/element vs hash functions** → ~10 bits = storage; ~7 = hashes. Don't multiply. 1B = 1.25 GB flat.
⚠️ **Kafka phrasing** → "1 partition → 1 consumer *within a group*" (a group has many consumers; many groups each read all partitions). NOT "1 partition = 1 consumer group."
⚠️ **robots.txt itself is cached** → Redis 24h TTL; it supplies the per-domain `crawl_delay` the politeness Lua uses.
⚠️ **partition vs shard** → partition = logical group you design; shard = physical placement Cassandra derives. partition key → hash → shard.

**Recall verdict:** structural reasoning (why each key, why centralized politeness, why SimHash, layered defense) now rebuildable from memory — the stated goal. Remaining gaps are vocabulary/precision only.
