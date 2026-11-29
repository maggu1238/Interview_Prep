# Gaming Leaderboard — Detailed Discussion (seed-into-context for deep dives)

**Area 7 (Top-K / Leaderboard / Ranking) · Source: Alex Xu V2 Ch10**

Purpose: a full narrative of the reasoning chain (including the wrong turns and their
corrections and the intuition-scaffolding), dense enough that re-pasting restores the whole
mental model. Companion to the concise `gaming_leaderboard_design_notes.md`. Deep-dive
queue + pressure-test areas at the end.

---

## 0. Identity of the problem

"Keep a set of users sorted by score; answer top-K + a specific user's rank in real time."
At its core: a **Redis sorted set recognition problem.** The two things that carry senior
signal: (a) *why* a relational DB can't do rank cheaply (order-statistics gap), and (b)
*how* you shard a sorted set once it outgrows one node (fixed-by-score vs hash-by-id).

---

## 1. Requirements (bring these — don't assume they're remembered)

**Scenario:** online mobile game; win a match → +1 point to your total for the current
period. Score is **server-authoritative**.

**FR:** (1) top 10, (2) a specific user's rank, (3) bonus: 4 players above + below a user.
**NFR:** (1) real-time-ish score reflection, (2) general scalability/availability/reliability.

**Clarifications that shaped it:**
- **Monthly reset** — new leaderboard each month, everyone effectively starts at 0; past
  months **archived** (not deleted). Reset defines the *scope* of the ranked set; real-time
  defines *how fast* a win shows up within that scope — NOT in tension.
- **Rolling vs fixed month boundary** — source doesn't say → product decision, **same
  mechanism either way**: key each period by a named bucket (`leaderboard_2026_09`); the
  boundary rule only changes *which key you compute*. Propose **fixed calendar month, UTC
  midnight on the 1st** (shared/comparable competition; a per-user rolling window ranks
  people over different spans = apples-to-oranges). Senior move: resolve the ambiguity,
  state the assumption, move on.

**Back-of-envelope:**
```
5M DAU / 100k s ≈ 50 users/sec × 5 (evening peak) ≈ 250 users/sec peak
× 10 matches/user → avg write QPS ≈ 500, peak ≈ 2,500
Reads (fetch leaderboard/rank): LOW.
Storage (MAU, worst case all scored): 25M × 26 B ≈ 650 MB → ONE node (×2 overhead → 1.3 GB, still one)
@500M DAU: ~65 GB, ~250K writes/sec → must shard.
```
Note: use **MAU** for storage (accumulates over the month), and sanity-check "it fits"
survives a **2× overhead fudge**.

---

## 2. Why relational fails (the reasoning chain)

Naive table `leaderboard(user_id, score)`; win = `UPDATE ... SET score = score + 1`.

- **Update** ✅ cheap (but every `score` index adds write cost).
- **Top 10** ✅ cheap — B-tree index on score, walk the tail → **O(k)**. Fast *because of
  the index*, not because read-QPS is low (separate axes — don't conflate).
- **Rank** ❌ BREAKS — must count how many scores are higher:
  `SELECT COUNT(*) WHERE score > my_score` → **O(rank)**, proportional to how far down you
  are. And **most of 25M are mid/bottom pack** → the *typical* rank query is the *expensive*
  case. Over millions of rows: **tens of seconds** (source) → dead for real-time. The
  **±4 bonus inherits this** (must find position first).

**Why the score index does NOT rescue rank (the subtle part):** a plain B-tree gives sorted
*order* but not *positions*. Binary-searching down the tree tells you "go left/right" at each
branch but **not how many entries live down the branch you skipped** → you find *where* you
are in O(log n) but still must walk-and-count to know *how many* are above.

**The missing property — order-statistics:** the index needs each internal node to store its
**subtree size** (an *order-statistic tree*). Then descending toward your score, every time
you branch past a higher subtree you **add its stored size** to a running count instead of
visiting it → rank in **O(log n)**. Relational engines don't expose this.

**Intuition derived in-session:** "we want binary search over the sorted list to turn O(rank)
into O(log n)" — correct shape; the missing piece is the *subtree-size counts* that let you
sum-instead-of-walk.

### The Yelp contrast — the weak-area to nail cold
> **"Fits in RAM" only rescues a DISK-I/O bottleneck.** At Yelp the bottleneck WAS disk →
> buffer pool served B-tree pages from RAM → solved. Here the bottleneck is the
> **ALGORITHM**: rank is O(rank); caching pages makes each step faster **without making a
> linear count logarithmic**. Same fact, opposite relevance — because the bottleneck differs.
> The buffer pool can only cache whatever structure the engine already built (a plain
> B-tree); it can't invent order-statistics.
Interview-ready one-liner: *"Fits in RAM rescued Yelp because its bottleneck was disk I/O;
it's irrelevant here because the bottleneck is the algorithm — caching a linear count doesn't
make it logarithmic."* The one word to burn in: **bottleneck.**

---

## 3. The answer: Redis sorted set (ZSET)

Shopping list = sorted by score, O(log n) insert/update, O(log n) rank, O(log n + m)
range-by-position, in memory → **the literal spec of a Redis sorted set.**

**Internals (say them — the name alone isn't worth points):**
```
ZSET = HASH TABLE + SKIP LIST
  Hash table: member → score       O(1) score lookup (needed before rank/update)
  Skip list:  members ordered by score, links carry a SPAN (how many nodes each jump skips)
    → express lanes give O(log n) search (binary-search-over-linked-list)
    → SPAN = the order-statistic trick: sum spans while descending → rank in O(log n)
```

**Commands:**
```
WRITE: ZINCRBY leaderboard_2026_09 1 user_9                    # +1, O(log n)
READ:  ZREVRANGE leaderboard_2026_09 0 9 WITHSCORES           # top 10, O(log n + 10)
       ZREVRANK  leaderboard_2026_09 user_9  (+1)             # rank, O(log n)
       ZSCORE    leaderboard_2026_09 user_9                   # their score
       ±4: ZREVRANK → pos, then ZREVRANGE pos-4 pos+4 WITHSCORES
```
(`ZRANGE ... REV` is the modern form; `ZCARD` = set size in O(1), used in sharded rank.)

**Requirement → op:** top 10 = jump to top + walk 10; rank = sum spans descending; ±4 =
find position + walk both directions.

---

## 4. Architecture — two stores

```
Client ──win──► Game Service (TRUSTED, adjudicates) ──write──► Leaderboard Service
                                                               ├─► Redis (ZSET, per-month key, DERIVED VIEW)
                                                               └─► MySQL (users+points+history, SOURCE OF TRUTH)
Client ──get top10 / my rank──► Leaderboard Service ──read──► Redis (+ hydrate from MySQL/cache)
```

**Source of truth = MySQL** (durable, rich: names/avatars/history/archived months/raw wins).
**Redis = derived fast index** (only (score, user_id) for the current period, rebuildable).

**The doubt resolved in-session** ("if Redis can die and rebuild from MySQL, but MySQL can
die too, why two stores?"):
- Redis isn't kept alive by *MySQL rebuild* in normal ops — it's kept alive by
  **replication + failover** (primary + replica, promote on failure in seconds). Rebuild-
  from-MySQL is the **last-resort total-loss** path.
- The two stores aren't backups for each other — **they do different jobs**: one durable/
  rich/queryable record (→ source of truth), one specialized fast index derived from it.
  "One access pattern, one store" (same as Tinder's four stores).
- Durable-Redis-only (AOF as sole store) is *possible* but you lose rich queries/history and
  pay RAM for cold all-time data → why the split exists.

**Write path — no 2PC, ordered writes:**
- Two writes across two systems, no shared transaction manager → **true atomicity needs
  2PC.** Don't use it: Redis is rebuildable + SLA forgiving. 2PC costs latency (2 round-trips/
  write), locking/blocking, a coordinator that blocks participants "in-doubt" if it dies, new
  infra. Pay only when a partial write is *unrecoverable* (money, matches — e.g. Tinder).
- **Write MySQL first, Redis second.** MySQL fails → error, never touch Redis (consistent,
  retry). MySQL ok but Redis fails → points durably recorded, Redis briefly behind → repair
  via retry + reconciliation/rebuild. **Rule: write the unrecoverable store first; let the
  rebuildable one lag.**
- Sync (wait for both) vs async fire-and-forget — latency vs simplicity; both defensible here.

**Security — client untrusted:**
- Auth answers "is this user_9?"; client-authoritative scores answer "can user_9 be trusted
  to report their score?" → **NO, even authenticated.** A legit player can proxy their own
  traffic and rewrite "+1"→"+1M", or run a modded client. Score must come from the trusted
  server that adjudicated the match. **Never trust the client for integrity-bearing values**
  (same as LeetCode: userId from JWT, timestamps server-generated).

**Message queue between game & leaderboard? — NO here:**
- Decision axis: is the update consumed by only the leaderboard, or others? Only leaderboard
  → direct call (a queue is over-engineering). Fan-out (analytics, push-notif, turn-based) →
  Kafka. Second reason (source underplays): absorb write bursts (shock absorber) — not needed
  at 2,500/sec. **This problem: no fan-out, single consumer, 2,500/sec → direct call.** Flip:
  fan-out appears OR bursts big enough to buffer.

---

## 5. Consistency posture (with the corrections made in-session)

- **Forgiving SLA (default):** stale rank self-corrects on next update → unlocks all cheap
  scaling (async replication, read replicas, rebuildable Redis, fire-and-forget writes).
  Relaxed consistency is the enabler (same logic as Yelp next-day SLA).
- **CORRECTION 1 — strict consistency ≠ primary-only reads.** You make **replicas safe to
  read** via **synchronous replication** (primary waits for replica ack) or **consensus/
  quorum (Raft/Paxos)** (write commits when a majority has it). Primary-only reads are the
  *crudest* option; most systems buy stronger replication so replicas keep absorbing reads.
- **CORRECTION 2 — tradeoff direction (fix the inverted intuition):** the **more writes**,
  the **more** sync-repl/consensus *costs* (every write waits on acks). The real axis is
  "how badly do I need consistent reads vs how much write latency can I spend," not raw
  write volume.
- **Flavors:** most "real-time leaderboards" only need **read-your-own-writes** for the
  acting user (route *their* read to primary/sync-repl) — far cheaper than full
  **linearizability**.

---

## 6. Read path — end to end

```
DNS → API Gateway (auth/rate-limit/validate) → LB → Leaderboard Svc
  → parse params + compute CURRENT period key
  → Redis (ZREVRANGE / ZREVRANK+ZSCORE)
  → HYDRATE ids → names/avatars → merge → return
```

**The step people miss — HYDRATION:** Redis returns only ids + scores; the client needs
"DragonSlayer" + avatar. Mandatory second hop: fetch display details from MySQL (or a
user-detail cache). **Batch it** (one `WHERE user_id IN (...)`), and **cache the top-N user
details** (hot, slow-changing). Same as Yelp's `geo_index → business` enrichment.

**Caching:**
- **Top-10 response: cacheable** — small/bounded key space (~one answer), shared across all
  users, changes slowly vs read rate → high hit rate.
- **Per-user rank: NOT cacheable** — 25M distinct answers, each constantly changing → ~0 hit
  rate + instant staleness. Same as Yelp's coordinate-key lesson.
- **Cacheability = key-space size × reuse × rate-of-change — not "importance."**
- Read from a replica (forgiving SLA permits it).

---

## 7. Scaling & sharding (the interesting fork)

**Two independent single-node limits (name both — the senior move):**
1. **Memory (size):** node RAM; at ~65 GB no headroom, and write-heavy Redis needs **~2× RAM**
   for the fork-based RDB snapshot (copy-on-write) → ~130 GB effective.
2. **Throughput (CPU):** Redis is **single-threaded** → ~**100–200K ops/sec/node**. At 250K
   writes/sec you exceed one core **regardless of RAM**.
@500M you breach **both**. Contrast Yelp: read-volume on tiny data → **replicas**. Here:
write-volume + size → **sharding** (replicas don't help — a replica is a full copy and all
writes still funnel through one primary).

**Partitions ≠ nodes (decoupling):** score ranges (logical partitions) and Redis nodes
(physical shards) are not 1:1. Carve the score axis into as many fine ranges as balance
needs; **pack multiple ranges per node** until it's full; add a *node* only on capacity
pressure. Narrowing a range is cheap; adding hardware is not.

**Two ways to shard:**

| | Fixed partition (by score range) | Hash partition (by user_id, Redis Cluster) |
|---|---|---|
| Mechanism | Shard 0=[1–100]… user in shard covering their score | `CRC16(user_id) % 16384`, slots across nodes |
| Distribution | ❌ uneven → hot shard (casuals cluster low); tune boundaries | ✅ even, automatic |
| Score update | ❌ boundary cross = delete old + insert new; needs user→shard lookup | ✅ clean in-place ZINCRBY |
| Top-K | ✅ hit top shard, spill down until K | ❌ scatter-gather all + merge |
| User rank | ✅ local rank + Σ higher-shard sizes (ZCARD O(1)) | ❌ no clean way (global order) |

- **Fixed works** because you **shard along the axis you query (score)** → query knows which
  shard(s) to hit. Cost: distribution mgmt + cross-shard moves on the write path.
- **Hash destroys rank** because rank is a **global-ordering** question but hashing scatters
  by an axis **unrelated to score** → every rank = full scatter-gather. (Same trap as
  sharding Yelp's 9-cell query.) **Rule: shard along your query axis whenever you can.**
- **Top-K spill:** top shard has < K → take all, query next-lower range shard for remainder,
  repeat down.

**The cleaner method — hash writes + approximate rank (usually RIGHT for a game):**
Fixed-partition's write path is ugly (cross-shard moves at 250K/sec). Escape:
1. Shard by hash(user_id) → even load, clean in-place ZINCRBY, no hot shard, no moves.
2. Periodic cron samples the score distribution → **percentile boundaries** (cached tiny table).
3. Rank query = read user's score (ZSCORE, one shard) → look up percentile → "top 10%".
4. Actual top-10 = scatter-gather each shard's top-K (cheap, K small) + cache the merge.
- **Trade: exact rank → approximate rank.** Fine for a game (rank = bragging/motivation;
  off-by-a-few self-corrects). **Forbidden for financial ranking** (exact position drives
  payouts/regulation — irreversible if wrong).
- **Judgment:** fixed-vs-hash isn't "which is better" — it's *"can I relax exact rank?"*
  Relax → hash + percentiles (simple writes). Can't → fixed partition (simple queries,
  complex writes). **The requirement decides.**

---

## 8. Lightly-covered / keep-in-mind

- **Tie-breaking:** Redis hash `user_id → last-win-timestamp`; equal scores → **older
  timestamp ranks higher** (reached it first).
- **Failure recovery:** primary dies → promote replica (seconds). Total loss → rebuild Redis
  from MySQL (replay win records / ZINCRBY per entry). Async-repl failover can lose the last
  few un-shipped writes → sync repl for strict needs.
- **Alt stacks:** serverless (API GW + Lambda + Redis + MySQL); DynamoDB (GSI PK
  `game#{year-month}#p{partition}`, sort key = score, write-sharding + scatter-gather).
- **Multi-region:** less central than Yelp — one logical ranking; centralize the sorted set,
  cache reads regionally.

---

## 9. "What changes if requirements differ" (branches)

| Requirement becomes… | What changes |
|---|---|
| **Strict/real-time consistency** | Two-write consistency becomes real → collapse to one authoritative store (Redis+AOF), OR transactional outbox + CDC (atomic MySQL write + outbox row → CDC applies to Redis, no lost updates, no 2PC blocking), OR (rarely) 2PC. Reads: sync-repl/quorum or primary-only. Writes synchronous. Failover: sync repl. Every step trades latency/scalability. |
| **Exact rank @500M** | Can't relax to percentiles → fixed partition (complex writes) OR periodic global aggregation of per-shard data (outgrown "one live-sorted structure" → drifts toward YouTube Top-K machinery). |
| **Fan-out** to analytics/push/etc | Kafka between game svc & consumers. |
| **100× write bursts** | Queue as shock absorber. |
| **Score up AND down** | ZINCRBY negative delta; under fixed partition downward moves also cross boundaries (more churn) → another point for hash+percentile. |
| **Global all-time board (no reset)** | Set grows unbounded → size pressure sooner; hash+percentile + archive cold data; all-time top-K stable → aggressive caching. |
| **Friends leaderboard** | Filter to a subset → can't use the global sorted set directly; per-user friend sets or client-side ranking of a fetched slice. |

---

## 10. Weak-areas reinforced (verify under pressure)
1. **"Fits in RAM" is bottleneck-specific** — rescues disk-I/O, irrelevant to algorithmic
   (O(rank)) bottleneck. Name the bottleneck before reaching for RAM/cache.
2. **Reads don't need locks; the pressure is write-volume + size** = sharding fingerprint,
   not replica fingerprint.
3. **Don't reflex to 2PC / strong consistency** — check "rebuildable derived view?" +
   "forgiving SLA?" first.
4. **Consistency tradeoff direction:** more writes → sync-repl/consensus costs *more*.
   Strict ≠ primary-only reads.
5. **Shard along the query axis** — sharding by an unrelated axis (hash of id) forces
   scatter-gather and breaks global-order queries (rank).

## 11. Pressure-test areas (to drill later)
- Redis single-thread throughput math + when 2× snapshot RAM bites.
- Fixed-partition hot-shard rebalancing procedure (retune boundaries live without downtime).
- Cross-shard move correctness at 250K/sec (race between delete-old + insert-new).
- Percentile-table staleness — how often to recompute; error bounds.
- Reconciliation job design (find mutual missed writes; idempotent replay).
- Month rollover under load (bucket-key cutover, timezone, spike at the boundary).
- Transactional-outbox + CDC path for the strict-consistency variant.
- DynamoDB variant end-to-end (write-sharding, GSI, scatter-gather cost).

## 12. Cross-area links
15 (Redis internals, Cluster hash-slots) · 27 (skip list, order-statistic tree, percentile) ·
14 (Kafka fan-out, only if multi-consumer) · 26 (CDC for strict-consistency sync) ·
24 (replicas, buffer pool, hydration cache) · 25 (sharding, batching) ·
23 (write ordering, no-2PC contention) · 18 (Yelp + Tinder recurring contrasts) ·
7 (YouTube Top-K — the aggregate-vs-live-sort contrast).
