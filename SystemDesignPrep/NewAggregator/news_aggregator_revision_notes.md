# News Aggregator (Google News) — Revision Notes

## One-Line Summary
A read-dominated (10,000:1) news feed system where the entire design orients around making reads free via CDC-driven pre-computed Redis caches, while the trivial write path handles ingestion from publishers.

---

## Numbers to Know
- 100M DAU, spike 500M. 10K read QPS steady, millions at spike. ~1 write/sec.
- Feed latency target: <200ms. Redis read: ~5ms. In-memory filter: ~2ms.
- Articles per region cache: 1K–2K. Article size: ~1-2 KB metadata.
- Storage: ~35 GB/year metadata. Not storage-bound. Single Postgres.
- Bloom filter: 36M articles/year × 10 bits = ~45 MB.
- Redis at spike: master + ~100 read replicas per region.
- CDN: ~20 origin pulls, serves ~10M requests. >95% hit rate.

---

## Architecture in 30 Seconds

**Write path:** Publishers → (RSS pollers | webhooks | scraper) → Ingestion Service → Bloom filter check → Postgres INSERT ON CONFLICT → S3 thumbnails → CDC (Debezium → Kafka) → Consumer Group A (Feed Gen Worker → Redis ZADD) + Consumer Group B (ES Index Worker → Elasticsearch).

**Read path:** Client → API Gateway → Feed Service → Redis (user prefs + regional sorted set) → in-memory category filter → cursor pagination → respond. Fallback: Postgres.

---

## 7 Key Decisions
1. **CDC over dual-write** — Postgres is single source of truth. No DB/cache inconsistency.
2. **One sorted set per region, in-memory filter** — avoids 500+ composite keys.
3. **ULID as cursor** — monotonic, no timestamp collisions, single-column index.
4. **Bloom + UNIQUE index** — two-layer dedup. Bloom rejects 99% without DB hit.
5. **Kafka fan-out via consumer groups** — same topic feeds Redis + ES independently.
6. **Region from IP, prefs from cache** — Feed Service stays stateless.
7. **Ingestion Service as single gateway** — one place for dedup/enrich/write logic.

---

## Traps to Avoid
1. Don't reach for Cassandra — ~1 write/sec, Postgres UNIQUE constraint needed.
2. Don't dual-write to DB and cache — use CDC.
3. Don't shard Redis for spike — replicate. Sharding isolates regions; replication handles within-region throughput.
4. Don't create composite cache keys (region×category) — in-memory filter is simpler and equally fast.
5. Don't confuse offset pagination with cursor pagination — offset breaks when new articles shift content.
6. Don't use the Bloom filter for near-dup detection — it only does exact membership. SimHash needs different structures.
7. Don't propose breaking news detection via dedup rejection counts — that's measuring duplicate submissions, not importance.

---

## Cross-Area Quick Links
- CDC pipeline: Area 10 (Ad Click), Area 26 (CDC pattern)
- Kafka consumer groups: Area 14 (Kafka Deep Dive)
- Cursor/ULID: Area 31 (Unique ID), Area 5 (WhatsApp)
- Redis sorted sets: Area 7 (Gaming Leaderboard)
- Bloom filter: Area 2 (Crawler), Area 27 (Big Data)
- Scaling reads: Area 24, Area 18 (Yelp buffer pool)
- Push notifications: Area 3 (Notification System)
- Rate limiting: Area 1 (Rate Limiter)
- Consistency posture: Area 2 (Crawler), Area 11 (Payments contrast)

---

## SQL Patterns
```sql
-- Dedup upsert (atomic, no race condition)
INSERT INTO articles (...) VALUES (...)
ON CONFLICT (content_hash) DO NOTHING;

-- Feed query with cursor (index: region, id DESC)
SELECT ... FROM articles
WHERE region = 'IN' AND id < '01JAR_CURSOR'
ORDER BY id DESC LIMIT 20;

-- Poller scheduling (index: scrape_type, priority, last_polled_at)
SELECT ... FROM publishers
WHERE scrape_type = 'rss' AND priority = 'high'
AND last_polled_at < NOW() - INTERVAL '5 minutes';
```

---

## Extensions (know but don't lead with)
- **Search:** Elasticsearch via second CDC consumer group. Query: Search Service → ES.
- **Personalization:** Lightweight preference vector per user, dynamic feed assembly from category caches (60% tech + 30% business + 10% trending).
- **Breaking news push:** Third CDC consumer → Notification Service → APNS/FCM.
- **Near-dup clustering:** SimHash + Hamming distance → group articles by story, not dedup.
- **Region mobility:** GeoIP at request time. No DB update needed. Simpler than Tinder.
