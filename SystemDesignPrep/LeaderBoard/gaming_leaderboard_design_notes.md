# Real-time Gaming Leaderboard — Full Design Notes

**Area 7 (Top-K / Leaderboard / Ranking) · Source: Alex Xu V2 Ch10 + general practice**

The one-line identity of this problem: *"keep a set of users sorted by score, and
answer top-K + a specific user's rank in real time."* At its core it is a **Redis
sorted set recognition problem**. The interesting parts are (a) *why* a relational DB
can't do rank cheaply, and (b) *how you shard a sorted set* once it outgrows one node.

---

## 1. Requirements

### The scenario
Online mobile game. A player wins a match → **+1 point** to their total for the
current period. We show who's leading. Score is **server-authoritative** (the game
service adjudicates the match), never set by the client.

### Functional Requirements
1. Display the **top 10** players.
2. Show a **specific user's rank**.
3. (Bonus) Show the **4 players above and below** a given user.

### Non-Functional Requirements
1. Score updates reflected on the leaderboard in **real time** (as close as possible).
2. General scalability, availability, reliability.

### Key clarifications (ask these — don't assume)
- **Monthly reset:** a new leaderboard each month; everyone effectively starts at 0.
  Previous months are **archived to historical storage**, not deleted.
- **Month boundary (rolling vs. fixed):** source doesn't specify → it's a *product*
  decision, and **the mechanism is identical either way**. You key each period by a
  named bucket (`leaderboard_2026_09`); the boundary rule only changes *which key you
  compute* for a given win. Propose **fixed calendar month, midnight UTC on the 1st** —
  it makes the competition *shared and comparable* across all players (a per-user
  rolling window would rank people over different time spans → apples-to-oranges).
- "Real-time" and "monthly reset" are **not** in tension: reset defines the *scope* of
  the ranked set; real-time defines *how fast* a win shows up within that scope.

### Back-of-envelope
```
Write QPS (score updates) — the dominant number:
  5M DAU / 100,000 s/day        ≈ 50 users/sec active
  × 5 (evening peak factor)      ≈ 250 users/sec at peak
  × 10 matches/user
  ─────────────────────────────────────────────
  avg  write QPS ≈ 50 × 10  = 500 /sec
  peak write QPS ≈ 250 × 10 = 2,500 /sec

Read QPS (fetch leaderboard/rank): LOW — user opens it occasionally, not in a loop.

Storage (worst case: every MAU has scored at least once):
  entry = user_id (24-char ≈ 24 B) + score (16-bit ≈ 2 B) = ~26 B
  25M MAU × 26 B ≈ 650 MB   →  fits on ONE Redis node
  (even doubling for skip-list + hash overhead → ~1.3 GB, still one node)

At 500M DAU:
  storage ≈ ~65 GB   (tens of GB — too big for one comfortable node)
  peak write QPS ≈ 2,500 × 100 ≈ 250,000 /sec   →  must shard
```
> ⚠️ Use **MAU** for storage (leaderboard accumulates over the month), not DAU.
> Always sanity-check "it fits" survives a **2× overhead fudge**.

---

## 2. Why a Relational DB Fails (the core insight)

Naive table `leaderboard(user_id, score)`; a win = `UPDATE ... SET score = score + 1`.

| Query | Verdict | Why |
|---|---|---|
| **Update +1** | ✅ cheap | one row update (but every `score` index adds write cost) |
| **Top 10** | ✅ cheap | with a B-tree index on `score`, walk the tail → **O(k)**. Fast *because of the index*, not because read-QPS is low. |
| **A user's rank** | ❌ **breaks** | must count how many scores are higher: `SELECT COUNT(*) WHERE score > my_score`. **O(rank)** — proportional to how far down you are. |

### The subtle part — why the `score` index does NOT rescue rank
A plain B-tree gives *sorted order* but to count entries above you it still **walks and
counts every one** → O(rank). And **most of 25M users are mid/bottom pack**, so the
*typical* rank query is the *expensive* case. Over millions of rows this takes **tens of
seconds** (source) — dead for real-time. The **±4 bonus inherits this** (you must find
the position first).

### What's missing: order-statistics
To answer "how many above me" in **O(log n)** the index would need each node to store
its **subtree size** (an *order-statistic tree*). Then descending toward your score, you
**sum the sizes of higher subtrees you skip** instead of visiting them. Relational
engines **don't expose this** → you're stuck at O(rank).

### ⚠️ Weak-area nailed: "fits in RAM" does NOT rescue this (Yelp contrast)
> **"Fits in RAM" only answers a *disk-I/O* bottleneck.** At Yelp the bottleneck WAS
> disk; the buffer pool served B-tree pages from memory → problem solved. Here the
> bottleneck is the **algorithm**: rank is O(rank), and caching pages makes each step
> faster **without making a linear count logarithmic.** Same fact, opposite relevance —
> because the bottleneck is different.

The buffer pool can only cache whatever structure the engine already built (a plain
B-tree). It can't invent order-statistics. **Always name the bottleneck first, then check
whether "fits in RAM" even touches it.**

---

## 3. The Answer: Redis Sorted Set (ZSET)

Our shopping list — sorted by score, O(log n) insert/update, O(log n) rank,
O(log n + m) range-by-position, in memory — **is the literal spec of a Redis sorted set.**

### Internals (say this — the name alone isn't worth points)
```
Redis Sorted Set = HASH TABLE + SKIP LIST

HASH TABLE:  member → score        O(1): "what's user_9's score?"
SKIP LIST:   members ordered by score, links carry a SPAN (how many nodes each
             express-link jumps over)

L2: head ───────────────► [902] ──────────► NULL
L1: head ───► [870] ─────► [902] ► [956] ──► NULL
L0: head ►[788]►[850]►[870]►[890]►[902]►[956]► NULL
```
- Hash table → O(1) score lookup (needed before rank/update).
- Skip list → express lanes give **O(log n)** search (binary-search-over-linked-list).
- **Span on links = the order-statistic trick**: summing spans as you descend gives
  **rank in O(log n)**. This is exactly the subtree-size idea, shipped for free.

### Commands
```
WRITE:
  ZINCRBY leaderboard_2026_09 1 user_9            # +1 point, O(log n)

READ:
  ZREVRANGE leaderboard_2026_09 0 9 WITHSCORES    # top 10 (REV = high→low), O(log n + 10)
  ZREVRANK  leaderboard_2026_09 user_9            # 0-based rank (add 1), O(log n)
  ZSCORE    leaderboard_2026_09 user_9            # their score
  # ±4 around: ZREVRANK to get pos (e.g. 360), then ZREVRANGE 356 364 WITHSCORES
```
> Modern Redis prefers `ZRANGE ... REV` over the deprecated `ZREVRANGE`; semantics
> identical. `ZCARD` gives a set's size in O(1) (used in sharded rank).

Requirement → operation map:
- **Top 10** → jump to top, walk 10 neighbours.
- **User rank** → sum spans while descending.
- **±4** → find position, walk neighbours both directions.

---

## 4. High-Level Architecture

```
┌──────────┐  ① win a game   ┌──────────────┐
│  Client  │ ──────────────► │ Game Service │  (TRUSTED — adjudicates match)
└──────────┘                 └──────┬───────┘
     ▲                              │ ② write score
     │ ④ get top10 / my rank        ▼
     │                       ┌──────────────────┐
     └────────────────────── │ Leaderboard Svc  │
                            └───────┬──────────┘
                     ┌──────────────┴──────────────┐
                     ▼                              ▼
            ┌─────────────────┐            ┌──────────────────┐
            │  Redis (ZSET)   │            │  MySQL / RDS     │
            │  live ranking   │            │  users + points  │
            │  per-month key  │            │  + history       │
            │  DERIVED VIEW   │            │  SOURCE OF TRUTH │
            └─────────────────┘            └──────────────────┘
                                           (+ user-detail cache for top-N hydration)
```

### Two stores — NOT backups for each other
They do **different jobs** (the "one access pattern, one store" principle from Tinder):
- **MySQL = source of truth.** Durable, rich (name, avatar, country), full history,
  archived past leaderboards, raw win records. Optimized for durable/queryable records.
- **Redis = derived fast index.** Holds only `(score, user_id)` for the *current*
  period. Optimized for rank/range. Rebuildable from MySQL.

> ⚠️ **Doubt resolved:** "if Redis can die and we rebuild from MySQL, but MySQL can also
> die, why two stores?" → Redis isn't kept alive by *MySQL rebuild* in normal operation;
> it's kept alive by **replication + failover** (primary + replica, promote on failure).
> Rebuild-from-MySQL is the **last-resort total-loss** path. The two stores exist because
> they serve different access patterns, not as mutual backups. (A durable-Redis-only
> design is *possible* — AOF as sole store — but you lose rich queries/history and pay
> RAM cost for cold all-time data.)

### Write path — no 2PC, ordered writes, repair drift
Two writes per win (MySQL + Redis) across **two systems with no shared transaction
manager** → **true cross-system atomicity is impossible without 2PC.**
- **Don't use 2PC** for a game leaderboard: Redis is a rebuildable derived view and the
  SLA is forgiving. 2PC buys correctness at the cost of latency (2 round-trips/write),
  locking/blocking, a **coordinator that blocks participants "in-doubt" if it dies**, and
  new infra. Only pay that when a partial write is *unrecoverable* (money, matches).
- **Write MySQL first, Redis second.** If MySQL fails → error, never touch Redis
  (consistent, client retries). If MySQL succeeds but Redis fails → points are durably
  recorded; Redis is briefly behind → **repair via retry + reconciliation/rebuild**.
  Rule: **write the unrecoverable store first; let the rebuildable one lag.**
- **Sync vs async game→leaderboard call:** sync (wait for both) = simpler, slightly
  higher latency; async fire-and-forget = faster response, leans harder on repair.
  Either defensible here.

### Security — client is untrusted
> ⚠️ **Distinguish two things:** auth answers *"is this user_9?"*; client-authoritative
> scores answer *"can user_9 be trusted to report their score?"* → **NO, even when
> authenticated.** A legit player can put a **proxy between their app and the server**
> and rewrite "+1" → "+1,000,000", or run a modded client. So the score must come from a
> **trusted server that adjudicated the match.** Principle: **never trust the client;
> any value with integrity consequences is established server-side.** (Same as LeetCode:
> `userId` from JWT, timestamps server-generated.)

### Message queue between game & leaderboard? — NO (here)
Decision axis: **is the score-update event consumed by only the leaderboard, or others?**
- Only leaderboard → direct call; a queue is over-engineering.
- Fan-out (analytics, push-notif "a friend passed you", turn-based notifier) → Kafka:
  publish once, many subscribers, decoupled.
- Second reason to add a queue (source underplays): **absorb write bursts** (shock
  absorber) — not needed at 2,500/sec, would matter at 100× spikes.
- **This problem:** no stated fan-out, single consumer, 2,500/sec → **direct call.**
  Flip conditions: fan-out appears, OR bursts big enough to need buffering.

---

## 5. Read Path — End to End

```
DNS → API Gateway (auth, rate-limit, validate) → LB → Leaderboard Svc instance
  → parse params (user_id / window) → compute CURRENT period key
  → query Redis (ZREVRANGE / ZREVRANK+ZSCORE)
  → ① HYDRATE ids → names/avatars   ② merge   → return
```

### ⚠️ The step people miss: HYDRATION
Redis returns only `[user_9, user_3, ...] + scores`. The client can't render "user_9" —
it needs "DragonSlayer" + avatar. So there is a **mandatory second hop**:
- Fetch display details from **MySQL** (or a user-detail cache).
- **Batch it** — one `WHERE user_id IN (...)`, not 10 round-trips.
- **Cache the top-N user details** — top players are fetched constantly, change slowly.
- Same pattern as Yelp's `geo_index → business` JOIN: index gives ids, enrich from record store.

### Caching
- **Top-10 response: cacheable** (short TTL). Why: **small/bounded key space** (~one
  answer), **shared** across all users, **changes slowly** vs. read rate → high hit rate.
- **Per-user rank: NOT cacheable.** 25M distinct answers, each changing constantly →
  near-zero hit rate + instant staleness. **Same as Yelp's coordinate-key lesson.**
- **Cacheability = key-space size × reuse × rate-of-change — not "importance."**
- Read from a **replica** (forgiving SLA permits it) to scale reads off the primary.

---

## 6. Consistency Posture

- **Forgiving SLA (default):** a stale rank self-corrects on the next update → unlocks
  **all cheap scaling** (async replication, read replicas, rebuildable Redis,
  fire-and-forget writes). *Relaxed consistency is the enabler.* (Same logic as Yelp's
  next-day SLA.)
- **⚠️ Corrected nuance (your good catch):** *strict consistency does NOT force
  primary-only reads.* You make **replicas safe to read** by paying for **synchronous
  replication** (primary waits for replica ack) or **consensus/quorum (Raft/Paxos)** (a
  write commits only when a majority has it). Primary-only reads are the *crudest* option;
  most systems buy stronger replication so replicas keep absorbing reads.
- **⚠️ Tradeoff direction (fix the inverted intuition):** the **more writes** you have,
  the **more** sync-replication/consensus *costs* (every write waits on replica/quorum
  acks) — heavy-write systems feel it most. The real axis is *"how badly do I need
  consistent reads vs. how much write latency can I spend,"* not raw write volume.
- **Flavors of consistency:** most "real-time leaderboards" only need **read-your-own-
  writes** for the acting user (route *their* read to primary / sync-repl) — far cheaper
  than full **linearizability** (everyone sees the same ranking instantly).

---

## 7. Scaling & Sharding (the interesting fork)

### When one node breaks — TWO independent limits
1. **Memory (size):** bounded by node RAM. At ~65 GB you're on expensive hardware with
   no headroom — and **write-heavy Redis needs ~2× RAM** for the fork-based RDB snapshot
   (copy-on-write) → effectively ~130 GB.
2. **Throughput (CPU):** Redis executes commands **single-threaded** → ~**100K–200K
   ops/sec per node**. At **250K writes/sec you exceed one core regardless of RAM.**
> At 500M scale you breach **both**. **Naming them separately is the senior move.**
> Contrast Yelp: read-volume on tiny data → **replicas**. Here: write-volume + size →
> **sharding** (replicas don't help — a replica is a full copy and all writes still
> funnel through one primary).

### Partitions ≠ nodes (decoupling)
Score ranges (logical partitions) and Redis nodes (physical shards) are **not 1:1**.
Carve the score axis into as many fine ranges as balance needs, then **pack multiple
ranges onto one node** until it's full (memory or ops/sec). Add a *node* only on capacity
pressure. Narrowing a range to tame a hot cluster is cheap; adding hardware is not.

### Two ways to shard — the real decision

| | **Fixed partition (by score range)** | **Hash partition (by user_id, Redis Cluster)** |
|---|---|---|
| Mechanism | Shard 0=[1–100], 1=[101–200]… user lives in shard covering their score | `slot = CRC16(user_id) % 16384`, slots spread across nodes |
| Distribution | ❌ uneven → **hot shard** (casuals cluster low); must **tune boundaries** | ✅ even, automatic |
| Score update | ❌ crossing a boundary = **delete old shard + insert new**; needs user→shard lookup | ✅ clean in-place `ZINCRBY` (node fixed by id) |
| **Top-K** | ✅ hit **highest shard** first, spill down until K collected | ❌ **scatter-gather** all shards + merge |
| **User rank** | ✅ local rank + Σ sizes of higher shards (`ZCARD` O(1)) | ❌ **no clean way** — global order needs every shard |

- **Fixed partition** works because you **shard along the axis you query (score)** → the
  query knows which shard(s) to hit. Cost: distribution management + cross-shard moves.
- **Hash partition destroys rank** because rank is a **global-ordering** question but
  hashing scatters users by an axis **unrelated to score** → every rank query is a full
  scatter-gather. (Same scatter-gather trap as sharding Yelp's 9-cell query.)
- **Rule: shard along your query axis whenever you can.**
- **Top-K spill:** if the top shard has `< K`, take all it has, query the next-lower
  range shard for the remainder, repeat down the ranges until K filled.

### The cleaner method — hash writes + approximate rank (usually the RIGHT call for a game)
Fixed-partition's write path is genuinely ugly (cross-shard moves at 250K/sec). Escape:
1. **Shard by hash(user_id)** → even load, clean in-place `ZINCRBY`, no hot shard, no moves.
2. **Periodic cron** samples the score distribution → **percentile boundaries**
   (`10th pct = score<100`, `90th pct = score<6500`, …), cached as a tiny table.
3. **Rank query** = read user's score (`ZSCORE`, one shard) → look up its percentile →
   return **"top 10%."** No scatter-gather, no counting.
4. **Actual top-10** = scatter-gather each shard's top-K (cheap, K≤1000) + **cache** the
   merged result (changes slowly).
- **Trade: exact rank → approximate rank.** Fine for a *game* (rank = bragging/motivation;
  off-by-a-few harms nobody, self-corrects). **Forbidden for financial ranking** (exact
  position drives payouts/regulation — an approximate value can be wrong + irreversible).
- **Judgment:** fixed-vs-hash isn't "which is better" — it's *"can I relax exact rank?"*
  Relax → hash + percentiles (simple writes). Can't → fixed partition (simple queries,
  complex writes). **The requirement decides.**

---

## 8. Lightly-Covered / Keep-in-Mind

- **Tie-breaking:** keep a Redis hash `user_id → last-win-timestamp`; on equal scores the
  **older timestamp ranks higher** (rewards who reached the score first).
- **Failure recovery (full):** primary dies → promote replica (seconds). Total loss →
  **rebuild Redis from MySQL** (replay win records / `ZINCRBY` per entry). Async-repl
  failover can lose the last few un-shipped writes → for strict needs use **sync repl**.
- **Alternative stacks (source offers):**
  - **Serverless:** API Gateway + Lambda (`LeaderboardUpdateScore` / `FetchTop10` /
    `FetchPlayerRank`) + Redis + MySQL. Auto-scales; good greenfield-on-AWS.
  - **DynamoDB (NoSQL) variant:** GSI with PK = `game#{year-month}#p{partition}` and sort
    key = **score**; **write-sharding** (`user_id % N` into the PK) to avoid a hot
    partition for the current month; **scatter-gather** across the N partitions + merge
    for top-K (same limitation as hash partition — no clean single-user global rank).
- **Multi-region:** less central than Yelp — a global leaderboard is one logical ranking;
  usually **centralize the sorted set, cache reads regionally.**

---

## 9. "What Changes If Requirements Were Different" (interview branches)

| If the requirement becomes… | What changes |
|---|---|
| **Strict / real-time consistency** on the leaderboard | Two-write consistency becomes real → either **collapse to one authoritative store** (Redis+AOF as truth, removing the second write), or **transactional outbox + CDC** (atomic MySQL write + outbox row, CDC applies to Redis with retries — no lost updates, no 2PC blocking), or (rarely) **2PC**. Reads: **sync replication / quorum** so replicas stay safe, or primary-only. Writes go **synchronous**. Failover uses **sync replication** (no lost writes). Every step trades latency/scalability — pay only when stale data is harmful. |
| **Exact rank at 500M scale** required | Can't relax to percentiles → **fixed partition** (complex writes) OR move toward **periodic global aggregation** of per-shard data (leaderboard has outgrown "one live-sorted structure" — drifts toward the YouTube Top-K machinery). |
| **Fan-out** to analytics / push-notif / other consumers | Insert **Kafka** between game service and consumers; publish once, subscribe many. |
| **Huge write bursts** (100× spikes) | Add a **queue** as a shock absorber so a slow leaderboard write can't back-pressure the game service. |
| **Score can go up *and* down** (not just +1) | Same `ZINCRBY` with negative delta; under fixed partition, downward moves also cross boundaries (more churn) — another point for hash+percentile. |
| **Global (not monthly) all-time board that never resets** | Set grows unbounded → size pressure sooner; lean on hash+percentile and archive cold data; all-time top-K is stable → aggressive caching. |
| **Nearest-rank / "friends leaderboard"** | Filter to a friend subset → can't use the global sorted set directly; per-user friend sets or client-side ranking of a fetched slice. |

---

## 10. Weak-Areas Reinforced This Session (verify under pressure)
1. **"Fits in RAM" is bottleneck-specific.** Rescues *disk-I/O*, irrelevant to an
   *algorithmic* (O(rank)) bottleneck. Name the bottleneck before reaching for RAM/cache.
2. **Reads don't need locks; the leaderboard's pressure is write-volume + size**, which
   is the sharding fingerprint (not the replica fingerprint).
3. **Don't reach for 2PC / strong consistency by reflex** — check whether the store is a
   rebuildable derived view and whether the SLA is forgiving *first*.
4. **Consistency tradeoff direction:** more writes → sync-repl/consensus costs *more*
   (not less). Strict consistency ≠ primary-only reads.
5. **Shard along the query axis.** Sharding by an unrelated axis (hash of id) forces
   scatter-gather and breaks global-order queries (rank).

---

## 11. Cross-Area Links
| Concept | Area | Connection |
|---|---|---|
| Redis sorted set internals, Redis Cluster hash-slots (CRC16 % 16384) | 15 (NoSQL/KV/Cache) | the core structure + hash partition |
| Skip list, order-statistic tree, percentile approximation | 27 (Data Structures for Big Data) | how rank is O(log n); approx rank |
| Kafka fan-out | 14 (Message Queue) | only if multi-consumer |
| CDC (transactional outbox → Redis) | 26 (Change Data Capture) | strict-consistency sync path |
| Scaling Reads (replicas, buffer pool, hydration cache) | 24 | read path |
| Scaling Writes (sharding, batching) | 25 | 250K writes/sec |
| Dealing with Contention (write ordering, no-2PC) | 23 | two-store consistency |
| **Yelp** (buffer pool, coordinate-key cache, scatter-gather, next-day SLA) | 18 | recurring contrasts throughout |
| **Tinder** (source-of-truth split, consistency posture, CDC) | 18 | two-store reasoning |
