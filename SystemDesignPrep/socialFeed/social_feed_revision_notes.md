# Social Media Feed (FB + Instagram) — Revision Notes

## One-Sentence Summary
Hybrid fan-out: precompute feeds for normal users (write-time), merge celebrity posts at read time, store feeds in Redis ZSETs, hydrate from replicated post cache, upload media via presigned URL to S3 through CDN.

---

## Numbers to Memorize
- 2B users, 200M DAU, ~300M posts/day
- Write QPS: ~3,500 · Read QPS: ~20K steady, ~100K peak
- Fan-out writes: ~3.5M/sec (350K with inactive optimization)
- Feed storage: 2KB/user × 2B = 4TB (Redis ZSETs)
- Post metadata: ~600GB/day, ~220TB/year → tiered storage
- Media: ~200TB/day → S3 + Glacier
- Celebrity threshold: 100K followers
- Staleness: 1–2 minutes acceptable
- Feed latency target: <500ms

---

## Fan-out Decision (The Core Question)

| Approach | Breaks because |
|---|---|
| Fan-out on Read | 100K users × 1,000 follows = 100M index lookups/sec |
| Fan-out on Write | 3,500 posts/sec × 1,000 followers = 3.5M writes/sec; celebrity = 90M+ |
| **Hybrid** | Precompute <100K, read-merge >100K. Bounded write amp + fast reads. |

Threshold tradeoff: lower = less write amp / more read work. Higher = opposite.

---

## Architecture Skeleton
```
Write: Client → Gateway → Post Service → Post DB (PENDING)
       Client → S3 (presigned URL, multipart)
       S3 event → Media Processor → Post DB (COMPLETE) → SQS
       SQS → Fan-out Workers → Follow DB (GSI) → Redis ZADD feed:{userId}

Read:  Client → Gateway → Feed Service → Redis ZSET (precomputed)
                                        → Post DB GSI (celebrity posts)
                                        → Post Cache (hydrate, replicated)
                                        → merge + return

Media: Upload direct to S3 → Media Processor (variants) → CDN serves
```

---

## Five Key Design Decisions
1. **Hybrid fan-out** — per-account, not system-wide. `precomputed` flag on Follow table.
2. **Replicated post cache** — not sharded. Hot-key safe for viral posts. All nodes hold all data, LB round-robins.
3. **SQS not CDC** — single consumer (fan-out workers). CDC only when N independent consumers need same event.
4. **Presigned URL + multipart** — Post Service never touches media bytes. S3 event triggers processing.
5. **Inactive user skip** — only fan out to users active in last 7 days. 10× write reduction.

---

## Delete / Edit / Unfollow
- **Delete:** Read-time filter (hydration skips deleted posts) + eventual ZREM fan-out. Appears instant.
- **Edit:** Zero fan-out. ZSET stores postIds only. Edit updates DB → invalidates post cache.
- **Unfollow:** Lazy cleanup. Filter at read time. Ghost entries age out via 200-entry cap.

**Shared principle:** Precomputed feed is an optimization, not source of truth. Read layer guarantees correctness.

---

## Hot-Key Decision Rule
- **Predictable hotness** (Ad Click campaigns, Starbucks wallet) → suffix/scatter sharding
- **Unpredictable virality** (viral post, breaking news) → full replication

---

## CDC vs Direct Enqueue Decision Rule
- **1 downstream consumer** → direct enqueue (SQS). Simpler.
- **N independent consumers** → CDC (Debezium + Kafka). Fan-out for free.

---

## Redis Failure & Recovery
1. Sentinel + replica → automatic failover (sub-second)
2. AOF persistence → replay on restart
3. Degraded mode → fan-out-on-read fallback (slower but functional)
4. Rebuild → replay recent posts through same fan-out workers

---

## Data Model Quick Reference
```
Posts (DynamoDB)
  PK: postId (ULID)
  GSI: creatorId + createdAt    ← celebrity read path
  Fields: userId, caption, mediaS3Key, uploadStatus, createdAt

Follows (DynamoDB)
  PK: followerId  SK: followedId
  GSI: followedId + followerId  ← fan-out worker lookup
  Fields: createdAt, precomputed (bool)

Redis Feed:   ZSET  feed:{userId}    score=ts  member=postId  (cap 200)
Redis Post:   HASH  post:{postId}    TTL 48h (replicated, not sharded)
```

---

## Mistakes Made This Session (Don't Repeat)
1. Don't propose 2-second staleness — think cost-of-stale-read first. Feed = cheap = minutes OK.
2. Don't jump to sharding/replicas before calculating the REAL query load (user QPS ≠ DB QPS).
3. Don't propose selective scatter for unpredictable hot keys — that's for predictable ones.
4. Don't put follower lookup in Post Service — it belongs in the fan-out worker.
5. Don't route S3 notifications back to Post Service — separate background worker.
6. Don't forget the creatorId GSI on Post table — it enables the celebrity read path.

---

## Cross-Area Quick Links
- Adaptive fan-out: Area 5 (WhatsApp)
- Redis ZSET: Area 7 (Leaderboard), Area 2 (News Aggregator)
- CDC vs enqueue: Area 2 (News Aggregator) vs this
- Replicated cache: Area 2 (News Aggregator spike), Area 23 (Contention)
- Scatter/suffix: Area 10 (Ad Click), Area 11 (Wallet)
- Presigned URL + CDN: Area 17 (Blobs), Area 6 (YouTube)
- Cursor pagination: Area 2, Area 5, Area 31 (Unique ID)
- Consistency posture: Area 2 (cheap stale), Area 11 (expensive stale)

---

## Extensions (know but don't lead with)
- **Ranked/ML feed:** None of the sources cover it. All assume chronological. Real FB/IG uses ML scoring. Natural interviewer follow-up.
- **Notifications:** Parallel consumer off same post event → Notification Service → APNS/FCM (Area 3).
- **Trending hashtags:** Top-K problem (Area 7) layered on post events.
- **Search:** Elasticsearch via CDC consumer on Post DB (same as News Aggregator search extension).
- **Real-time feed updates:** WebSocket/SSE push when new posts arrive while user is scrolling (Area 22).
