# Ad Click Aggregation — Revision Notes

*Pre-interview quick-reference. Read in 10 minutes.*

---

## The One-Liner

Write-heavy event pipeline: ingest clicks at 50K/sec, pre-aggregate via streaming (Kafka → Flink), serve advertiser dashboards from OLAP DB, reconcile with batch layer for billing-grade correctness.

---

## Numbers to Remember

| Metric | Value |
|---|---|
| Peak clicks/sec | 50K (Xu) or 10K (HI) |
| Clicks/day | ~1B |
| Active ads | 2M |
| Event size | ~0.1 KB |
| Daily raw storage | ~100 GB |
| Kafka throughput at peak | 5 MB/sec (trivial) |
| Redis dedup cache | ~16 GB (24h TTL) |
| Aggregated row size | ~30 bytes |

---

## Pipeline (memorize this flow)

```
Click → Click Processor → HMAC verify → Redis dedup → Kafka → Flink → OLAP DB → Dashboard
                                                         ↓
                                                   S3 (raw archive)
                                                         ↓
                                                   Spark reconciliation → fixes OLAP
```

---

## Key Decisions & Why

**Pre-aggregate on write path, not read path**
Querying raw events = O(clicks) per query × concurrent advertisers = DB death. Pre-aggregate = O(time-range) lookups.

**Event time over processing time**
Billing needs accuracy. Network delays would misplace clicks in wrong minute buckets with processing time.

**Watermarks (allowed_lateness ~15s)**
Hold windows open past minute boundary to catch slightly late events. Very late events → reconciliation.

**OLAP over Postgres/Cassandra**
Columnar storage → read only needed columns. Vectorized execution. 5-10× compression. Sub-second analytical queries. TSDB only if requirements are simple single-metric.

**Kafka-first, Redis-second in dedup**
Lost clicks (Redis-first, Kafka-fails) are unrecoverable. Duplicates (Kafka-first, Redis-fails) are recoverable via reconciliation. Always bias toward duplicates over lost data.

**Lambda architecture (Flink speed + Spark batch)**
Speed layer = fast, mostly correct. Batch layer = slow, definitely correct. Batch periodically overwrites speed layer's errors. Kappa alternative: replay through same Flink code (one codebase, not two).

**Checkpointing: depends on window size**
1-minute windows → replay 3M events from Kafka in seconds, checkpointing overkill.
7-day windows → checkpointing essential. Don't propose without thinking about window size (seniority signal).

---

## Entities

**Raw event:** impression_id (dedup key), ad_id, user_id, event_time, ip, country, device_type

**Aggregated row:** ad_id, click_minute, click_count, unique_users (+ optional filter dimensions: country, device)

**Top-N row:** window_size, update_time_minute, most_clicked_ads[] (pre-computed by Flink Reduce)

---

## APIs

```
POST /v1/ads/{ad_id}/click          → 302 redirect (impression_id + HMAC in body)
GET  /v1/ads/{ad_id}/aggregated_count?from=&to=&filter=  → { ad_id, count }
GET  /v1/ads/popular_ads?count=100&window=5&filter=       → { ad_ids: [...] }
```

---

## Dedup Flow (3 gates)

1. **HMAC verify** — `HMAC-SHA256(secret, impression_id + ad_id)`. Kills forged IDs and cross-ad replays. CPU only, microseconds.
2. **Redis GET** — impression_id exists? → duplicate, drop (still redirect user).
3. **Kafka produce** (first!) → then **Redis SET** with 24h TTL. Fail-open if Redis down.

Impression ID: generated per ad render by Ad Placement Service. NOT user_id (would kill retargeting).

---

## Hot Shard Fix

Celebrity ad overwhelms one Kafka partition. Solution: append random suffix to hot ads' partition keys.

```
partition_key = "ad_456:" + rand(0,9)   → 10 partitions, 10 consumers
```

Strip suffix before OLAP write → upsert-with-SUM merges counts correctly.

Alternative (Xu): dynamic resource allocation via resource manager — overloaded node requests more workers.

---

## Top-N (Map → Aggregate → Reduce)

**Map:** route events by `hash(ad_id) % num_nodes`
**Aggregate:** each node counts all its ads, extracts local top-N via min-heap → emits N entries
**Reduce:** merges all local top-N lists (N × num_nodes candidates) → global top-N

Correctness: each ad_id lives on exactly one node. Global top-N ⊆ union of local top-N lists.
Data narrowing: 2M ads → 20 nodes × 100 entries = 2,000 candidates at Reduce.

Connection to Area 7: same pattern as YouTube Top-K, but exact counting (hash map) vs probabilistic (count-min sketch).

---

## Fault Tolerance Summary

| Failure | Impact | Recovery |
|---|---|---|
| Kafka broker | Leader failover (seconds) | Replication factor 3, acks=all |
| Flink consumer | In-memory counts lost | Replay from Kafka offset (7-day retention) |
| Redis | Duplicates may pass through | Fail open, reconciliation dedupes |
| OLAP | Queries fail | Replication; data regenerable from Kafka |

Exactly-once: Flink's 2PC with Kafka transactions wraps offset-commit + downstream-write atomically. Pragmatic alternative: accept small re-counting, reconciliation corrects.

---

## Scaling Cheat Sheet

| Component | Strategy |
|---|---|
| Click Processor | Horizontal auto-scale (stateless) |
| Kafka | Pre-allocate partitions, sub-partition hot ads, topic sharding by geo |
| Flink | One task per partition, scales with partition count |
| OLAP | Shard by advertiser_id, managed auto-scale |
| Redis | Single instance sufficient (16 GB), cluster for HA |
| Large time windows | Hierarchical rollup: minute → hourly → daily tables |

---

## Traps to Avoid

1. Don't query raw events with GROUP BY at scale
2. Don't use processing time for billing
3. Don't propose checkpointing without checking window size
4. Don't write Redis before Kafka in dedup
5. Don't confuse TSDB with OLAP for high-cardinality
6. Don't forget reconciliation — "how do you know counts are correct?"
7. Don't over-engineer dedup — reconciliation handles edge cases

---

## Cross-Area Quick Links

- Fan-out-on-write: Area 4 (News Feed)
- Hot shard: Area 18 (Tinder), Area 7 (Leaderboard)
- Top-N MapReduce: Area 7 (YouTube Top-K)
- Reconciliation: Area 11 (Digital Wallet)
- Kafka/Flink internals: Area 14
- Scaling writes: Area 25
- Probabilistic dedup: Area 27 (Bloom filter), Area 2 (Web Crawler)
