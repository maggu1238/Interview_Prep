# Tinder — Full Design Notes

---

## 1. Requirements

### Functional Requirements
1. **Create profile with preferences** — age range, gender interested in, max distance.
2. **View a stack of potential matches** — based on preferences + current location.
3. **Swipe right/left** — on profiles one-by-one to express "yes" or "no."
4. **Match notification** — mutual right-swipes trigger a match. Person swiping now sees "You Matched!" immediately. Person who swiped earlier gets a push notification (APNS/FCM).

**Out of scope:** Photo upload, DM/chat after matching, super-swipes, premium features.

### Non-Functional Requirements
1. **Strong consistency for swipes** — mutual right-swipes must ALWAYS produce a match. This is non-negotiable. (Contrast with Yelp's eventual consistency.)
2. **Scale to massive write volume** — 20M DAU × 200 swipes/day = 4B swipes/day ≈ **~40K swipes/sec**, ~200GB/day.
3. **Low-latency feed loading** — < 300ms to load the profile stack.
4. **No re-showing** — don't show profiles the user has already swiped on.

### Back-of-Envelope Estimation

```
Swipe write QPS:
  20M DAU × 200 swipes/day = 4 × 10⁹ swipes/day
  4 × 10⁹ / 10⁵ sec/day ≈ 40,000 swipes/sec

Daily swipe storage:
  4B swipes × ~100 bytes/swipe ≈ 200 GB/day

Monthly: ~6 TB.  Yearly: ~73 TB.
```

⚠️ **Estimation mistake I made:** Got the exponents wrong (said 10⁷ seconds/day instead of 10⁵, and 10⁵ users instead of 10⁶). Led me to conclude "writes aren't much" when actually 40K/sec is a write-dominated system. Lesson: always double-check exponents by writing the full number once.

---

## 2. Core Entities & API

### Entities
1. **User/Profile** — the person + their preferences + the profile others see.
2. **Swipe** — expression of "yes"/"no" on another user. Has a swiping_user and target_user.
3. **Match** — connection between two users from mutual right-swipes.

### API

| Endpoint | Purpose | Notes |
|---|---|---|
| `POST /profile` | Create/update preferences | Preferences stored server-side; user ID from JWT |
| `GET /feed?lat=&long=&distance=` | Get stack of candidates | Location from client (changes every session); preferences loaded server-side |
| `POST /swipe/{targetUserId}` | Record swipe + check match | Match detection happens atomically INSIDE this call |
| Push notification (APNS/FCM) | Notify earlier swiper of match | Server-initiated, not an API endpoint |

**Key API decisions:**
- No pagination on `/feed` — it's recommendations, not a list. Client requests a new batch when exhausted.
- Location comes from client because it changes constantly (unlike preferences which are stored).
- User ID always from JWT, never in request body.

⚠️ **Mistake I made:** Suggested a separate endpoint to "check for matches." Match detection isn't a separate call — it happens inside the swipe operation atomically. The swipe response itself returns whether a match occurred.

---

## 3. Data Model — Four Stores for Four Access Patterns

### Why Not One Database?

We tried (mentally) putting everything in Postgres and identified three breaking points:

1. **Geo + multi-filter feed query** — B-tree on (lat, long) gives the horizontal-strip problem, and combining geo + age + gender + preferences in one efficient query is what relational B-trees are bad at. Needs Elasticsearch.
2. **40K swipe writes/sec, 200GB/day** — far beyond what a single Postgres instance handles. Needs a write-optimised database (Cassandra).
3. **Atomic match detection** — needs the check-and-write to happen as one indivisible operation. Cassandra's lightweight transactions are too slow (Paxos round-trips). Needs Redis Lua scripts.

### The Principle: One Access Pattern, One Data Store

Add a new store ONLY when:
- The current store **can't meet an NFR** for that access pattern.
- Two access patterns are **fighting** each other on the same store (heavy reads competing with heavy writes).
- The improvement is **categorical** (seconds → milliseconds), not marginal (200ms → 180ms).

If you can't name the specific pattern that demands a new store, don't add it.

### The Four Stores

```
┌──────────────┐    ┌──────────────┐    ┌──────────────┐    ┌──────────────┐
│  Profile DB   │    │ Elasticsearch │    │  Swipe DB     │    │    Redis      │
│  (Postgres)   │    │  (BKD + inv.) │    │  (Cassandra)  │    │  (Lua atomic) │
│               │    │               │    │               │    │               │
│  Profiles +   │    │  Feed query:  │    │  40K writes/s │    │  Match detect │
│  preferences  │    │  geo + age +  │    │  200GB/day    │    │  Lua: HSET +  │
│  ACID, JOINs  │    │  gender +     │    │  user_pair    │    │  HGET atomic  │
│  Source of    │    │  preferences  │    │  partition key │    │  Bloom filters│
│  truth        │    │  CDC from     │    │  Durable      │    │  Consistent   │
│               │    │  Profile DB   │    │  history      │    │  hash cluster │
└──────┬───────┘    └──────────────┘    └──────────────┘    └──────────────┘
       │ CDC
       ↓
  Elasticsearch
```

### Contrast with Yelp

| Dimension | Yelp → One relational DB | Tinder → Four stores |
|---|---|---|
| Write volume | ~60/sec (trivial for Postgres) | ~40K/sec (needs Cassandra) |
| Query complexity | Geo + 1-2 filters (B-tree handles it) | Geo + age + gender + interests (needs ES) |
| Transactions | Two-table INSERT (Postgres ACID) | Atomic match check (Redis Lua) |
| JOINs | Yes (geo_index ↔ business) | No (each store serves one pattern) |
| Data growth | Static (~4 GB index) | Explosive (~200GB/day swipes) |

---

## 4. Deep Dive 1: Swipe Consistency (Atomic Match Detection)

### The Race Condition

If the check and write are two separate steps, a simultaneous swipe produces:

```
Person A's swipe hits server:              Person B's swipe hits server:
  CHECK: "Did B swipe right on A?" → No     CHECK: "Did A swipe right on B?" → No
  SAVE: Write A's swipe                     SAVE: Write B's swipe
  Return: "No match"                        Return: "No match"

Both checked before either saved. Both see "no inverse swipe."
Both mutual right-swipes recorded, but NEITHER user notified.
Match permanently lost.
```

This is why strong consistency is non-negotiable — eventual consistency means **permanently lost matches**, not just stale data.

### The user_pair Key Trick

**Problem:** If swipes are partitioned by `swiping_user_id`, then A's swipe on B and B's swipe on A are on **different partitions.** Match check requires cross-partition coordination — expensive and complex.

**Fix:** Create a partition key that collocates both directions:

```python
def get_user_pair(user_a, user_b):
    sorted_ids = sorted([user_a, user_b])
    return f"{sorted_ids[0]}:{sorted_ids[1]}"
```

Now A→B and B→A both compute the same key → same partition (Cassandra) or same node (Redis). Single-partition operations only.

**This parallels Yelp's Option B schema:** both are about designing the key so related operations land in the same place without stepping on unrelated operations. Reusable principle from Area 23 (Dealing with Contention).

### Solution: Redis Lua Scripts + Cassandra Durable Storage

```python
def handle_swipe(from_user, to_user, direction):
    key = get_user_pair(from_user, to_user)

    # Lua script: atomically SET our swipe AND GET the other person's swipe
    script = """
    redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
    return redis.call('HGET', KEYS[1], ARGV[3])
    """

    other_swipe = redis.eval(script, keys=[key],
        args=[f"{from_user}_swipe", direction, f"{to_user}_swipe"])

    if direction == "yes" and other_swipe == "yes":
        create_match(from_user, to_user)  # idempotent
        notify_both_users(from_user, to_user)

    write_to_cassandra(from_user, to_user, direction)  # durable storage
```

**Why Lua scripts are atomic:** Redis is single-threaded. A Lua script executes without interruption — no other command runs between the HSET and HGET. The race condition is physically impossible.

**Why Lua blocking is fine:** The script is two hash operations (~5-10 microseconds). A single Redis node can handle ~100K-200K such operations per second. Different user_pairs land on different nodes (consistent hashing), so operations for unrelated pairs don't block each other at all.

**Why Redis alone isn't enough:** Redis is in-memory. 200GB/day of swipe data would consume enormous RAM. Redis handles the fast atomic check; Cassandra handles durable, long-term storage. Redis entries expire after a retention window (e.g., 30 days); the full history lives in Cassandra.

### Cassandra Schema

```sql
CREATE TABLE swipes (
    user_pair text,        -- partition key: "smaller_id:larger_id"
    from_user uuid,        -- clustering key
    to_user uuid,          -- clustering key
    direction text,
    created_at timestamp,
    PRIMARY KEY ((user_pair), from_user, to_user)
);
```

Both swipe directions are in the same partition → single-partition reads for reconciliation and bloom filter rebuilds.

---

## 5. Deep Dive 2: Feed Generation (< 300ms)

### Why Elasticsearch

The feed query needs to combine four filter types simultaneously:

| Filter | Type | ES Index Structure |
|---|---|---|
| "Within 10km of me" | Geo proximity | **BKD tree** (balanced k-d tree) |
| "Age 20-30" | Numeric range | BKD tree |
| "Interested in female" | Categorical | **Inverted index** |
| "Gender = female" | Categorical | Inverted index |

ES intersects all four in one query. A relational B-tree can only efficiently index one dimension at a time — combining geo + age + gender requires multiple scans + application-side intersection. ES does this natively.

### CDC: Profile DB → Elasticsearch

Profiles are created/updated in Postgres (source of truth). CDC (Debezium / Kafka Connect) watches the Postgres WAL and pushes changes to ES. One source of truth, one reliable pipe.

```
User updates profile → Profile DB (source of truth)
                           ↓ CDC
                     Elasticsearch (search copy, NOT source of truth)
```

CDC introduces small delay (seconds normally, up to 30s under load). This means:
- **User's own preferences:** loaded fresh from Profile DB at query time (Design B). Not affected by CDC lag.
- **Candidate profiles:** could be briefly stale in ES. Tolerable — a profile that moved away appears in one more feed cycle then disappears. Self-correcting via TTL.

**Different data, different consistency posture:** Missed match = permanent loss → strong consistency (Redis). Stale feed profile = temporary annoyance → eventual consistency (CDC + TTL).

### Pre-computation + ES Fallback

```
User opens app:
  → Check Stack Cache (Redis)
  → HIT (common): return cached feed (< 10ms)
  → MISS: query Elasticsearch in real-time (< 300ms)

Cron job pre-warms cache for active users.
Client triggers refresh at ~150/200 profiles swiped.
Cache TTL < 1 hour.
```

**Staleness controls:**
- Server-side changes (candidate moved/deactivated): TTL on cached feeds + periodic cron refresh.
- Client-side changes (user changed preferences/location): trigger immediate cache invalidation + fresh ES query.
- Several parameters are **tunable** without changing architecture: TTL, batch size, pre-warm user set, refresh watermark. Mentioning tunability signals operational maturity.

---

## 6. Deep Dive 3: Don't Re-Show Swiped Profiles

### Three-Layer Dedup Stack

**Layer 1 — Client-side swipe cache:**
- Last ~500 swipes stored on device.
- Catches replication-lag misses (recent swipe not yet in Cassandra replicas).
- Zero server cost. Works because Tinder = one user, one device.

**Layer 2 — Bloom filter (backend, in Redis):**
- For heavy users (50K+ swipes). ~60 KB per user (vs 800 KB storing UUIDs explicitly).
- O(1) check. No false negatives (never re-show). Rare false positives (skip a valid candidate — harmless, millions of others).
- Built from Cassandra swipe history. Updated on each new swipe (set 3 bits).
- Rebuild from Cassandra if cache lost.
- **Trigger for resize:** monitor bloom filter drop rate during feed generation. If > 10% of candidates dropped, rebuild with larger filter sized for current_swipe_count × 2.

**Layer 3 — Cassandra query (fallback):**
- Full swipe history (source of truth).
- Used for light users (< few thousand swipes) where contains check is cheap.
- Used for bloom filter rebuilds.

### How a Bloom Filter Works

A bit array + multiple hash functions. Adding an item: hash it K times, set those K bit positions to 1. Checking an item: hash it K times, check if ALL K positions are 1.

- All positions are 1 → "probably yes" (possible false positive — bits set by other items).
- Any position is 0 → "definitely no" (impossible to be a false negative).

```
False positive rate ≈ (1 - e^(-kn/m))^k
  m = bits in array, n = items inserted, k = hash functions

More bits per item → lower false positive rate.
Filter doesn't store original items → can't "resize" in place.
Rebuild from source data (Cassandra) when needed.
```

---

## 7. Failure & Recovery Scenarios

### Redis Node Crash

**Five states a swipe can be in when Redis crashes:**

| State | What's lost | Recovery |
|---|---|---|
| Request hasn't reached Redis | Nothing — user gets error, retries | Automatic (retry) |
| Lua script mid-execution | Partial write likely lost | User gets timeout, retries (safe — atomic semantics) |
| Lua script completed, processing match | Redis did its job — match processing continues | No Redis involvement needed |
| Lua script completed, Cassandra write in-flight | Swipe is in Redis (lost) AND being written to Cassandra | Cassandra write succeeds; Redis data lost |
| Previously successful swipes on that node | ALL recent swipe data on that node's key range gone | Rebuild from Cassandra |

**The real cost:** During recovery window (~5-10 min), matches involving swipes on the dead node's key range can be **missed.** Both swipes are safely in Cassandra, but the atomic check didn't catch them.

**Recovery:**
1. New node joins cluster.
2. Rebuild: load all recent swipes (last 30 days) from Cassandra for this node's key range.
3. Reconciliation job: scan Cassandra for mutual right-swipes without match records during the outage window.
4. **Idempotent match creation:** deterministic match_id from sorted user_pair + `IF NOT EXISTS` conditional insert → safe to run multiple times, no duplicate notifications.

### Elasticsearch CDC Lag

- User's own preferences: loaded from Profile DB directly (not affected by CDC lag).
- Candidate profiles: may be briefly stale in ES (moved away, changed preferences).
- Tolerable: TTL on cached feeds bounds staleness. Ghost candidates self-correct on next refresh.
- Not a correctness problem (unlike missed matches) — a temporary UX annoyance.

### Bloom Filter False Positive Creep

- Heavy user's bloom filter fills up → false positive rate rises → valid candidates silently dropped.
- Monitor: bloom_filter_drop_rate per feed generation. If > threshold (10%), trigger rebuild with larger filter.
- Rebuild source: Cassandra (full swipe history). Size new filter for current_count × 2.

---

## 8. Scaling Analysis: India Launch (50M DAU, 5 Dense Cities)

### Framework: Four Questions Per Component

For each component, ask:
1. **What resource** is it bounded by? (CPU, memory, disk I/O, network, connections)
2. **Does load scale with users, data, or density?** (Density is the sneaky one — per-query cost increases.)
3. **Does it scale horizontally?**
4. **Failure mode — gradual or cliff?**

### Component-by-Component Analysis

| Component | Cares? | Scaling dimension | Key concern |
|---|---|---|---|
| **Elasticsearch** | 🔴 High | DENSITY — Mumbai 10km radius returns 2M candidates vs 50K today. Per-query cost explodes. | Geo-shard ES by city; lean on pre-computation; tighter geohash segmentation |
| **Stack Cache** | 🟡 Medium | Users — 2.5× more cached feeds | Scale cache cluster; tune cron frequency |
| **Cassandra** | 🟡 Medium | Users + data — 100K writes/sec, 500GB/day, compaction pressure | Add nodes pre-launch; tune compaction; archive old data; monitor compaction lag |
| **CDC Pipeline** | 🟡 Medium | Users — 2.5× more profile updates to sync | Scale Kafka partitions; monitor consumer lag |
| **Bloom Filters** | 🟡 Medium | Density — users swipe more in dense cities → filters fill faster | Per-user sizing based on swipe rate; aggressive rebuild triggers |
| **Redis** | 🟢 Easy | Users — pure throughput scaling, density doesn't affect per-op cost | Add nodes proportional to swipe volume |
| **Profile DB** | 🟢 Easy | Users — still low write volume | Add read replicas |
| **API Gateway** | 🟢 Easy | Users — stateless horizontal scaling | Add instances |

**Key insight:** The hardest problem isn't raw throughput (Redis/Cassandra scale horizontally for that). It's **density** — Elasticsearch's per-query cost explodes when millions of users are packed into a small area.

---

## 9. Key Decisions Summary

| Decision | Choice | Why |
|---|---|---|
| Match detection | Redis Lua scripts | Atomic HSET + HGET; race condition impossible; sub-millisecond |
| Swipe storage | Cassandra | 40K writes/sec, 200GB/day; write-optimised engine; horizontal scaling |
| Partition key | user_pair (sorted IDs) | Both swipe directions colocated → single-partition operations |
| Feed query engine | Elasticsearch (BKD + inverted) | Geo + age + gender + preferences in one query; relational B-tree can't |
| Feed delivery | Pre-computed cache + ES fallback | Cache: < 10ms. ES fallback: < 300ms. Cron pre-warms active users |
| Profile sync | CDC (Profile DB → ES) | Single source of truth; reliable pipe; eventual consistency acceptable for feed |
| Dedup (light users) | Client cache + Cassandra query | Client catches replication lag; Cassandra contains check is cheap for small history |
| Dedup (heavy users) | Bloom filter | 60 KB vs 800 KB; O(1) check; no false negatives; tunable false positive rate |
| Consistency posture | Strong for swipes, eventual for feed | Missed match = permanent loss. Stale feed = temporary annoyance. |

---

## 10. Cross-Area Links

| Concept | Area | Where It Appeared |
|---|---|---|
| Bloom filter | 27 (Data Structures for Big Data) | Dedup for heavy swipers |
| CDC | 26 (Change Data Capture) | Profile DB → Elasticsearch sync |
| Consistent hashing | 15 (NoSQL/KV) | Redis cluster key distribution; Cassandra partition distribution |
| Scaling Writes | 25 | Cassandra for 40K writes/sec swipe volume |
| Dealing with Contention | 23 | user_pair key design (same principle as Yelp Option B) |
| Real-time Updates | 22 | Push notifications for matches (APNS/FCM) |
| Rate Limiter / API Gateway | 1, 28 | Gateway rate limiting |
