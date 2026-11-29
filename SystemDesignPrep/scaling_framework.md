# How to Think About Scaling — A Reusable Framework

This framework applies to ANY system design scaling question: "what breaks at 10×?", "we're launching in India", "Black Friday traffic", "what if this goes viral?", etc.

---

## The Anti-Pattern: Don't Do This

❌ Hear "scale by 10×" → immediately jump to "add a cache" or "shard the database" or "deploy to multiple regions."

This is **pattern-matching**, not analysis. It might produce a correct answer by accident, but an interviewer sees you grabbing tools without understanding what's actually broken. The fix might be caching, sharding, OR something else entirely — you can't know until you've identified the bottleneck.

## The Framework: Walk Each Component, Ask Four Questions

### Step 0: Don't think about the system. Think about the components.

A system doesn't "break at 10×." A **specific component** breaks. Your job is to find which one breaks first, why, and what to do about it. Walk through the architecture diagram component by component, top to bottom or data-flow order.

### Question 1: What resource does this component consume?

Every component is bounded by one of five resources:

```
CPU          → computation: query execution, hashing, sorting,
               encryption, serialization, compaction
               
Memory       → data in RAM: caches, in-memory indexes, connection
               state, bloom filters, buffer pools
               
Disk I/O     → reads/writes to persistent storage: database pages,
               WAL/commit logs, SSTables, compaction
               
Network      → bandwidth between components: replication fan-out,
               cross-service API calls, CDC streams, client uploads
               
Connections  → concurrent open sockets: DB connection pools,
               WebSocket connections, replication streams
```

**Identify the primary 1-2 resources for each component.** This tells you what breaks first.

Examples:
- Redis → CPU (single-threaded, all ops on one core)
- Cassandra → Disk I/O + CPU (compaction)
- Elasticsearch → CPU + Memory (query execution + index caching)
- Stateless API service → CPU + Connections (request processing + connection pool to DB)
- Database primary → Network + Connections (replication fan-out to N replicas)

### Question 2: Does the load scale with USERS, DATA, or DENSITY?

This is the most commonly missed question. Three different multipliers behave differently:

**User scaling (linear, usually easy):**
```
2× users → 2× requests → add 2× instances

Examples:
- API gateway: 2× requests, each the same cost → add instances
- Redis swipe checks: 2× swipes, each one HSET+HGET → add nodes
- Cassandra writes: 2× writes/sec → add nodes
```
If every request costs the same regardless of how many users exist, you have user scaling. This is the easiest to handle — horizontal scaling works linearly.

**Data scaling (accumulates over time, sneaky):**
```
Data grows every day even without more users.
Today: 200GB. Next month: 6TB. Next year: 73TB.

Examples:
- Cassandra compaction: more data → more compaction work → CPU/disk pressure
- Bloom filter: more swipes over time → filter fills → false positives rise
- Elasticsearch index: more profiles → larger BKD tree → slower queries
- Database indexes: larger tables → deeper B-trees → slower lookups
```
Data scaling is sneaky because it degrades performance **even without adding users.** A system that handles today's traffic fine might struggle in 6 months on the same traffic because the data grew.

**Density scaling (per-query cost increases, hardest to handle):**
```
Same query, but the WORK PER QUERY increases because more data
is packed into the same logical space.

Example — Elasticsearch geo query:
  Austin (spread out):  10km radius → 50K candidates → filter to 200
  Mumbai (dense):       10km radius → 2M candidates → filter to 200

  Same query structure, same 200 results, but ES does 40× more work.
  
  2.5× more users + 40× more work per query = 100× more total work.
  That's NOT a 2.5× problem — it's a 100× problem for that component.
```

Density scaling is the hardest because **horizontal scaling alone doesn't fix it.** Adding more ES nodes doesn't reduce the per-query cost — each query still scans 2M candidates. You need architectural changes: geo-sharding, pre-computation, query restructuring.

**The test:** Ask yourself, "if I have 2× more users but each request costs the same, is the component fine?" If yes → user scaling (easy). If no → ask whether it's data accumulation or density that increases per-request cost.

### Question 3: Does this component scale horizontally?

```
HORIZONTALLY SCALABLE (add more instances):
  ✓ Stateless services (any box serves any request)
  ✓ Redis Cluster (add nodes, consistent hash redistributes)
  ✓ Cassandra (add nodes, partitions rebalance)
  ✓ Elasticsearch (add shards + replicas)
  ✓ CDN (edge nodes scale independently)
  ✓ Message queues / Kafka (add partitions + consumers)

SINGLE POINT or HARD TO SCALE:
  ✗ Database primary (one writer — can't split writes)
  ✗ CDC pipeline source (one WAL to read from)
  ✗ Cron/batch jobs (coordination gets complex)
  ✗ Anything with fan-out (1 write → N replicas, bounded by the 1)
  ✗ Single-threaded components (Redis node, though cluster helps)
  ✗ Consensus protocols (Paxos/Raft — more nodes = slower, not faster)
```

If a component is horizontally scalable AND the load scales with users (not density), 2.5× usually just means "add 2.5× nodes." **Not interesting — move on to the next component.** The interesting bottlenecks are where:
- The component **doesn't scale linearly** (single point, fan-out)
- The **per-request cost increases** (density/data scaling)
- Horizontal scaling **doesn't reduce per-query work** (ES density problem)

### Question 4: What's the failure mode — gradual or cliff?

**Gradual degradation (latency creeps up):**
```
- ES query latency: 100ms → 300ms → 800ms → 2s as density increases
- Cassandra read latency: increases as compaction falls behind
- Cache hit rate: slowly decreases as working set outgrows cache
- Bloom filter: false positive rate slowly rises as items accumulate

Detection: latency percentiles (p50, p95, p99) creep upward
Response: tune, optimize, or scale before it breaches SLA
```

**Cliff (fine until threshold, then catastrophic):**
```
- Connection pool exhausted → ALL new requests rejected instantly
- Redis OOM → evictions or crash
- Disk full → writes fail
- Thread pool exhausted → requests queue indefinitely
- Bloom filter FP rate crosses usability threshold → users "run out of people"
- Replication lag exceeds consistency window → stale reads, missed matches

Detection: binary — working/not-working
Response: must have headroom and alerts BEFORE the cliff
```

**Why this matters:** Gradual failures give you time to react (add capacity, tune parameters). Cliff failures don't — by the time you notice, the system is down. **Cliff components need more headroom and earlier alerts.**

---

## Putting It Together: The Interview Protocol

When someone says "what breaks at 10×?" or "how would you handle launching in <new market>?":

**Step 1: Don't answer yet.** Say: "Let me walk through each component and identify where the bottlenecks are."

**Step 2: Walk the diagram top-to-bottom.** For each component, mentally run the four questions. Skip components that are obviously fine ("API gateway scales horizontally, not interesting").

**Step 3: Rank the bottlenecks.** Which component breaks FIRST? Which is hardest to fix? Prioritize your discussion:

```
🔴 Critical:  Can't meet NFRs. Needs architectural change.
               (e.g., ES density problem → geo-sharding)
               
🟡 Moderate:  Scales but needs capacity planning / tuning.
               (e.g., Cassandra compaction tuning, cache sizing)
               
🟢 Easy:      Horizontal scaling. Add instances/nodes.
               (e.g., Redis, stateless services, API gateway)
```

**Step 4: For each 🔴 bottleneck, explain:**
1. What resource is exhausted (CPU? Memory? Per-query cost?)
2. Why horizontal scaling alone doesn't fix it
3. What architectural change addresses it
4. What the trade-off of that change is

**Step 5: Mention the 🟡 items briefly** ("Cassandra needs capacity planning and compaction tuning, but it's a standard operational task, not an architectural change").

**Step 6: Skip the 🟢 items** or mention them in one sentence ("Redis, API gateway, and stateless services scale linearly — I'd just add nodes").

---

## Common Scaling Patterns to Recognize

### Pattern: Read volume problem (not size)
**Signal:** Data is small, but QPS is high.
**Fix:** Read replicas (not sharding). Each replica holds the full dataset.
**Example:** Yelp geo-index is 4 GB but serves 5K QPS → replicas.

### Pattern: Write volume problem
**Signal:** Thousands to hundreds of thousands of writes/sec.
**Fix:** Write-optimised database (Cassandra, DynamoDB); partition by a key that distributes evenly.
**Example:** Tinder swipes at 40K/sec → Cassandra with user_pair partition key.

### Pattern: Density problem (per-query cost explosion)
**Signal:** Same query structure, but candidate set grows with geographic/data density.
**Fix:** Pre-computation, geo-sharding, tighter spatial segmentation, push more filters into the index.
**Example:** Tinder feed query in Mumbai → 2M candidates vs 50K in Austin.

### Pattern: Fan-out bottleneck
**Signal:** One write must be sent to N consumers/replicas/subscribers.
**Fix:** Cascading (tree of intermediates), batching, CDN absorption.
**Example:** Yelp primary → 100 replicas → cascading replication.

### Pattern: Data accumulation over time
**Signal:** Performance degrades over months even without more users.
**Fix:** Data retention/archival, compaction tuning, bloom filter resizing, index rebuilds.
**Example:** Cassandra compaction falling behind at 500GB/day; bloom filter FP rate creeping up.

### Pattern: Hot spot
**Signal:** Traffic concentrates on a small subset of keys/partitions/cells.
**Fix:** Key redesign, caching the hot region, rate limiting, sharding the hot partition.
**Example:** Yelp viral food blogger → CDN + geohash-keyed cache.

---

## Quick Reference: Scaling Dimensions Cheat Sheet

| Question to ask | If yes → | If no → |
|---|---|---|
| Does every request cost the same? | User scaling (easy, add nodes) | Density or data scaling (harder) |
| Does the data keep growing? | Data scaling (retention, compaction, resizing) | Static data (just handle the QPS) |
| Does packing more users in one area make queries worse? | Density scaling (architectural change needed) | Pure throughput (horizontal scaling works) |
| Can I add nodes to fix it? | Standard horizontal scaling | Need architectural change (geo-shard, pre-compute, split stores) |
| Does it fail gradually or suddenly? | Gradual → tune and monitor | Cliff → build headroom and early alerts |
