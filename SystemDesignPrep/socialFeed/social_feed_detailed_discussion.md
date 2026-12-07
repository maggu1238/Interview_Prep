# Social Media Feed (FB News Feed + Instagram Combined) — Detailed Discussion Notes

**Area:** 4 (News Feed / Timeline)
**Mode:** COACHING · CONCEPT-FIRST (combined FB News Feed + Instagram into unified problem)
**Source:** Hello Interview — FB News Feed + Instagram + Alex Xu V1 Ch10 + general knowledge
**Session date:** 2026-12-06

---

## 0. Session Structure

Rather than doing separate deep-dives for FB News Feed and Instagram, we combined both into a single "Social Media Feed" problem. The rationale: the fan-out skeleton is identical across both. Instagram adds the media pipeline (upload, CDN, multi-resolution processing) which FB's guide doesn't cover, while FB adds the post-cache hot-key deep dive that Instagram doesn't. By merging, we covered every deep dive from both guides in one pass.

Alex Xu V1 Ch10 is a subset of both HI guides. Its unique contribution (5-layer cache taxonomy) was folded into the discussion.

---

## 1. Requirements & Scope

### Clarifying Questions Asked
- **Graph directionality:** Uni-directional follow (not bi-directional friend). This creates unbounded fan-out — a celebrity can have millions of followers. [source: FB HI + Instagram HI]
- **Content types:** Text, photos, videos, or combinations. Scopes the media pipeline. [source: Instagram HI]
- **Feed ordering:** Reverse chronological, not ML-ranked. Simplifies the Feed Service to sorted-set reads. [general — all three sources assume this]
- **Feed freshness:** How quickly should a new post appear in followers' feeds? Landed on 1–2 minutes. [source: FB HI says ≤1 min, Instagram HI says ≤2 min]
- **Real-time injection vs pull-to-refresh:** Pull-to-refresh sufficient. Real-time injection (new posts appearing while scrolling) is below the line. [discussed, scoped out]
- **Scale:** 2B total users, how many DAU, posts/day. [source: FB HI = 2B, Instagram HI = 500M DAU]
- **Follower limits:** Unlimited. [source: both HI guides]
- **Hashtags/tagging:** Below the line. Noted as a Top-K connection (Area 7) for trending hashtags.

### Scoping Correction During Session
- Initially proposed 2-second staleness window. Corrected to 1–2 minutes. 2 seconds would force a real-time push architecture (closer to chat/Area 5). 1–2 minutes allows async fan-out. The principle: **consistency = cost of a stale read.** A stale feed item costs nothing — the user doesn't even notice a 60-second delay. [recurring principle from Area 2, Area 11]

### Combined Requirements (Whiteboard)

**Functional (Above the Line):**
1. Users can create posts with text, media (photos/videos), or both
2. Users can follow other users (uni-directional)
3. Users can view a chronological feed of posts from people they follow
4. Users can page through their feed (infinite scroll)

**Below the Line:**
- Like/comment on posts
- Hashtags/tagging (noted as Top-K connection)
- Stories (ephemeral content)
- Live streaming
- Search
- Real-time feed injection
- ML-ranked feed

**Non-Functional:**
1. Availability >> Consistency (eventual consistency, 1–2 min staleness OK)
2. Feed retrieval < 500ms
3. Media rendering < 200ms
4. Scale: 2B users, 200M DAU, unlimited follows
5. Posts visible in followers' feeds within 1–2 minutes

### Back-of-Envelope Estimation

| Metric | Value | Derivation |
|---|---|---|
| DAU | 200M | 10% of 2B total users |
| Posts/day | ~300M | 200M DAU × ~1.5 posts/day |
| Write QPS (posts) | ~3,500 | 300M / 86,400 |
| Read QPS (steady) | ~20K | 200M DAU × ~10 refreshes/day / 86,400 |
| Read QPS (peak) | ~100K | 5–10× steady during peak hours |
| Read:Write ratio | ~6:1 (steady), ~30:1 (peak) | Read-heavy but not as extreme as News Aggregator (10,000:1) |
| Avg followers | ~1,000 | Assumption for fan-out calculation |
| Fan-out writes/sec | ~3.5M | 3,500 posts/sec × 1,000 avg followers |
| Post metadata size | ~2 KB | postId, userId, caption, mediaS3Key, timestamps |
| Metadata storage/day | ~600 GB | 300M posts × 2KB |
| Metadata storage/year | ~220 TB | Requires tiered storage (hot 90d + cold S3) |
| PrecomputedFeed | ~4 TB | 2B users × 200 postIds × 10 bytes |
| Media storage/day | ~200 TB | 100M media posts × 2MB avg |

### Key Estimation Insight
The read:write ratio (~6:1 to 30:1) means this system has significant complexity on BOTH the read and write paths. Contrast with News Aggregator (10,000:1) where only the read path mattered. Here, the write-side fan-out is the defining architectural challenge.

---

## 2. The Fan-out Problem — Core Design Derivation

### Why Fan-out-on-Read Breaks

Naive approach: user refreshes feed → query Follow table (get 1,000 followees) → for each followee, query Post table for recent posts → merge, sort, return top 20.

**Read amplification:** Each feed refresh = 1,000 index lookups. At 100K concurrent users = **100M index lookups/sec.** No database handles this.

### Why Fan-out-on-Write Also Breaks (Alone)

Reverse approach: when user posts → look up all followers → write postId to each follower's precomputed feed.

**Write amplification:** 3,500 posts/sec × 1,000 avg followers = **3.5M writes/sec** to feed storage. A single DB can't absorb this. And for celebrities with millions of followers, a single post triggers millions of writes.

### The Hybrid Solution (Derived Socratically)

Combine both approaches per-account:
- **Fan-out-on-write** for creators with < 100K followers → workers precompute their followers' feeds
- **Fan-out-on-read** for creators with > 100K followers (celebrities) → Feed Service merges their recent posts at read time

Feed Service reads: precomputed ZSET + recent posts from followed celebrities → merge by timestamp → return.

### Why Hybrid Works
- Most users follow only 3–5 celebrities. That's 3–5 extra point queries at read time — well within 500ms.
- The 100K threshold eliminates the vast majority of write amplification (celebrities represent <0.01% of users but account for a massive fraction of fan-out edges).
- The threshold is tunable. Lower it = less write amp but more read-time work. Raise it = faster reads but more write spikes.

[source: FB HI calls this "Bad → Good → Great"; Instagram HI same progression; Xu Ch10 presents push/pull/hybrid]

### Cross-Area Connection
This is the same adaptive fan-out principle from WhatsApp (Area 5): per-user channels for 1:1 messages (fan-out-on-write), per-chat channels for large groups (fan-out-on-read). The decision is per-entity, not system-wide.

---

## 3. Precomputed Feed — Redis ZSET Design

### Data Structure
- **Key:** `feed:{userId}`
- **Type:** Sorted Set (ZSET)
- **Member:** postId
- **Score:** timestamp (or ULID numeric component)
- **Cap:** 200 entries via `ZREMRANGEBYRANK feed:{userId} 0 -201` after each ZADD

### Why Redis ZSET
- O(log N) writes (ZADD)
- O(log N + K) range reads (ZREVRANGEBYSCORE for cursor pagination)
- Handles 3.5M writes/sec across a cluster
- Sub-millisecond reads
- Same pattern as Gaming Leaderboard (Area 7) and News Aggregator (Area 2)

### Storage Math
- 200 postIds × 10 bytes = 2KB per user
- 2B users × 2KB = 4TB total
- Reasonable for a Redis cluster

### Why Store Only PostIds (Not Full Metadata)
- Keeps ZSETs small and fast
- Edits don't require fan-out (edit updates Post DB + invalidates post cache; ZSET untouched)
- Deletes can be filtered at read time (hydration step skips deleted posts) before eventual ZREM cleanup

---

## 4. Async Fan-out Pipeline

### Flow
1. Post created in Post DB (with `uploadStatus: PENDING` if media attached)
2. If media: client uploads to S3 via presigned URL → S3 event → Media Processor → status set to `COMPLETE`
3. On COMPLETE: message enqueued to SQS `{postId, creatorId}`
4. Fan-out worker consumes message → queries Follow DB GSI (followedId → followerIds) → for each follower: `ZADD feed:{followerId} {timestamp} {postId}`
5. Worker checks: if creator has > 100K followers, skip fan-out (celebrities handled at read time)

### Why SQS (Not CDC)
In the News Aggregator (Area 2), we used CDC (Debezium on WAL → Kafka) because there were **multiple independent consumers** (Feed Gen Worker, ES Index Worker, Notification Worker). CDC gives you fan-out to N consumers for free without the service knowing about its consumers.

Here, there's **one downstream consumer** — the fan-out workers. A simple "enqueue to SQS after DB write" is sufficient. If the enqueue fails, retry. If the service crashes between DB write and enqueue, a periodic sweep catches orphaned posts.

**Decision rule:** 1 consumer → direct enqueue. N independent consumers → CDC.

### Post Service Returns Immediately
The API call (`POST /posts`) returns `201 Created` with `{postId, presignedUrl?}` as soon as the Post DB write succeeds. All fan-out happens asynchronously within the 1–2 minute staleness window. The user never waits for fan-out.

---

## 5. Post Cache — Hot-Key Solution

### The Problem
Feed Service needs to hydrate postIds into full post metadata for the client. Even with caching, a viral post creates a hot-key problem: millions of requests for the same postId hit one cache shard.

### Wrong Approach: Sharded Cache
Partition post cache by postId (consistent hashing). Each post lives on exactly one node. Viral post = one node gets all traffic. Same hot-key problem as the DB.

### Wrong Approach: Selective Replication / Suffix Sharding
Store `post:{postId}:1`, `post:{postId}:2`, etc. and randomly pick a suffix. This requires detecting hotness in real-time — by the time you detect a viral post, the shard has already been hammered. Reactive fix for a problem that needs a proactive one.

**When suffix/scatter DOES work:** predictably hot keys. Ad Click Aggregation (Area 10) — you know which ads have campaigns. Digital Wallet (Area 11) — Starbucks is a known high-volume merchant. Hotness is business-driven and known in advance.

**When it doesn't work:** unpredictable virality. Viral posts, breaking news. Hotness is emergent from user behavior. Need proactive replication.

**Decision rule:** Predictable hotness → selective scatter. Unpredictable hotness → full replication.

### Correct Approach: Replicated Cache
Every Redis node holds all data. Load balancer round-robins reads. Viral post traffic spreads across all N nodes. No coordination needed.

**Tradeoff:** Total capacity = M (one node's memory), not N × M. But post metadata at 2KB × last 48 hours of posts fits easily in ~800GB. The capacity cost is negligible; the hot-key protection is essential.

[source: FB HI — unique contribution, not covered in Instagram HI or Xu Ch10]

### Hydration Strategy (from Instagram HI)
Three options compared:
1. For each postId, query Post DB → simple but slow (N DB queries per feed request)
2. Cache entire post metadata in Redis → fast but high memory, consistency challenges
3. **Hybrid: Redis HASH for recent post metadata with TTL, batch-fetch misses from DynamoDB** → best balance

The Feed Service: reads postIds from ZSET → batch-fetch from post cache → cache misses go to DynamoDB BatchGetItem → backfill cache → return.

[source: Instagram HI — option (c)]

---

## 6. Media Pipeline (Instagram's Addition)

### Upload Flow
1. Client calls `POST /posts` with metadata only (no media bytes)
2. Post Service creates row with `uploadStatus: PENDING`, returns `{postId, presignedUploadUrl}`
3. Client uploads directly to S3 using presigned URL. For large videos (up to 4GB): S3 multipart upload API — file chunked, uploaded in parallel, S3 reassembles. Failed chunks retry individually.
4. S3 fires event notification to Media Processor (Lambda or background worker)
5. Media Processor: generates multi-resolution variants (thumbnails, WebP, adaptive video bitrates)
6. Media Processor: updates Post DB `uploadStatus: COMPLETE`, writes S3 object key
7. Fan-out trigger fires (enqueue to SQS)

**Key principle:** Post Service never touches media bytes. The heaviest I/O (file upload) goes directly from client to S3. Post Service stays thin and fast.

[source: Instagram HI — server-driven approach]

### Download / Serving
- CDN (CloudFront) in front of S3
- Edge locations cache media 24h
- Client requests → nearest edge → cache hit serves locally (single-digit ms)
- Cache miss → CDN fetches from S3 origin, caches for future
- Dynamic media optimization: mobile gets thumbnail, desktop gets full-res, based on device info in request

[source: Instagram HI]

---

## 7. APIs

```
POST /posts
  Body: {caption, contentType: "text"|"photo"|"video"}
  Auth: JWT in header (userId extracted)
  Response: 201 {postId, presignedUploadUrl?}
  Note: presignedUrl only if contentType != "text"

GET /feed?cursor={lastPostId}&limit=20
  Auth: JWT in header
  Response: 200 {posts: [{postId, creatorId, creatorName, caption, mediaUrl, createdAt}], nextCursor}
  Note: mediaUrl is CDN URL, not S3. nextCursor is postId of oldest returned item.

POST /follows
  Body: {followedId}
  Auth: JWT in header
  Response: 200 OK

DELETE /posts/{postId}
  Auth: JWT in header
  Response: 200 OK
  Note: Triggers ZREM fan-out + marks post as deleted in DB
```

### Cursor Pagination
- ULID-based postIds (monotonically increasing, lexicographically sortable, encode timestamp)
- First request: no cursor → "give me the latest"
- Subsequent: `cursor={lastPostId}` → `ZREVRANGEBYSCORE feed:{userId} (cursorScore -inf LIMIT 0 20`
- Same pattern as News Aggregator (Area 2) and WhatsApp (Area 5)
- Celebrity posts merged at read time use the same cursor boundary applied to both precomputed and real-time sources

---

## 8. Data Model

### Posts Table (DynamoDB)
```
PK: postId (ULID)
GSI: creatorId (PK) + createdAt (SK)  ← enables celebrity fan-out-on-read
Fields: userId, caption, content (JSON blob), mediaS3Key, uploadStatus (PENDING/COMPLETE/DELETED), createdAt
```
- GSI is critical for the hybrid read path: `query GSI where creatorId = X and createdAt > cursor ORDER BY createdAt DESC LIMIT 10`
- 600GB/day → ~220TB/year → tiered storage: hot (last 90 days) on DynamoDB, cold on S3

### Follow Table (DynamoDB)
```
PK: followerId    SK: followedId
GSI: followedId (PK) + followerId (SK)  ← fan-out workers query "who follows user B?"
Fields: createdAt, precomputed (boolean)
```
- `precomputed` flag: set by background job that monitors follower counts. When a creator crosses 100K followers, all their follow relationships get `precomputed: false`. Feed Service uses this flag to know which followees need read-time merge.
- Two access patterns, two indexes: "who does A follow?" (PK) and "who follows B?" (GSI)

### Redis Structures
```
Feed ZSET:   feed:{userId}      score=timestamp  member=postId   (cap 200, pruned via ZREMRANGEBYRANK)
Post Cache:  post:{postId}      value=JSON hash {caption, mediaUrl, creatorId, creatorName, createdAt}  (TTL 48h, LRU)
```
- Feed ZSET: sharded by userId across Redis Cluster (even distribution)
- Post Cache: replicated across N instances with LB (hot-key safe)
- Both: Sentinel for failover, AOF for persistence

---

## 9. Scalability & Failure Modes

### Redis Feed Node Crash
- **Primary defense:** Redis Sentinel + replicas → automatic failover, sub-second interruption, near-zero data loss
- **AOF persistence:** restarted node replays write log
- **Degraded mode:** if ZSET truly lost, Feed Service falls back to fan-out-on-read path (query Follow + Post tables). Slower (~1–2 seconds) but functional.
- **Rebuild path:** recovery worker scans recent posts (last 48h), re-runs fan-out pipeline for affected shard. Same workers, same code, different trigger. Same principle as News Aggregator Kafka replay. [cross-link: Area 2]
- **Key insight:** fan-out-on-read code path is never deleted — it's the degraded-mode fallback.

### Celebrity Threshold Crossing
- Creator at 95K followers posts → fan-out workers write to 95K ZSETs
- Creator gains 20K new followers, crosses 115K → background job flips `precomputed` flag
- **No gap:** new followers have `precomputed: false` on their follow relationship → their feed reads already use the celebrity merge path
- **Old followers:** may briefly have both precomputed AND read-time results for this creator → duplicates filtered by postId at merge step. Redundant but not incorrect.
- Threshold update lag (hours) is acceptable — worst case is extra fan-out writes, not data loss.

### Four-Question Framework Per Component
| Component | Resource bound | Scale dimension | Horizontal? | Failure mode |
|---|---|---|---|---|
| Post Service | CPU | Users (write QPS) | Yes (stateless) | Gradual (LB routes around) |
| Feed Service | CPU + network | Users (read QPS) | Yes (stateless) | Gradual |
| Redis Feed ZSET | Memory + I/O | Users × posts | Yes (sharded) | Cliff per shard (Sentinel mitigates) |
| Redis Post Cache | Memory + I/O | Active posts | Yes (replicated) | Gradual (N-1 nodes still serve) |
| Fan-out Workers | CPU + network | Posts × followers | Yes (queue-backed) | Gradual (queue buffers) |
| Post DB (DynamoDB) | I/O + storage | Posts (cumulative) | Yes (auto-partition) | Gradual |
| SQS | Throughput | Posts/sec | Yes (managed) | Managed |
| S3 | Storage | Media volume | Yes (managed) | Managed |
| CDN | Edge capacity | Media reads | Yes (managed) | Gradual (fallback to origin) |

---

## 10. Delete / Edit / Unfollow Propagation

### Delete Propagation
**Two-layer approach:** immediate filtering + eventual cleanup.
1. Post DB: mark post as `DELETED` immediately
2. Post Cache: invalidate `post:{postId}` entry
3. Feed Service hydration: when hydrating postIds, any postId that returns DELETED (or cache miss + DB returns deleted) is **skipped** in the response. User never sees deleted post.
4. Background: enqueue delete event to SQS → fan-out workers issue `ZREM feed:{followerId} {postId}` for each follower. This is eventual cleanup, not correctness — correctness is at the read layer.

**Result:** Delete appears instant to users even though ZREM fan-out takes minutes.

### Edit Propagation
Edits (changing a caption) require **zero fan-out.** ZSETs store only postIds, not content. Edit updates Post DB → invalidates post cache → next hydration fetches updated content. This is a hidden advantage of the postId-only ZSET design.

### Unfollow Propagation
**Lazy cleanup** is correct. Eager would require scanning the entire ZSET to find which postIds belong to the unfollowed user — expensive for no visible benefit. Instead:
- Feed Service's hydration step checks whether the requesting user still follows each post's author. If not, skips that post.
- Ghost entries age out naturally as new posts push them past the 200-entry cap.
- Same "filter at read time, clean up eventually" principle as deletes.

---

## 11. Inactive User Optimization

### The Problem
Fan-out-on-write writes to ZSETs for all 2B users, but only 200M (10%) are active on any given day. 90% of writes are wasted — users who won't open the app.

### The Solution
- Track active users: Redis key `active:{userId}` with 7-day TTL, set when user opens app
- Fan-out workers check this flag before writing. Inactive user → skip ZSET write.
- When inactive user returns: empty/stale ZSET detected → Feed Service falls back to fan-out-on-read to build initial feed → marks user active → future fan-outs include them.

### Impact
Write reduction from ~3.5M/sec to ~350K/sec — **10× improvement** in Redis write throughput and memory.

**First load for returning user is slower (~1–2 seconds).** Subsequent loads are fast. Acceptable because the user has been away for a week — they expect a brief load.

[source: Xu Ch10 explicitly mentions this con of fan-out-on-write; solution is general knowledge]

---

## 12. Three-Problem Comparison (Concept-First Summary)

| Dimension | FB News Feed (HI) | Instagram (HI) | Alex Xu V1 Ch10 |
|---|---|---|---|
| **Scale** | 2B users | 500M DAU | 10M DAU |
| **Graph** | Uni-directional, unlimited | Uni-directional, unlimited | Bi-directional, 5K cap |
| **Content** | Text + rich (links, shares) | Photos + videos + caption | Text + images + videos |
| **Unique deep dive** | Post cache hot-key (replicated vs sharded) | Media pipeline (presigned URL, CDN, multi-res) | 5-layer cache taxonomy |
| **Fan-out treatment** | Bad → Good → Great progression | Bad → Good → Great progression | Push / Pull / Hybrid |
| **DB choice** | DynamoDB throughout | DynamoDB (notes IG uses Postgres in production) | Generic (Post DB, Graph DB) |
| **Feed storage** | PrecomputedFeed table in DynamoDB | Redis ZSET | News Feed Cache |
| **Celebrity threshold** | Implicit (design derives it) | Explicit: 100K followers | Implicit |
| **Hydration** | Post cache discussion | 3-option comparison (DB / cache / hybrid) | Cache architecture (5 layers) |
| **Media** | Not covered | Full pipeline (upload, CDN, processing) | CDN mentioned in passing |
| **Staleness** | ≤ 1 minute | ≤ 2 minutes | Not specified |

### What Each Source Uniquely Contributes
- **FB HI only:** Replicated post cache for hot-key resilience. Explicitly shows "Bad → Good → Great" for the cache strategy separately from the fan-out strategy.
- **Instagram HI only:** Complete media pipeline (presigned URL, multipart upload, S3 event notification, media processing service, CDN with dynamic optimization). Three-option hydration comparison. Redis durability warning (AOF + Sentinel).
- **Xu Ch10 only:** 5-layer cache taxonomy (News Feed, Content with hot/normal split, Social Graph, Action, Counters). Mention of Graph DB for social relationships.

---

## 13. Cross-Area Connections

| Concept | Area | Connection |
|---|---|---|
| Adaptive fan-out | Area 5 (WhatsApp) | Per-user channels for 1:1, per-chat for large groups. Same per-entity hybrid principle. |
| Redis ZSET for ordered data | Area 7 (Leaderboard), Area 2 (News Aggregator) | ZADD + ZREVRANGE pattern reused for feeds, leaderboards, article caches |
| CDC vs direct enqueue | Area 2 (News Aggregator), Area 10 (Ad Click) | CDC = multiple consumers. Direct enqueue = single consumer. |
| Replicated cache for unpredictable hot keys | Area 2 (News Aggregator), Area 23 (Contention) | Same pattern: replicate for throughput when you can't predict which key will spike |
| Scatter/suffix for predictable hot keys | Area 10 (Ad Click), Area 11 (Digital Wallet) | Pre-shard counters/balances for known high-volume entities |
| Presigned URL + multipart upload + CDN | Area 17 (Blobs), Area 6 (YouTube) | Same pipeline for any media-heavy system |
| Cursor pagination via ULID | Area 2 (News Aggregator), Area 5 (WhatsApp), Area 31 (Unique ID) | Monotonic ID as cursor — same pattern everywhere |
| Consistency = cost of stale read | Area 2 (Crawler), Area 11 (Payments) | Feed: stale read costs nothing → eventual. Payments: stale read costs money → strong. |
| Tiered storage (hot/cold) | Area 6 (YouTube), Area 17 (Blobs) | CDN → cache → SSD → S3 → Glacier. Warmer = more expensive. |
| Notification as parallel consumer | Area 3 (Notification System) | Post event → both fan-out workers AND notification pipeline (if we added notifications) |

---

## 14. Weak Areas / Corrections From This Session

1. **Staleness window too aggressive:** Initially proposed 2 seconds. Corrected to 1–2 minutes. 2 seconds would force real-time push architecture. The "consistency = cost of stale read" principle should be applied before naming a number.

2. **Jumped to sharding before naming the bottleneck:** When estimating read QPS, started reasoning about partition strategies and scatter-gather before calculating the actual read amplification. Recurring pattern — name the bottleneck first, then pick the tool.

3. **Jumped to read replicas before understanding the real query cost:** Said "read replicas can solve 100K reads" without computing that each read actually fans out to 1,000 index lookups. The user-visible QPS (100K) and the DB-level QPS (100M) are very different numbers.

4. **Tried to selectively replicate hot keys instead of full replication:** Proposed suffix/scatter for the post cache hot-key problem. This works for predictable hotness (Ad Click, Wallet) but not for unpredictable virality. Decision rule learned: predictable → scatter, unpredictable → replicate.

5. **Storage math inconsistency:** Initially said ~800GB/day without distinguishing media from metadata. Corrected: metadata = ~600GB/day, media = ~200TB/day. These are orders of magnitude apart and go to different stores.

6. **Didn't mention the GSI on Post table for celebrity read path:** When describing the data model, missed the creatorId + createdAt GSI that enables the fan-out-on-read path for celebrities.

7. **S3 notification routing:** Said S3 sends notification back to Post Service. Corrected: S3 event goes to a separate background worker (Media Processor / Lambda), not the Post Service. Post Service has already returned.

8. **Follower lookup in wrong component:** Initially placed the "get followers" query in the Post Service. Corrected: it belongs in the fan-out worker. Post Service stays thin (write post, return presigned URL).

---

## 15. Source vs General Knowledge Divergences

| Topic | Source | General Knowledge / Session Addition |
|---|---|---|
| Inactive user optimization | Xu Ch10 mentions the con but not the solution | Active-user tracking with TTL + skip inactive ZSETs. 10× write reduction. |
| Delete/edit propagation | None of the three sources cover this | Two-layer approach: read-time filter + eventual ZREM fan-out. Edits need zero fan-out (postId-only ZSET). |
| Unfollow cleanup | Not covered | Lazy cleanup: filter at read time, ghost entries age out via cap. |
| Celebrity threshold tuning | Instagram HI gives 100K as a fixed number | Threshold is a tunable knob: lower = less write amp / more read work. Raise = opposite. |
| Scatter vs replication decision rule | Not explicitly covered in any source | Predictable hotness → scatter/suffix. Unpredictable virality → full replication. |
| CDC vs direct enqueue decision rule | Not explicitly compared | 1 consumer → direct enqueue. N consumers → CDC. Derived from comparing Area 2 vs Area 4. |
| Feed ZSET pruning | Not explicitly mentioned in sources | ZREMRANGEBYRANK after each ZADD to enforce 200-entry cap. |
| Redis durability | Instagram HI warns about it | Sentinel + AOF + Cluster. Degraded mode = fan-out-on-read fallback. Rebuild via replay. |
| Ranked/ML feeds | Not covered in any source | All three assume reverse-chronological. Real FB/IG uses ML ranking. Natural interviewer follow-up. |
