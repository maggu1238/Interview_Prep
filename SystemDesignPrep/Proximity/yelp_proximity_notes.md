# Part 2 — Yelp / Proximity Service: Full Design Notes (Expanded)

---

## 1. Requirements

### Functional Requirements
- **Search nearby:** Return all businesses near a user's (lat, long) within a given radius.
- **CRUD businesses:** Business owners can add, delete, or update a business. Updates take effect **next day** (not real-time). This single relaxation drives most of the scaling strategy.
- **View business detail:** Customers can tap a result to see full info (hours, reviews, photos).

### Non-Functional Requirements
- **Low latency:** Sub-second search results.
- **High availability:** Handle mealtimes, dense urban peaks.
- **Read-heavy:** This is THE design-shaping fact. Reads dominate writes by ~100:1.
- **Privacy:** Location is sensitive (GDPR, CCPA). Not core to architecture but worth mentioning.

### Back-of-Envelope Estimation

**Read QPS:**
```
100M DAU × 5 searches/day = 500M searches/day
500M / 10⁵ seconds/day ≈ 5,000 QPS
```

**Write QPS:**
```
200M businesses × ~10 edits/year = 2B writes/year
2B / 3×10⁷ seconds/year ≈ ~60 writes/sec
```

**Read:write ratio ≈ 100:1**

**Geospatial index size:**
```
~200M rows × ~20 bytes/row (geohash ~8 bytes + business_id ~8 bytes + overhead)
≈ ~4 GB
```
This number is critical — it means the entire spatial index fits on one machine.

**Quadtree memory (for comparison):**
```
Leaf nodes: 200M businesses ÷ 100 per leaf = 2M leaves × 832 bytes = ~1.66 GB
Internal nodes: ~0.67M × 64 bytes = ~0.04 GB
Total ≈ ~1.7 GB
```
Same conclusion: fits on one machine, single-digit GB.

---

## 2. High-Level Architecture

### The Service Split: LBS + Business Service

The system is split into two independent services behind a shared API gateway and load balancer.

**Location-Based Service (LBS)** — handles all reads (`GET /v1/search/nearby`).
**Business Service** — handles all writes (`POST/PUT/DELETE /v1/businesses`).

**Three reasons for the split (not just "it's read-heavy"):**

**Reason 1 — The LBS is stateless and read-only, which makes it trivially scalable.**
"Stateless" means the server holds zero memory of past requests. Each search request carries everything needed (lat, long, radius, filters). The LBS queries the database, builds the response, and forgets the request ever happened. This means:
- **Any box can serve any request** — the load balancer routes freely.
- **Adding capacity = booting a clone** — no data migration, no coordination.
- **Failure is free** — a box dies, LB routes around it, no data lost.

Contrast with a *stateful* server (e.g., one holding an in-memory quadtree): you can't freely reroute, cloning requires rebuilding state (minutes), and a dead box may lose unique data.

**Reason 2 — QPS asymmetry.** 5,000 reads/sec vs 60 writes/sec. If coupled in one service, scaling for reads means spinning up N boxes that all carry the write code, write connections, and write-path complexity — even though writes are 60/sec. Wasteful.

**Reason 3 — Independent scaling and failure isolation.** A read spike (everyone opens Yelp at lunchtime) can't knock over the write path. Each service scales on its own signal: LBS scales on search QPS (add stateless instances); Business service stays small because writes are tiny.

⚠️ **What I said wrong:** Described the split vaguely as "reads are more than writes." The *real* arguments are the stateless property enabling free horizontal scaling, and failure isolation.

### The Full Request Path (Top to Bottom)

```
📱 Mobile Client
    ↓
CDN / Edge Cache (geohash-keyed, 30s TTL — only activates on viral spikes)
    ↓
API Gateway + Load Balancer (auth, rate limiting, validation, routing)
    ↙ reads              writes ↘
LBS Cluster              Business Service
(stateless × N)          (stateless, small)
    ↓                        ↓
Read Replicas            Primary DB
(full index each)        (single writer)
```

The API gateway handles **cross-cutting concerns**: authentication (is this a valid user?), rate limiting (is this user spamming?), request validation (are lat/long within legal ranges?). The load balancer picks which instance handles the request.

⚠️ **What I initially missed:** Forgot to name load balancer and API gateway as the first hops. Always mention them — it signals you think about production systems, not just algorithms.

---

## 3. Data Model — Deep Dive

### Two Tables

The database has two core tables: the **business table** (rich metadata) and the **geospatial_index table** (the spatial lookup).

### Business Table

```sql
CREATE TABLE business (
    business_id   BIGINT PRIMARY KEY,
    name          VARCHAR(255) NOT NULL,
    category      VARCHAR(100),
    lat           DECIMAL(10, 7) NOT NULL,
    long          DECIMAL(10, 7) NOT NULL,
    rating        DECIMAL(2, 1),
    address       TEXT,
    city          VARCHAR(100),
    state         VARCHAR(50),
    country       VARCHAR(50),
    is_open       BOOLEAN DEFAULT true,
    thumbnail_url TEXT,
    created_at    TIMESTAMP,
    updated_at    TIMESTAMP
);
```

The business table stores everything needed for both the search result list (name, rating, thumbnail, category) and the detail page. The `lat` and `long` are kept here for the **post-filter Haversine distance calculation** after the spatial index narrows candidates.

**Scaling the business table:** With richer rows and more data, the business table is a candidate for **sharding by business_id** if it grows too large for one machine. This is standard hash-based sharding — evenly distributed, operationally simple.

### Geospatial Index Table — The Schema Decision

This table exists solely for fast spatial lookups. Two design options:

**Option A — One row per geohash (JSON array):**
```
| geohash | list_of_business_ids        |
|---------|-----------------------------|
| 9q8zn   | [101, 203, 347, 512, ...]   |
| 9q8zm   | [88, 142, 999, ...]         |
```

**Option B — One row per (geohash, business_id) pair:**
```
| geohash | business_id |
|---------|-------------|
| 9q8zn   | 101         |
| 9q8zn   | 203         |
| 9q8zn   | 347         |
| 9q8zm   | 88          |
| 9q8zm   | 142         |
```

### Why Option B Wins — The Read-Modify-Write Problem (Deep Dive)

Option A looks simpler (fewer rows), but it creates a dangerous write pattern. To **add** a new business to cell `9q8zn`:

```
Step 1: READ the row   →  get [101, 203, 347]
Step 2: Parse the JSON array in the application
Step 3: Append the new ID   →  [101, 203, 347, 500]
Step 4: WRITE the entire updated array back to the row
```

This is a **read-modify-write cycle**. Now picture two business owners in the same Manhattan cell adding their restaurants at the exact same instant:

```
Owner A: READ [101, 203, 347]  →  appends 500  →  WRITE [101, 203, 347, 500]
Owner B: READ [101, 203, 347]  →  appends 600  →  WRITE [101, 203, 347, 600]
```

Both read the **same** original array (before either writes). Owner A writes first — row becomes `[..., 500]`. Owner B writes second — row becomes `[..., 600]`, **overwriting A's addition**. Business 500 silently vanishes. This is the **lost update problem**.

To prevent it, you must **lock the entire row** during the read-modify-write. But in a dense Manhattan cell, that single row holds 15,000 businesses. Every add, update, or delete contends for the **same lock on the same row**. Operations serialize — one waits for the other. Worse in dense areas.

**Option B eliminates all of this:**
- **Add:** `INSERT INTO geospatial_index (geohash, business_id) VALUES ('9q8zn', 500)` — a brand new row. No existing row touched. No lock on anyone else's data.
- **Remove:** `DELETE FROM geospatial_index WHERE geohash = '9q8zn' AND business_id = 500` — deletes exactly one row. Nobody else affected.
- **Concurrent writes:** Owner A and Owner B both INSERT their own independent rows simultaneously. Zero contention.

**The compound key `(geohash, business_id)` gives each business its own slot.** No read-modify-write, no JSON parsing, no row-level lock contention.

⚠️ **This is a reusable pattern (Area 23 — Dealing with Contention):** Whenever multiple writers update the same row/document, ask whether you can decompose into independent rows. Same pattern appears in flash sales, booking systems, counters.

### Indexes on the Tables

**On geospatial_index:**
```sql
-- Primary/composite index on (geohash, business_id)
-- This is the main spatial lookup index
CREATE INDEX idx_geo ON geospatial_index (geohash, business_id);
```

**On business (for density taming):**
```sql
-- Compound index for when spatial + category filter work together
CREATE INDEX idx_geo_category ON business (category, rating);
-- Or better yet, if the join pattern is predictable:
-- A compound index that lets the DB answer "sushi in this geohash cell" from the index alone
```

The compound index is the key to solving the **density bomb** — discussed in pressure tests below.

---

## 4. Database Layer — Deep Dive

### Primary + Read Replicas (NOT Sharded)

Architecture:
```
                    ┌─── Read Replica 1 (AZ-1) ─── full index in buffer pool
                    │
Primary (AZ-1) ────┼─── Read Replica 2 (AZ-2) ─── full index in buffer pool
                    │
                    └─── Read Replica N (AZ-3) ─── full index in buffer pool
```

**Why replicas, not sharding:**
- **Sharding exists to solve a size problem** — when data can't fit on one machine. The geo-index is ~4 GB. It fits trivially.
- **Our problem is read volume** (5K QPS), not data size.
- **Each replica holds the complete index** → a 9-cell geohash query hits ONE box → no scatter-gather.
- **Sharding would create problems we don't have:** a query near a shard boundary spans multiple shards → scatter-gather → higher latency + coordination. For zero benefit.

**One-liner:** *"Sharding solves size; replicas solve read volume. The index is only 4 GB — I don't have a size problem."*

### The Buffer Pool — Why The DB Already Serves From RAM (Deep Dive)

This is about how databases *actually* serve reads, and it undercuts the case for an external cache.

Every real database (Postgres, MySQL/InnoDB) keeps a large chunk of RAM called the **buffer pool** (also called page cache). When the database reads a page of data from disk for the first time, it **keeps that page in the buffer pool**. The next read of the same page comes **from RAM, not disk**. Disk is only hit on first access or when the buffer pool is too small to hold everything (pages get evicted).

```
                    ┌──────────────────────────────┐
                    │      Buffer Pool (RAM)        │
                    │  ┌────────────────────────┐   │
  Query arrives → → │  │ geo-index pages (4 GB) │   │ → Response (from RAM)
                    │  │ business pages (hot)    │   │
                    │  └────────────────────────┘   │
                    └──────────────────────────────┘
                              ↑ (first load only)
                    ┌──────────────────────────────┐
                    │       Disk (durable copy)     │
                    └──────────────────────────────┘
```

The geo-index is ~4 GB. A DB server has 32–128 GB of RAM for the buffer pool. So the **entire geo-index lives permanently in the buffer pool** after a brief warm-up. Every query is answered from RAM. Disk is essentially never in the read path.

**"Stored on disk" and "served from memory" are both true at the same time.** The disk is the filing cabinet (durability); the buffer pool is the papers spread on your desk (speed). If everything you ever need fits on the desk, you never walk to the cabinet.

⚠️ **What I got wrong:** I assumed "database = disk = slow" and thought a Redis cache would obviously help. But if the DB is already serving from RAM (because the data fits in the buffer pool), Redis replaces one memory read with another — marginal gain for significant complexity.

### Write-Ahead Log (WAL) and Replication Mechanics (Deep Dive)

When a write happens on the primary:

```
1. Client sends INSERT to primary
2. Primary writes the change to the WAL (sequential append-only log on disk)
   WAL entry: "inserted row (geohash='dr5ruj', business_id=12345) into geospatial_index"
3. Primary applies the change to the actual table/indexes
4. Primary returns success to the client
5. ASYNCHRONOUSLY: WAL entry streams to each replica via persistent connection
6. Each replica REPLAYS the WAL entry against its own copy of the data
```

**Key points:**
- The WAL is the **durability guarantee** — if the primary crashes after step 2, the WAL survives on disk and gets replayed on recovery.
- Replication is **built into the database engine** — no external Kafka, no separate message queue. You configure "this server is a replica of that primary" and the DB handles everything.
- Replication lag is typically **sub-second** in normal operation.
- Under the **next-day SLA**, even minutes of lag would be fine (it never gets that bad in practice).

⚠️ **What I got wrong:** I imagined needing a separate streaming/messaging system (like Kafka or CDC) for replication. Database replication is WAL streaming — no external infrastructure needed. CDC (Change Data Capture) is for piping changes into a *different system* (e.g., Postgres → Elasticsearch), not for primary→replica propagation.

### Eventual Consistency — Justified by the SLA

The next-day SLA means:
- Async replication lag (sub-second to seconds) is trivially within tolerance.
- A new business might be invisible on some replicas for a brief window — nobody notices.
- This enables **all the cheap scaling**: async replicas, CDN caching, no write-through complexity.

If the SLA were tightened (e.g., 5 seconds), the core architecture (geohash + async replicas) probably still works — normal replication lag is sub-second. You'd just need monitoring + alerts at ~2 seconds, and tighter CDN TTLs.

---

## 5. Read Path — End-to-End (Detailed)

**Scenario:** A user in Manhattan taps "search nearby sushi."

```
Request: GET /v1/search/nearby?lat=40.7128&long=-74.0060&radius=2000&category=sushi
```

### Step 1: CDN / Edge Cache
If there's a cached response for the same geohash cell + filters (from a recent identical query), return it immediately. Cache miss → forward to backend. TTL = 30 seconds. Only meaningful during viral spikes.

### Step 2: API Gateway
Authenticates the user, checks rate limits, validates that lat/long are within legal ranges, that radius is within allowed bounds.

### Step 3: Load Balancer → LBS Instance
Routes to any available LBS instance (round-robin or least-connections). No sticky sessions — the request is self-contained.

### Step 4: LBS Computes Geohash

```python
# Step 4a: Radius → geohash length (from config mapping)
# 2000m = 2km → geohash length 5 (cell ≈ 4.9km, comfortably covers the circle)
geohash_length = radius_to_precision(radius=2000)  # returns 5

# Step 4b: Compute user's geohash at that length
user_geohash = compute_geohash(lat=40.7128, long=-74.0060, precision=5)  # returns 'dr5ru'

# Step 4c: Compute 8 neighbours (constant-time bit math)
neighbours = get_neighbours('dr5ru')  # returns ['dr5rv', 'dr5rg', 'dr5rs', ...]
all_cells = [user_geohash] + neighbours  # 9 cells total
```

### Step 5: Single Query to a Read Replica

The LBS fires **one query with a JOIN** to a read replica (not two separate queries):

```sql
SELECT b.business_id, b.name, b.lat, b.long, b.rating, b.thumbnail_url, b.address
FROM geospatial_index g
JOIN business b ON g.business_id = b.business_id
WHERE g.geohash IN ('dr5ru', 'dr5rv', 'dr5rg', 'dr5rs', 'dr5re', 'dr5rd', 'dr5rf', 'dr5rt', 'dr5rk')
  AND b.category = 'sushi'           -- business-logic filter (tames density)
  AND b.is_open = true               -- another business-logic filter
ORDER BY haversine(b.lat, b.long, 40.7128, -74.0060)   -- exact distance, not geohash
LIMIT 20
OFFSET 0;                            -- pagination
```

**Why this is one query, not two:**
- A single joined query lets the DB engine optimise: it can push the category filter into the index scan (if a compound index exists), avoid materialising intermediate results, and compute distance only on the final candidates.
- Two separate queries (get IDs first, then fetch details) works but adds a round-trip and forces the application to do the join.

**What happens inside the database:**
1. The B-tree index on `geospatial_index.geohash` finds all rows matching the 9 prefixes. This is an index scan — fast.
2. For each matching `business_id`, the JOIN fetches the corresponding business row.
3. The `category = 'sushi'` and `is_open = true` filters prune non-matching rows.
4. `haversine()` computes exact distance for the surviving candidates.
5. Results are sorted by distance and the top 20 returned.
6. **All of this happens in the buffer pool** — the geo-index pages and frequently-accessed business pages are in RAM.

### Step 6: Response Assembly

```json
{
  "total": 342,
  "businesses": [
    {
      "business_id": 12345,
      "name": "Sushi Nakazawa",
      "rating": 4.8,
      "distance_m": 450,
      "address": "23 Commerce St",
      "thumbnail_url": "https://cdn.yelp.com/...",
      "is_open": true
    },
    ... // 19 more
  ],
  "next_cursor": "eyJvZmZzZXQiOjIwfQ=="
}
```

The response includes only the fields needed for the **list view** (not the full business profile — that's a separate `GET /v1/businesses/{id}` call). The pagination cursor encodes state for the next page (offset or last-seen distance).

⚠️ **Things I initially missed:**
- Specifying "read replica" not just "database" — shows the architecture is active.
- The single joined query (I described two separate queries).
- Pagination with LIMIT + cursor.
- Naming the load balancer and API gateway as the first hops.

---

## 6. Write Path — End-to-End (Detailed)

**Scenario:** A restaurant owner registers "Tokyo Bites" on the platform.

```
Request: POST /v1/businesses
{
  "name": "Tokyo Bites",
  "category": "sushi",
  "lat": 40.7130,
  "long": -74.0055,
  "address": "456 W Broadway, Manhattan",
  ...
}
```

### Step 1: API Gateway
Authenticates the business owner, validates the input (lat/long within range, required fields present).

### Step 2: Load Balancer → Business Service Instance
Routes to any available instance. **No sticky sessions** — the request body contains everything. If it fails and the client retries, any instance can handle it.

⚠️ **What I said wrong:** I suggested sticky sessions (routing retries to the same instance). Unnecessary because the Business Service is stateless — the request is self-contained.

### Step 3: Business Service Processing

```python
# 3a: Validate input (business logic checks)
validate(request)

# 3b: Compute geohash at finest useful precision
geohash = compute_geohash(lat=40.7130, long=-74.0055, precision=6)  # returns 'dr5ruj'

# 3c: Generate business_id
business_id = generate_unique_id()  # e.g., Snowflake ID
```

### Step 4: Transaction on the Primary

```sql
BEGIN;

-- Insert into business table (all metadata)
INSERT INTO business (business_id, name, category, lat, long, rating, address, is_open, created_at)
VALUES (12345, 'Tokyo Bites', 'sushi', 40.7130, -74.0055, NULL, '456 W Broadway', true, NOW());

-- Insert into geospatial_index table (spatial lookup entry)
INSERT INTO geospatial_index (geohash, business_id)
VALUES ('dr5ruj', 12345);

COMMIT;
```

**Why a TRANSACTION wraps both inserts:**
- **Atomicity:** Both succeed or neither does.
- Without a transaction, you could end up with:
  - A business in the business table but **no geohash entry** → invisible to search (orphaned metadata).
  - A geohash entry pointing to a **nonexistent business** → search returns a ghost.
- The transaction guarantees consistency between the two tables.

⚠️ **What I said wrong:** Used "UPDATE" instead of "INSERT" for a new business. Also didn't mention the transaction wrapper — it's essential for multi-table writes.

### Step 5: WAL Propagation to Replicas

```
Primary:
  1. Writes both INSERTs to the WAL (sequential append)
  2. Applies changes to tables/indexes
  3. Returns 200 OK to the Business Service
  
  (Asynchronously, in the background:)
  4. WAL entries stream to all read replicas
  5. Each replica replays the entries against its local copy
  6. Within sub-second, "Tokyo Bites" is visible to search on all replicas
```

**No separate rebuild, no CDC pipeline, no notification system.** Geohash is just a DB column — the `INSERT` is instantly part of the B-tree index on the primary, and WAL streaming propagates it to replicas automatically. This is the operational simplicity advantage of geohash over quadtree.

### Step 6: Return 200 OK

The Business Service returns success. The business owner sees a confirmation.

### Contrast: What This Would Look Like With a Quadtree

If we'd chosen a quadtree instead of geohash:
1. The DB inserts would be the same (raw business rows).
2. But the quadtree is a **separate in-memory structure** on each LBS server.
3. Those LBS servers don't know about the new business until someone tells them.
4. You'd need either:
   - A **nightly batch rebuild** (next-day SLA only) — every LBS server re-reads all rows and reconstructs the tree from scratch. Takes minutes. Stale until then.
   - An **incremental update** — notify each LBS server via pub/sub or CDC, then each server traverses its in-memory tree, inserts the new point, potentially splits/merges nodes with locking.
5. Much more operational complexity, more failure modes, more moving parts.

**This is why geohash wins for this system.** The spatial index is the database — writes propagate automatically via replication.

---

## 7. Caching Strategy — Deep Dive

### Default Position: No Cache

**Why not cache?**
The standard argument for caching is: "DB reads are slow (disk), cache reads are fast (RAM), so put a cache in front." But here:
- The geo-index is ~4 GB → fits entirely in the buffer pool → DB reads are **already from RAM**.
- A Redis cache in front replaces "read from DB's RAM" with "read from Redis's RAM" — one memory read for another.
- You gain marginal latency improvement while adding: a new component, cache-invalidation logic, a second data copy that can go stale, and operational complexity.
- **The bottleneck Redis is built to remove (disk I/O) doesn't exist here.**

**The coordinate-key problem (additional ammunition against caching):**
If you key the cache on raw `(latitude, longitude)`, two users standing **3 meters apart** send:
```
User A: (40.712776, -74.005974)
User B: (40.712810, -74.005981)
```
Different floats → different cache keys → **cache miss** for both, even though they want identical results. Raw coordinates are continuous — the key space is effectively infinite. Hit rate ≈ zero.

**Fix:** Key on the **geohash** of the location (snap coordinates to a cell). Everyone in the same cell shares one key. But this requires computing the geohash anyway, and the cache still adds little because the DB is already in-memory.

### Exception: Viral Hot-Spots

**When 500K users search the same area simultaneously** (food blogger goes viral), the problem isn't disk I/O or locking — it's **raw query volume**. Each query is cheap individually, but 500K of them exhaust CPU and connections on the replicas.

A cache now earns its keep — not by replacing slow reads with fast reads, but by **replacing 500,000 identical DB queries with one DB query and 499,999 cache hits.**

**Layered defence:**

```
Layer 1: CDN / Edge Cache
  - Geohash-keyed, 30s TTL
  - Absorbs duplicates before they reach the backend
  - Cheapest, most effective for viral spikes

Layer 2: Redis (application-level cache)
  - Same geohash key, catches CDN misses
  - Different filter combinations still hit here

Layer 3: Auto-scale read replicas
  - For residual traffic that reaches the DB
  - Scale on CPU/connection metrics

Layer 4: Rate limiting (API Gateway)
  - Throttle per-IP or per-user if the spike looks abusive (bot scraping)
```

⚠️ **Critical mistake I made:** When asked about this viral hot-spot, I said "contention" and "serialise reads sequentially." **Reads don't contend with each other** — they don't take locks (in any normal isolation level). Ten users reading the same row simultaneously is fine. The problem is raw volume, not locking. Serialising reads would *create* a bottleneck that doesn't naturally exist. The fix is caching to absorb volume, not queuing.

**The meta-lesson:** Caching decisions change based on access patterns:

| Scenario | Cache worth it? | Why |
|---|---|---|
| Normal traffic (spread across many locations) | **No** | Queries rarely repeat; buffer pool already fast |
| Viral hot-spot (everyone searching same area) | **Yes** | Thousands of identical queries; cache absorbs volume |

---

## 8. Scaling & Pressure-Test Scenarios

### Scenario 1: Replication Ceiling (500K QPS spike)

**What breaks:** Not the read side — add replicas. The **primary's fan-out.** Each write generates a WAL entry shipped to every replica. With 100+ replicas: primary's network bandwidth consumed, 100+ persistent replication connections draining CPU/memory, replication lag spikes. Practical ceiling: ~50-100 replicas per primary.

**Fixes (in order of cheapness):**
1. **Vertical scaling on primary** — faster NIC, more RAM. Pushes ceiling from ~100 to several hundred.
2. **Cascading replicas:** Primary → 5 intermediates → each fans out to 20 leaves = 100 total. Primary only maintains 5 streams.
3. **CDN/edge cache** to absorb reads before they need replicas (fewer replicas needed → less fan-out).

⚠️ **What I said wrong:** Suggested sharding the database (wrong lever — we don't have a size problem, and sharding introduces scatter-gather). Also suggested CDC for propagation — that's for piping changes to *different systems*, not for primary→replica replication which is built-in.

### Scenario 2: Scatter-Gather Trap

**Question:** "Your geo-index is sharded. A 9-cell query spans multiple shards. How do you avoid scatter-gather?"

**Answer: Push back on the premise.** We chose replicas deliberately. Each replica has the complete index. A 9-cell query always hits one machine. The best way to avoid scatter-gather is to not create the conditions for it.

**Why this is a strong move in an interview:** It shows your design decisions were intentional, not accidental. When an interviewer adds a premise, check it against your earlier choices. If it contradicts something you deliberately chose, say so and say why.

**When you WOULD accept the premise:** If the data grew to hundreds of GB (billions of businesses with rich metadata), sharding becomes unavoidable. Fix: **geo-aware sharding** — shard by geohash prefix so nearby cells land on the same shard.

### Scenario 3: SLA Tightening (next-day → 5 seconds)

**What breaks:**
1. **BIGGEST casualty:** If using quadtree, the **nightly rebuild strategy is dead.** A business added at 2pm is invisible until the overnight rebuild. Under 5-second SLA, you'd need incremental quadtree updates (complex, locking) or **switch to geohash** (writes instantly queryable via INSERT). This is the strongest argument for geohash.
2. **Replication lag:** Normal async replication is sub-second — probably already meets 5s. Add monitoring + alerts at ~2s.
3. **CDN TTL:** Tighten from 30s to ~5s. More traffic hits replicas, so you need more replicas.
4. **Core architecture survives mostly unchanged** with geohash.

### Scenario 4: Density Bomb (15K businesses in one cell)

**What breaks:** A 9-cell query in Manhattan returns ~100K+ candidates. Post-filtering all by Haversine → latency spikes to 2 seconds.

**Fixes (most impactful first):**

1. **Push business-logic filters into the query.** Users almost never want "all 100K restaurants." They want "sushi, open now, 4+ stars." Add `AND category='sushi' AND rating >= 4.0 AND is_open = true` alongside the geohash filter. Kills 90-95% of candidates before distance calculation.

```sql
WHERE g.geohash IN (9 cells)
  AND b.category = 'sushi'      -- spatial index is never the only filter
  AND b.rating >= 4.0
  AND b.is_open = true
```

2. **Compound index** on `(geohash, category)` or similar. The DB seeks to `geohash='9q8zn' AND category='sushi'` in one index lookup — never touches non-sushi rows in the cell.

3. **Increase geohash precision** (smaller cells, wider ring) — marginal improvement, and a wider ring means more lookups.

⚠️ **What I said wrong:** Suggested shrinking the radius ("start from 0.5km"). **Cannot change the user's request** — they asked for 1km. Also missed that business-logic filters are the primary tool for density, not spatial precision.

### Scenario 5: Nearest-K Without Radius

**What breaks:** Geohash needs a radius to determine cell size → geohash length → what to query. No radius → must iteratively expand (drop characters, re-query). Unpredictable latency — fast in dense areas, many re-queries in sparse areas.

**Quadtree handles it naturally:** Tree adapts to density at build time. Rural leaf = huge area, holds everything nearby. Manhattan leaf = tiny, holds ≤ ~100 points. "Find nearest 10" checks a leaf + neighbours — tree guides expansion, not trial-and-error.

⚠️ **What I said wrong:** Suggested caching. Caching can't pre-compute location-dependent results — "nearest 10" changes with every position. The fundamental issue is that geohash requires a search area upfront, and nearest-K doesn't define one.

### Scenario 6: Cross-Border Search (Tijuana/San Diego)

**Fix: Overlap zones.** Replicate businesses within 25km of a regional border into both adjacent regions' databases. Border queries stay single-region — no cross-region fan-out, no latency penalty.

**Why not scatter-gather across regions?** Adds 100-200ms cross-region latency, merge logic, timeout handling. Disproportionate complexity for a rare edge case.

**Interview pattern:** Pragmatic pushback → simple solution → explain why the complex one isn't worth it.

### Scenario 7: Primary Failover (~30 seconds)

**Reads:** Completely unaffected — they hit replicas, which stay alive. Zero search downtime.

**Writes:** Fail for ~30s. ~1,800 writes fail (60/sec × 30s). Business owners see errors, retry after new primary is promoted. Under next-day SLA, invisible.

**Data safety:**
- **Committed writes before crash:** Safe in WAL on disk. Promoted replica replays them. No data loss.
- **In-flight uncommitted transactions:** Rolled back **automatically** by DB crash recovery. Client received error/timeout (not 200 OK), knows to retry.
- **Async replication gap:** A narrow window where the primary committed a write, but the WAL entry hadn't yet shipped to the promoted replica. Those writes (~5-10, seconds' worth) are lost. Under next-day SLA, owners retry. (For a payment system, you'd use **synchronous replication** to close this gap.)

⚠️ **What I said wrong:** Tried to build custom WAL parsing, backfill scripts, and audit tables for recovery. **The database handles all of this automatically.** Don't reinvent crash recovery, WAL replay, or transaction rollback. The DB engine has been doing this for decades.

### Scenario 8: Viral Hot-Spot (500K users, same area)

Already covered in Caching section above. Key correction: **reads don't contend** — the problem is volume, not locking. Fix is caching (CDN + Redis, geohash-keyed), not serialisation.

---

## 9. Multi-Region Deployment

### Why Regional Clusters
Proximity search is **inherently geo-partitioned** — a Tokyo user only needs Japanese data. Cross-region replication of the full 200M businesses is waste.

### Architecture
```
US-East:    Primary (US businesses) → Replicas × N   (AZ-1, AZ-2, AZ-3)
EU-West:    Primary (EU businesses) → Replicas × N   (AZ-1, AZ-2, AZ-3)
AP-NE:      Primary (JP/KR businesses) → Replicas × N (AZ-1, AZ-2, AZ-3)
```

Each region is self-contained: reads and writes stay local. A failure in one region doesn't affect others.

### Within Each Region: Availability Zones
Spread primary and replicas across 2-3 AZs. If AZ-1 goes down, primary fails over to AZ-2, reads continue from AZ-2 and AZ-3.

### Edge Cases
- **Traveling users:** DNS/anycast routes to nearest region by user's *current* location. Tokyo user visiting NYC hits US-East.
- **Global chains:** Each physical location is a separate DB entry in its region. No "global record."
- **Border zones:** Overlap zones (25km buffer replicated to adjacent region).

---

## 10. Quick-Reference: Key Decisions

| Decision | Choice | One-Sentence Why |
|---|---|---|
| Spatial index | Geohash | Just a DB column — inherits replication, recovery, writes instantly queryable |
| Schema | Option B (1 row per pair) | No read-modify-write → no lock contention on dense cells |
| Read scaling | Replicas (not sharding) | Index ~4 GB fits on one box; no scatter-gather |
| Consistency | Eventual (async) | Next-day SLA tolerates sub-second lag |
| Caching | On-demand (hot-spots only) | Buffer pool already in RAM; cache only absorbs volume spikes |
| Service split | LBS + Business | Independent scaling; stateless reads scale freely; failure isolation |
| Multi-region | Regional clusters | Proximity search is geo-partitioned; overlap zones at borders |

---

## 11. Cross-Area Links

| Concept | Area | Connection |
|---|---|---|
| Consistent hashing | 15 (NoSQL/KV) | Nearby Friends pub/sub server ring |
| Scaling Reads | 24 | Yelp's entire read strategy (replicas, buffer pool, stateless LBS) |
| Scaling Writes | 25 | Contrast with Strava, Tinder swipes |
| Dealing with Contention | 23 | Schema Option A vs B; read-modify-write pattern |
| Rate Limiter / API Gateway | 1, 28 | Gateway rate limiting against abuse |
| CDC | 26 | NOT for DB replication (that's WAL); CDC is for syncing to different systems |
| Real-time Updates | 22 | Yelp is NOT real-time; contrast with Nearby Friends |
| Data Structures for Big Data | 27 | Bloom filters (Tinder), probabilistic structures |
