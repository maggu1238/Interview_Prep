# Bitly (URL Shortener) — System Design Revision Notes
 
## 1. Problem Statement
Design a URL shortening service (like Bit.ly) that converts long URLs into short, manageable links and redirects users from the short link back to the original URL. Optional features include custom aliases and expiration dates. Beginner-friendly system design problem — focus is on getting the fundamentals right.
 
---
 
## 2. Functional Requirements
 
**In Scope:**
1. Users can submit a long URL and receive a shortened version.
   - Optionally specify a **custom alias** (e.g., `short.ly/my-custom-alias`).
   - Optionally specify an **expiration date**.
2. Users can access the original URL via the shortened URL (redirect).
**Out of Scope:**
- User authentication / account management.
- Analytics on link clicks (click counts, geographic data, etc.).
> Below-the-line items add complexity without being core to the basic functionality. Worth mentioning to the interviewer to confirm scope.
 
---
 
## 3. Non-Functional Requirements
 
**In Scope:**
1. **Uniqueness** — each short code maps to exactly one long URL (no collisions).
2. **Low-latency redirects** — < 100 ms.
3. **High availability** — 99.99% uptime. **Availability prioritized over consistency** (CAP: AP).
4. **Scale** — 1B shortened URLs total, 100M DAU.
**Out of Scope:**
- Real-time analytics consistency.
- Advanced security (spam detection, malicious URL filtering).
### Early implications (before BOTE)
- **Heavily read-skewed workload — ~1000:1 reads:writes.** Users click short URLs constantly; new ones are created rarely.
  - → Aggressive **caching** is mandatory, not optional.
  - → Database choice can lean toward fast-read systems; write throughput is not the binding constraint.
  - → Read-path optimizations dominate the architecture.
- **AP over CP** + redirect latency NFR → caching layer + edge/CDN are natural fits; we can tolerate brief inconsistency on writes propagating to caches.
- **Uniqueness under scale** is the core *correctness* problem (contention-adjacent — see `dealing-with-contention.md`). Two users requesting a short URL at the same instant must not get the same code. Same family as auction bids / ticket booking, but the contended resource is **the short-code namespace**, not a single row.
- **Custom alias** introduces a write-time contention check: must verify the alias isn't already taken before assigning it. Classic "create unique resource" pattern — single-DB `UNIQUE` constraint or distributed lock.
### Cross-references (other notes in this project)
- **`dealing-with-contention.md`** → short-code uniqueness is a contention problem on a namespace. DB `UNIQUE` constraint + atomic counter (Redis `INCR`) dominate. Hot-key contention here lives on the *namespace*, not individual rows.
- **`ticketmaster-notes.md`** → same AP-for-reads / CP-for-writes split; same layered-caching playbook reused.
- **`online-auction-notes.md`** → 100:1 read:write justified caching there; this is 10× more extreme (1000:1).
---
 
## 4. Core Entities
 
| Entity | Description | Notes |
|---|---|---|
| **Original URL** | The long URL the user wants to shorten | The thing we redirect *to* |
| **Short URL** | The shortened URL the user receives + shares | The thing users *click on*; identified by a unique short code |
| **User** | The user who created the shortened URL | Tracked even though auth is out-of-scope — useful for ownership / future analytics / expiration logic |
 
### Modeling notes
- **Short URL is the central entity** — row keyed by short code, holds long URL + metadata. Likely fields: `short_code` (PK), `long_url`, `user_id`, `created_at`, `expires_at` (nullable), `custom_alias` (bool).
- **No separate "Original URL" table** — long URL is just a column. Two users shortening the same long URL get two different short codes — desirable for per-user analytics/expirations.
- **Pattern parallel:** like `Auction` and `Event` in prior notes, the Short URL row is the central transactional entity.
### Where contention lives
- **Short code uniqueness** — generation/acceptance must guarantee no two short URLs share one. Write-path correctness question (DD #1).
- **Read path has no contention** — independent lookups by primary key.
---
 
## 5. APIs
 
> User identity (`user_id`) comes from the auth token (JWT/session) — never trusted from the request body. Same convention as `online-auction-notes.md` and `ticketmaster-notes.md`.
 
### Shorten a URL (FR #1)
```
POST /urls
Body: {
  long_url:        "https://www.example.com/some/very/long/url",
  custom_alias:    "my-custom-alias",     // optional
  expiration_date: "2026-12-31T23:59:59Z" // optional
}
→ 201 Created
{
  short_url: "http://short.ly/abc123"
}
```
- **POST** because we're creating a new resource.
- **Failure modes:** custom_alias taken → `409 Conflict`; malformed URL → `400 Bad Request`; missing auth → `401 Unauthorized`.
### Redirect to Original URL (FR #2)
```
GET /{short_code}
→ HTTP 302 Found
  Location: https://www.example.com/some/very/long/url
```
- **302 (preferred)** — browser doesn't cache; every click hits our server. Preserves flexibility (we can update / expire / disable links) and enables future analytics.
- **301** — browser caches aggressively, reduces server load but breaks analytics and locks in mistakes (cached in user browsers, hard to undo).
- **Trade-off:** 302 gives control; 301 gives free read-load reduction. Default to 302 unless the interviewer explicitly trades analytics for raw throughput.
- **Failure modes:** not found → `404 Not Found`; expired → `410 Gone` (semantically distinct from "never existed").
### Pattern note
- APIs map 1:1 to FRs — same convention as `ticketmaster-notes.md` and `online-auction-notes.md`. Don't over-engineer the API surface.
---
 
## 6. Back-of-the-Envelope Estimation (BOTE)
 
### Assumptions
| Quantity | Assumption | Source |
|---|---|---|
| **Total short URLs (target)** | 1B | NFR |
| **DAU** | 100M | NFR |
| **Redirects per user per day** | 5 | Reasonable per-product estimate |
| **New short URLs per day** | ~100K | Implied by 1000:1 read:write ratio |
| **Peak-to-average factor** | 100× | Most traffic concentrated in waking hours + viral spikes |
| **Avg row size** | ~500 B | short_code 8B + long_url 100B + created_at 8B + expires_at 8B + custom_alias 100B + user_id + metadata ≈ 500B rounded up |
 
### Redirect throughput (reads)
```
Total redirects / day = 100M DAU × 5 redirects = 500M / day
Avg redirects / sec   = 500M / 86,400 ≈ 5,787 / sec
Peak (100× spike)     = 5,787 × 100 ≈ ~600K reads / sec
```
→ **Implication:**
- A single Postgres instance comfortably handles ~10K QPS on indexed PK lookups — **600K/sec is far past that ceiling**.
- **Forces a cache layer** (Redis/Memcached) in front of the DB (DD #2).
- May force **CDN/edge** for further latency reduction + origin offload (DD #2).
- Even sustained 5.8K/sec is borderline for a single DB. **Caching is structural, not an optimization.**
### Write throughput
```
New URLs / day = ~100K (from 1000:1 read:write)
Writes / sec   = 100K / 86,400 ≈ ~1 / sec
```
→ **Implication:**
- **Write throughput is trivial.** Any database technology handles 1/sec.
- Scaling decisions for the write path are about **correctness (uniqueness)**, not throughput — see DD #1 (short-code generation) and DD #3 (centralized counter).
### Storage growth
```
Per row    = ~500 B
1B rows    = 500 B × 1B = 500 GB
```
→ **Implication:**
- **500 GB fits comfortably on a single modern SSD.** No sharding needed at the stated scale.
- Sharding only relevant if 100× growth or analytics blow up storage — neither in scope.
- **Read QPS, not storage, is the binding constraint.** Same lesson as prior notes.
### Cache memory
- Hot working set (~10% of URLs driving ~90% of reads): 100M URLs × ~500 B ≈ **~50 GB**.
- Fits a single Redis node (modern Redis nodes go to 256+ GB).
- Cluster only for **HA**, not capacity.
### Memory vs disk access (driving cache choice)
| Storage | Latency | Throughput |
|---|---|---|
| **Memory (Redis)** | ~100 ns (0.0001 ms) | Millions of reads/sec |
| **SSD** | ~0.1 ms | ~100K IOPS |
| **HDD** | ~10 ms | ~100–200 IOPS |
 
→ **Memory is ~1,000× faster than SSD and ~100,000× faster than HDD.** Caching isn't an optimization — at our read scale, it's structurally required.
 
### Code-length math (referenced in DD #1)
- **Base62 = 62 chars** (a–z + A–Z + 0–9). Not base64 because `+` and `/` are URL-reserved.
- 1B = `15ftgG` → **6 characters**.
- 62^6 ≈ **56B** (6-char codes plenty); 62^7 ≈ **3.5T** (7-char codes for the future).
- → Code length is not the binding constraint at 1B URLs.
### Headline numbers driving design
 
| Number | Drives |
|---|---|
| **~600K reads/sec peak** | Cache + read replicas + CDN/edge (DD #2); read/write service split (DD #3) |
| **~1 write/sec** | Trivial — write throughput is not the bottleneck; correctness (uniqueness) is |
| **500 GB total storage** | Single Postgres OK; sharding not required at this scale |
| **50 GB hot cache working set** | Single Redis node holds the hot working set; cluster only for HA |
| **1000:1 read:write** | Caching is structural, not optional |
| **6-char base62 codes for 1B URLs** | Counter approach + base62 encoding gives compact codes (DD #1) |
 
---
 
## 7. High-Level Design
 
(Initial diagram, before deep-dive refinements — see §8 DD #3 for the final consolidated architecture.)
 
### 7.0 Consolidated HLD (initial — pre-deep-dives)
 
```
                            POST /urls
                            GET  /{short_code}
                                 │
                                 ▼
   [ Client ] ──────────► [ Primary Server ] ──────────► [ Database ]
   (browser / mobile)     - validate long URL          - short_code → long_url
                          - generate short code        - user_id, expires_at, ...
                          - check alias collisions
                          - handle redirects
```
 
| Component | Role |
|---|---|
| **Client** | Web / mobile app — users hit this to create or follow short URLs |
| **Primary Server** | Single backend service: validation, short-code generation, alias checks, redirect lookups |
| **Database** | `short_code → long_url` mapping plus metadata |
 
**Single server + single DB.** Sufficient for FR correctness; deep dives address scaling.
 
---
 
### 7.1 Shorten a URL (FR #1)
 
```
Client → POST /urls { long_url, custom_alias?, expiration_date? }
            │
            ▼
    Primary Server
      1. Validate long_url format (e.g., is-url library)
      2. (Optional) Dedup check — skipped by default
      3. Resolve short_code:
           - If custom_alias provided → validate it doesn't exist
           - Else → generate (DD #1)
      4. INSERT (short_code, long_url, user_id, expires_at)
            │
            ▼
       Database (UNIQUE constraint on short_code)
            │
            ▼
    201 { short_url: "http://short.ly/<short_code>" }
```
 
#### Deduplication: deliberately skipped (call this out)
- Naive instinct: "if long URL already shortened, return the existing short code."
- **Most shorteners don't do this**, because:
  - Different users may want **different expiration dates** for the same long URL.
  - Per-short-code analytics need to stay separate.
  - Custom aliases would conflict with auto-generated ones pointing to the same long URL.
- → **Trade-off:** small storage cost for the flexibility above. Worth mentioning explicitly in interview to show you considered it.
#### Custom alias handling
- DB-level `UNIQUE` constraint on `short_code` — the second concurrent INSERT fails, app returns `409 Conflict`. Single-node ACID handles the race for free; no extra coordination needed.
- **Namespace collision risk** (generated codes vs custom aliases): either reserve a character class for generated codes, OR maintain separate alias/generated tables. DB `UNIQUE` catches it regardless.
---
 
### 7.2 Redirect to Original URL (FR #2)
 
```
User clicks short.ly/abc123
            │
            ▼
   GET /abc123
            │
            ▼
   Primary Server
     1. SELECT long_url, expires_at FROM urls WHERE short_code = 'abc123'
     2. If not found → 404
     3. If expires_at < NOW() → 410 Gone
     4. Else → 302 Found
            │
            ▼
   Client browser follows Location header to long_url
```
 
#### Why short URLs work
- Short URLs live on **our** domain (`short.ly/abc123`). We own the namespace; every click hits us first; we control the redirect.
#### Expiration handling
- Enforced at **lookup time** — comparing `expires_at` to `NOW()`. Don't rely on cleanup jobs for correctness.
- Background cleanup is optional (storage reclamation only) — **same lesson as `ticketmaster-notes.md` DD #1: cron on the correctness path is a smell.**
- **Cache TTL must align with URL expiration** — `cache_ttl ≤ expires_at - now` so stale entries auto-evict.
---
 
## 8. Deep Dives
 
### Deep Dive #1: Short-Code Generation — Ensuring Uniqueness
 
**Topic:** Replace the "magic function" from §7.1. The generator must satisfy three competing constraints:
 
| Constraint | Why |
|---|---|
| **Unique** | NFR #1 — two short URLs cannot share a code |
| **Short** | It's a *shortener* — codes ≤ 7 chars at our scale |
| **Efficient** | Must keep up with write QPS without blocking |
 
**Pattern:** *Contention on a shared namespace* — variant of patterns from `dealing-with-contention.md`. Different approaches map to different sections of the contention toolkit (DB `UNIQUE` = single-DB OCC; distributed counter = centralized coordination).
 
---
 
#### Approach A — Prefix of the long URL ❌
 
Take the first N characters of the URL as the short code.
 
```
www.linkedin.com/in/evan-king-40072280/ → short.ly/www.link
```
 
| Problem | Detail |
|---|---|
| **Fails uniqueness immediately** | Any two URLs sharing a prefix collide |
| **Not actually short** | Codes carry no signal; need long prefixes for diversity |
| **Reveals the source** | Leaks the destination — privacy and aesthetics both bad |
 
**Verdict:** ❌ Teaching example only.
 
---
 
#### Approach B — Hash + base62 truncation ✅
 
Run the canonicalized long URL through a hash (SHA-256), base62-encode the digest, take first N chars.
 
```python
canonical_url    = canonicalize(input_url)         # lowercase host, strip default ports, normalize trailing slash
hash_digest      = sha256(canonical_url)            # 256-bit hash
encoded          = base62_encode(hash_digest)       # compact alphanumeric string
short_code       = encoded[:8]                       # take first 8 chars
```
 
##### Why base62, not base64?
- **Base64 uses `+` and `/`** — both reserved/special in URLs (`/` is path separator; `+` is space in query strings).
- **Base62 = a–z + A–Z + 0–9** → 62 URL-safe characters. Compact, readable, copy-pasteable.
##### Why canonicalize first?
- `https://Example.com/path/` and `https://example.com/path` should produce the same hash if you *want* dedup (or differ if you don't — your call).
- Without canonicalization, trivially different inputs produce different codes.
##### Deterministic vs salted
- **Pure hash (deterministic):** same URL → same code. **Free deduplication** but:
  - Can't have multiple codes per URL (§7.1 says we want this).
  - **Guessability** — adversary can preimage common URLs.
- **HMAC with secret salt:** breaks determinism, prevents preimage, allows multiple codes. Recommended once dedup isn't a goal.
##### Collision math
- With code space `|S| = 62^N` and `n` codes already in use, **next-insert collision probability ≈ n / |S|**.
- At 1B URLs in 62^8 ≈ 2.2 × 10^14 space: ~4.5×10⁻⁶ per insert — small but **rises linearly** as fill grows.
- **Birthday paradox** kicks in even sooner if you're worried about *any* collision: roughly `√|S|` insertions before you expect one.
##### Collision handling — `UNIQUE` constraint + bounded retry
- **DB-level `UNIQUE` constraint** on `short_code` is the cheapest defense (single-node ACID).
- INSERT fails on collision → app **retries with a different salt/nonce** (bounded, e.g., 3–5 attempts).
- After max retries → return error or fall back to a different strategy.
- **Critical gotcha:** on conditional INSERTs that hit a unique constraint, inspect the error code and decide whether to retry. Don't paper over with generic `500`. Same lesson as the OCC affected-row check from `dealing-with-contention.md`.
| Pro | Con |
|---|---|
| **Stateless generation** — no coordination service | Probabilistic collisions → retry path + DB round-trip |
| **Free dedup (or not, with HMAC)** | Tail latency on retry-heavy inserts |
| **High entropy** | Plain hash leaks "this URL is already shortened" |
 
**Verdict:** ✅ Defensible. Watch the collision rate as fill grows; the retry path is the failure mode.
 
---
 
#### Approach C — Counter + base62 encoding ✅✅
 
Increment a global counter; base62-encode the value; use as the short code.
 
```
Counter value: 1,000,000,000
Base62:        '15ftgG'
Short code:    "15ftgG"   ← 6 characters
```
 
##### Why this is collision-free by construction
- Every counter value is **monotonically unique** — no two inserts ever see the same number.
- No retries, no UNIQUE-constraint violations, no birthday paradox. **Uniqueness is structural, not probabilistic.**
##### Why Redis is a natural fit
- Redis is **single-threaded** → processes one command at a time → no race conditions on the counter.
- `INCR key` is **atomic**: increments and returns the new value in one operation.
- Two simultaneous `INCR` calls always return different values (1000 and 1001) — never collide.
- Same atomicity guarantee that powers the Redis-based reservation lock in `ticketmaster-notes.md` DD #1 — **single-threaded atomic ops are Redis's superpower**.
##### Compact codes (referenced in §6)
- 1B URLs → `15ftgG` → **6 characters**.
- 62^6 ≈ **56B** → 6-char codes plenty past 50B URLs.
- 62^7 ≈ **3.5T** → 7-char codes for the future. **Length-growth is gentle.**
##### Decoding bonus
- Counter is **reversible**: `base62_decode("15ftgG") → 1,000,000,000`. Can be used as numeric PK in DB → smaller index, faster lookups.
| Pro | Con |
|---|---|
| **Zero collisions by construction** | Global counter = **single point of contention** (solved in DD #3) |
| **Computationally trivial** | **Predictable / enumerable** codes (mitigable with XOR-and-secret) |
| **Compact (6 chars at 1B)** | Codes grow over time (gentle) |
| **Decodable** (numeric ↔ string bijection) | Distributed coordination challenges |
 
**Verdict:** ✅✅ Preferred. Centralized counter is operationally easy with Redis; the SPOF concern is solved in DD #3.
 
---
 
#### Comparison
 
| | A: URL prefix | B: Hash + base62 | C: Counter + base62 |
|---|---|---|---|
| **Unique?** | ❌ | Probabilistic (retry) | ✅ Guaranteed |
| **Short?** | ✅ useless | ✅ 8 chars | ✅ 6 chars at 1B |
| **Efficient?** | Trivial | Cheap + occasional retries | Cheap, no retries |
| **Stateless?** | ✅ | ✅ | ❌ (needs counter) |
| **Coordination needed?** | None | DB unique constraint | Centralized counter + DB unique |
| **Predictable codes?** | Worst | No | Yes (mitigable) |
| **Verdict** | ❌ | ✅ | ✅✅ |
 
---
 
#### Decision: **Approach C (Counter + base62), backed by DB `UNIQUE` constraint as safety net.**
 
Approach B is the strong fallback for stateless generation. Always layer the `UNIQUE` constraint — defense in depth is free.
 
##### Custom-alias namespace collision (revisited)
- Reserve a character class for generated codes, OR maintain separate alias/generated tables.
- DB `UNIQUE` catches the rest. Belt and suspenders.
#### Cross-references and pattern notes
- **`dealing-with-contention.md` → Single-DB OCC / unique constraint** — Approach B's retry pattern is OCC-flavored (insert succeeds or fails based on current state, retry on conflict). Approach C side-steps contention by routing all writes through a single atomic counter — analogous to the queue-based serialization fallback for hot keys.
- **`online-auction-notes.md` DD #1** — same family of problem (concurrent insert of a unique resource); auctions used OCC with monotonic version (`maxBidPrice`). Here, the "monotonic version" is a counter, used as the *identifier* rather than a guard.
- **`ticketmaster-notes.md` DD #1** — Redis atomic `SET NX` is the same primitive family as Redis `INCR`: single-threaded atomicity is the underlying mechanism.
#### Key lessons (DD #1)
- Three constraints (unique, short, efficient) can't all be optimized simultaneously — **state the trade-off up front**.
- **Hash = probabilistic** (retry); **counter = structural** (centralized coordination). Pick your trade.
- **Base62, not base64**, for URL-safety — small detail, easy interview win.
- **Always back generation with DB `UNIQUE`** — defense in depth, single-line ACID safety net, free.
- **Sequential codes are enumerable** — XOR-with-secret-key, or accept (short URLs are usually meant to be shared).
- **Length growth is gentle** — base62 is logarithmic in URL count; 56B URLs only needs 6 chars.
---
 
### Deep Dive #2: Making Redirects Fast (Scaling Reads)
 
**Topic:** Get redirect latency under 100 ms while handling ~600K reads/sec at peak (BOTE).
 
**Pattern:** *Scaling Reads* — indexing + caching + edge. Same playbook as `ticketmaster-notes.md` DD #2.
 
**Problem:** Without optimization, every redirect = full table scan. At 1B rows, that's death. Even with an index, a single Postgres instance can't sustain 600K QPS — DB I/O becomes the bottleneck.
 
---
 
#### Approach A — Indexing (table stakes)
 
Index the `short_code` column. In practice: make it the **primary key** — auto-indexed, auto-enforced unique.
 
```sql
CREATE TABLE urls (
  short_code   VARCHAR(10) PRIMARY KEY,
  long_url     TEXT NOT NULL,
  user_id      BIGINT,
  expires_at   TIMESTAMP,
  created_at   TIMESTAMP DEFAULT NOW()
);
```
 
- **B-tree on `short_code`** → O(log n) lookup. Standard RDBMS behavior.
- PK does double duty: index + uniqueness constraint. No extra DDL.
##### Why this isn't enough at 600K QPS
- Modern SSDs handle ~100K IOPS — well below our peak.
- Every redirect still hits disk for the row data.
- Connection pool exhaustion under spike traffic.
- Cross-traffic with writes (rare but live) compounds the issue.
→ **Indexing is mandatory but insufficient. Must layer caching on top.**
 
---
 
#### Approach B — In-memory cache (Redis / Memcached) ✅
 
Put a cache between Read Service and DB. Key = `short_code`, value = `long_url`.
 
```
       cache hit                                  cache miss
[ Client ] → [ Read Service ] → [ Redis ] ──or──→ [ Postgres ] → populate Redis → return
```
 
**Read flow:**
1. Look up short code in Redis.
2. **Hit** → return long URL immediately (~100 ns).
3. **Miss** → query DB, populate cache, return.
**Why memory dominates:**
 
| Storage | Latency | Speedup vs SSD |
|---|---|---|
| **Memory** | ~100 ns | 1,000× faster |
| SSD | ~0.1 ms | baseline |
| HDD | ~10 ms | 100× slower |
 
A single Redis node sustains **millions** of reads/sec — more than enough headroom.
 
##### Cache sizing
- Working-set estimate: ~50 GB to hold hot ~10% of URLs driving ~90% of clicks (BOTE).
- Fits a single Redis node easily. Cluster only for HA.
##### Eviction policy
- **LRU** (Least Recently Used) — standard; matches URL access patterns (popular links stay hot, dead links age out).
##### Cache invalidation — unusually easy here
- **URLs rarely change** — invalidation pressure is low. Main concerns:
  - **Expiration:** set cache TTL ≤ remaining time-to-expiry. Auto-eviction when URL expires (no separate sweep needed).
  - **Deletion / takedown:** explicit invalidate (`DEL short_code`) on the rare delete event.
  - **Warm-up:** newly-deployed cache has zero hits until populated. Pre-warm with most-popular URLs if downtime matters.
- Discussion with interviewer worth raising — simpler than most caching problems because writes don't mutate existing entries.
| Pro | Con |
|---|---|
| 1,000× speedup on hit | Cache warm-up period; misses fall back to DB |
| Massive QPS headroom | Memory cost (small here — 50 GB is cheap) |
| Trivial invalidation (URLs don't change) | Extra moving piece in the architecture |
 
---
 
#### Approach C — CDN + Edge computing ✅ (for global latency wins)
 
Push the redirect logic itself to the edge — **Cloudflare Workers**, **AWS Lambda@Edge**, **Fastly Compute@Edge**.
 
```
[ User in Tokyo ] ──► [ CDN PoP in Tokyo ] ──cache hit──► 302 immediately
                                │
                                └──cache miss──► [ Origin: Read Service + Redis + DB ]
```
 
- Short URL domain served through a CDN with PoPs around the world.
- CDN nodes cache `short_code → long_url` mappings.
- For popular short codes: **redirect happens at the edge, never reaching the origin.**
- Latency drops from ~tens of ms (origin round-trip) to ~ms (PoP-local).
##### Trade-offs
| Pro | Con |
|---|---|
| **Lowest possible latency** — close to user | **Cost** — CDN egress + edge function invocations |
| **Origin offload** — viral short URLs don't crush our servers | **Cache invalidation across global PoPs** is complex |
| Edge functions handle simple logic (302 + maybe log) | **Edge function limits** — execution time, memory, libraries |
| Built-in DDoS protection at edge | **Debugging/observability** harder in distributed edge env |
 
##### When to do this
- **Latency-sensitive product** + **global user base** + **high traffic on popular links** = clear win.
- For a small or regional service, the Redis cache (Approach B) probably suffices.
- **Pay-for-performance trade-off** — depends on company price sensitivity and traffic patterns.
##### Cache hierarchy (final form)
```
Browser cache (only if 301) → CDN edge → App-tier Redis → Postgres
```
Each layer absorbs what the previous one missed. **Same layered-caching pattern as `ticketmaster-notes.md` DD #2 and DD #5.**
 
---
 
#### Decision: **Index + Redis cache (mandatory) + CDN/edge (when latency budget demands it).**
 
- Indexing is non-negotiable — table stakes.
- Redis cache is structurally required at 600K QPS peak. Single node holds the working set; cluster for HA.
- CDN/edge is a cost-for-performance trade — recommend for production at our scale; defensible to defer in a leaner build.
#### Key lessons (DD #2)
- **Index, then cache, then push to edge** — the read-scaling staircase.
- **Memory is ~1000× faster than SSD** — caching is structural, not optional, at any meaningful read QPS.
- **URL cache invalidation is unusually easy** — URLs don't mutate. TTL aligned with expiration handles most of it.
- **CDN/edge is the next-order optimization** — pays off when global latency matters.
- **Same playbook reusable across read-heavy public services** — Ticketmaster view path, social media feeds, product pages.
---
 
### Deep Dive #3: Scaling to 1B URLs + 100M DAU
 
**Topic:** Apply the BOTE numbers to scale every component without breaking correctness (uniqueness in particular).
 
**Approach:** walk component-by-component, ask "does this hold up at peak load?" Same methodology as `online-auction-notes.md` DD #4 and `ticketmaster-notes.md` DD #3.
 
---
 
#### 3a. Database — single Postgres holds up ✅
 
- **Storage:** 1B × ~500 B = **500 GB**. Comfortable on a single modern SSD.
- **Write throughput:** ~1 write/sec (BOTE). Trivial.
- **Read throughput:** offloaded to cache (DD #2). DB sees only cache misses (~tiny fraction of 600K).
- **DB choice:** most engines work. **Postgres** is the conventional pick; MySQL, DynamoDB, CockroachDB all viable. Pick what you know.
##### High availability
| Mechanism | What it does |
|---|---|
| **Replication** (Postgres streaming, MySQL replicas) | Hot copies on other servers; failover on primary loss |
| **Backups + PITR** | Periodic snapshots + WAL archival; disaster recovery |
 
Adds complexity but standard pattern — every production DB does this.
 
**Sharding is NOT needed at the stated scale.** Flag it as a fallback if the system 100× grows.
 
---
 
#### 3b. Primary Server split — Read Service + Write Service ✅
 
Reads (600K QPS peak) and writes (1 QPS) have **vastly different operational profiles**. Splitting them lets each scale independently.
 
| Service | Scale on | Workload |
|---|---|---|
| **Read Service** | CPU + connection count | Redis hits + occasional DB miss |
| **Write Service** | Counter throughput | INCR + INSERT |
 
##### Horizontal scaling
- Both services **stateless** → put behind a load balancer, auto-scale on CPU/connection count.
- New requests round-robin (or least-connections) across instances.
- Same pattern as **stateless services in `online-auction-notes.md` DD #4** and `ticketmaster-notes.md` DD #2.
---
 
#### 3c. The counter problem under horizontal scaling
 
When **one** Write Service instance owns the counter, no problem — but with **many** instances, every one needs to agree on the next value, or two URLs get the same code.
 
##### Solution: centralized Redis counter
 
- **One Redis instance** holds `counter`.
- Every Write Service calls `INCR counter` to get its next value.
- Redis single-threaded + `INCR` atomic → **zero collision guarantee**.
- Same Redis primitive family as DD #1 and `ticketmaster-notes.md` DD #1.
```
[ Write Service A ]  ─┐
[ Write Service B ]  ─┼──► [ Redis: INCR counter ] ──► returns unique N
[ Write Service C ]  ─┘
   then: short_code = base62(N), INSERT into Postgres
```
 
##### Overhead concern: a network round-trip per write?
- For ~1 write/sec average, network cost is negligible.
- For correctness, this is the right trade.
- But for clean optimization there's a standard trick:
##### Optimization: counter batching ✅
 
Each Write Service instance **leases a range** of counter values from Redis up front:
 
```
1. Write Service A calls: INCRBY counter 1000  → returns 12,000
2. A now owns the range [11,001, 12,000]
3. A uses these 1000 values locally — no Redis hit per write
4. When A's range exhausts → INCRBY again
```
 
| Benefit | Detail |
|---|---|
| **Redis load drops 1000×** | One INCRBY per 1000 writes |
| **No coordination on write path** | Each instance picks from its local range |
| **Still globally unique** | Ranges are disjoint by construction |
 
##### Trade-off: lost counter values on failure
- If Write Service A grabs `[11,001, 12,000]` and crashes after using only 11,200 → values 11,201–12,000 are **gone** (no rewind).
- **This is fine** — we need uniqueness, not continuity. Gaps in the counter sequence are invisible to users.
- The DB `UNIQUE` constraint catches any edge-case overlap that somehow slips through.
---
 
#### 3d. Counter HA + multi-region
 
##### Single-Redis HA
- **Redis Sentinel** or **Redis Cluster** with automatic failover → primary loss triggers replica promotion.
- Single Redis node handles **100K+ ops/sec** — far exceeding our needs, especially with batching.
##### Redis crash before replicating the latest counter
- May lose a small range of values (the last batch).
- **Acceptable** — we need uniqueness, not contiguity. DB `UNIQUE` is the final safety net.
##### Multi-region: disjoint counter ranges
- Region A allocated `[0, 1B)`; Region B `[1B, 2B)`; etc.
- **No cross-region coordination required** — each region's counter operates independently within its slice.
- Writes go to the **local region's Redis**; reads served globally via distributed caches (DD #2).
- Same locality principle as `online-auction-notes.md` sharding (`auctionId` keeps everything co-located).
---
 
#### 3e. Final consolidated architecture
 
```
                                                ┌────────────────────────┐
                                                │     CDN / Edge         │
                                                │ (popular short codes,  │
                                                │  Cloudflare Workers /  │
                                                │  Lambda@Edge)          │
                                                └───────────┬────────────┘
                                                            │ miss
                                                            ▼
[ Client ]──►[ Load Balancer ]──►┬─► [ Read Service ] ──► [ Redis cache ] ──miss──┐
                                 │     (stateless,        (LRU, TTL ≤             │
                                 │      auto-scaled)       expires_at)            │
                                 │                                                ▼
                                 │                                       [ Postgres ]
                                 │                                       (PK: short_code,
                                 │                                        UNIQUE constraint,
                                 │                                        replication for HA)
                                 │                                                ▲
                                 │                                                │
                                 └─► [ Write Service ] ──► [ Redis counter ] ────┘
                                       (stateless,         (INCR / INCRBY,
                                        auto-scaled,        Sentinel HA,
                                        counter batching)   region-disjoint ranges)
```
 
| Component | Role | Scale strategy |
|---|---|---|
| **CDN / Edge** | First hit for popular short codes; runs lightweight redirect logic at PoP | Vendor-managed |
| **Load Balancer** | Routes to Read/Write Service by path | Standard cloud LB |
| **Read Service** | Stateless; cache lookup → DB miss → 302 | Horizontal auto-scale |
| **Write Service** | Stateless; batched counter + base62 encode + INSERT | Horizontal auto-scale |
| **Redis cache** | Hot working-set of `short_code → long_url` | Single node; cluster for HA |
| **Redis counter** | Atomic INCR / INCRBY (counter batching) | Sentinel/Cluster for HA; region-disjoint ranges |
| **Postgres** | Source of truth; replicated for HA | Single primary + replicas; shard only if 100× growth |
 
#### Reference numbers tying back to BOTE
 
| Decision | Driven by |
|---|---|
| Cache layer mandatory | 600K reads/sec peak >> single Postgres ceiling |
| CDN/edge optional but recommended | Global latency budget + viral hot codes |
| Single Postgres OK | 500 GB storage + ~1 write/sec |
| Read/Write service split | Vastly different ops profiles (cache-heavy reads vs counter-heavy writes) |
| Counter batching | Sub-µs local lookup vs every-write Redis round-trip |
| Redis Sentinel/Cluster | 99.99% availability NFR |
| Multi-region disjoint ranges | Avoids cross-region counter coordination |
 
#### Key lessons (DD #3)
- **Storage is rarely the binding constraint** — same lesson as auction and Ticketmaster notes. 500 GB on one box is fine.
- **Read/write service split** is a common scaling move when their profiles diverge dramatically (1000:1 here).
- **Centralized counter + batched leases** is the canonical pattern for distributed unique-ID generation — alternative to UUID/Snowflake. Trades global coordination for tiny network cost (further reduced by batching).
- **Disjoint range allocation** scales the unique-ID pattern across regions without cross-region coordination.
- **Uniqueness ≠ continuity** — losing a few counter values on crash is acceptable. DB `UNIQUE` is the final safety net.
- **Redis Sentinel/Cluster** for HA on any critical Redis dependency.
---
 
## 9. Key Takeaways
 
### Interview-worthy points (problem-specific)
 
1. **URL shortener = canonical read-heavy public service.** 1000:1 read:write skew is the headline number. State this proactively in the interview — it justifies caching, read/write split, and CDN before they're even asked about.
2. **Three competing constraints in short-code generation** — unique, short, efficient. Can't optimize all three simultaneously. Stating this up front signals you understand the trade space.
3. **Hash + retry is probabilistic; counter is structural.** Both are defensible answers. **Counter + base62 is the preferred default**: zero collisions, compact (6 chars at 1B), trivial to scale via Redis.
4. **Base62, not base64**, for URL-safe encoding. `+` and `/` are URL-reserved. Small detail; easy interview win.
5. **Always back generation with a DB `UNIQUE` constraint.** Defense in depth, one line of DDL, ACID-backed, free. Same lesson as `dealing-with-contention.md` — single-DB ACID is the cheapest safety net.
6. **Cron on the correctness path is a smell.** Enforce URL expiration at *lookup time*, not via a sweep. Background cleanup is for storage reclamation only. Same lesson as `ticketmaster-notes.md` DD #1.
7. **Cache TTL must align with URL expiration** — `cache_ttl ≤ expires_at - now`. Otherwise the cache lies about expired URLs.
8. **302 vs 301 is a control-vs-load-shedding trade.** Default 302 (browser doesn't cache, every click hits us, analytics-ready). Choose 301 only if you're willing to trade flexibility for free read-load reduction.
9. **Centralized counter with batched leases** is the canonical distributed-unique-ID pattern. Trades a single Redis dependency (managed via Sentinel/Cluster HA) for guaranteed uniqueness without retry paths.
10. **Uniqueness ≠ continuity.** Counter batching can lose values on crash. Fine — we need IDs to be unique, not contiguous. DB `UNIQUE` constraint is the final safety net.
11. **Multi-region uniqueness via disjoint counter ranges** — avoids cross-region coordination entirely. Same locality principle as sharding by entity ID in the prior notes.
12. **Storage is not the bottleneck at this scale.** 500 GB on a single Postgres box is fine. The binding constraint is **read QPS** and **uniqueness coordination**.
13. **Read/Write service split** earns its keep when the profiles diverge dramatically (1000:1 here). Stateless services scale horizontally for free; the interesting scaling questions concentrate on stateful pieces (counter, cache, DB).
14. **Sequential codes are enumerable.** XOR-with-secret-key before base62-encoding, or accept — short URLs are usually meant to be shared anyway. Worth flagging in security-conscious interviews.
15. **Memory is ~1000× faster than SSD; ~100,000× faster than HDD.** Caching isn't an optimization at 600K QPS — it's structural.
### Reusable patterns (cross-problem)
 
| Pattern | Where it appeared | Reuse for |
|---|---|---|
| **Centralized Redis counter with batched leases** | DD #1, DD #3 | Distributed unique-ID generation (alternative to UUID/Snowflake), per-event ID allocation, ticket number generation |
| **Base62 encoding for URL-safe compact IDs** | DD #1 | Any short-token-in-URL pattern (invitation codes, share links, password reset tokens) |
| **DB `UNIQUE` constraint as safety net** | DD #1, DD #3 | Universal — any time you can't be 100% sure your generation path is collision-free |
| **Layered cache: CDN → app cache → origin** | DD #2 | Any read-heavy public content — product pages, news, search results, leaderboards |
| **LRU + TTL aligned with resource lifetime** | DD #2 | Anywhere cache entries have a natural expiration tied to the underlying data |
| **Read / Write service split** | DD #3 | Any system with vastly different read/write profiles (most public-facing services) |
| **Single-region counter + disjoint ranges across regions** | DD #3 | Any distributed unique-ID generation that needs to span regions without cross-region coordination |
| **Redis Sentinel / Cluster for critical Redis HA** | DD #3 | Anywhere Redis holds correctness-critical state (counters, locks, reservations) |
| **Stateless app tier behind load balancer** | DD #3 | Universal for horizontally scalable services |
| **Mixed consistency per workflow (AP for reads, CP for writes)** | NFR §3 + entire design | Any product with a clear browse/buy split |
| **Express enforcement at lookup time, not via sweeps** | §7.2, DD #2 | Soft-deletes, expirations, feature flags, any state-with-validity |
 
### Decision flow recap
 
```
"Need to generate unique IDs at scale?"
    → Counter + base62 + DB UNIQUE constraint (preferred)
    → Hash + base62 + retry-on-collision (fallback if you can't have central state)
 
"URL-safe encoding?"
    → Base62. Not base64.
 
"Multi-instance write service needing global ID uniqueness?"
    → Centralize the counter in Redis. INCRBY for batched leases.
 
"Multi-region unique IDs?"
    → Disjoint counter ranges per region. No cross-region coordination.
 
"Read-heavy service with 100s of K QPS?"
    → Index + in-memory cache (mandatory) + CDN/edge (when latency matters).
 
"Need to enforce a time-based validity (expiration)?"
    → Check at lookup time. Don't rely on cron. Align cache TTL with validity window.
 
"302 or 301 for redirects?"
    → 302 by default (control + analytics). 301 only when free browser-side caching matters more.
 
"Counter HA?"
    → Redis Sentinel or Cluster. Lose a few values on crash — acceptable; uniqueness ≠ continuity.
```
 
### Cross-references
- **`dealing-with-contention.md`** is the foundational reference for DD #1. The DB `UNIQUE` constraint is the canonical single-DB write-contention defense. Atomic Redis `INCR` is the same primitive family as the reservation lock in `ticketmaster-notes.md` (single-threaded atomicity).
- **`online-auction-notes.md`** shares the read-heavy + caching playbook. Auctions use OCC with a monotonic version (`maxBidPrice`); Bitly uses a monotonic counter as the *identifier itself*. The shared insight: **monotonic numeric state eliminates ABA and simplifies coordination.**
- **`ticketmaster-notes.md`** shares the AP-for-reads / CP-for-writes consistency split and the layered caching pattern (CDN + app cache + origin). The Redis-as-ephemeral-state pattern recurs (reservations in Ticketmaster, counters in Bitly).
### Anti-patterns flagged along the way
 
- ❌ **Generating short codes from URL prefixes** — loses uniqueness immediately, leaks destination.
- ❌ **Using base64 instead of base62** — `+` and `/` break URLs.
- ❌ **Pure deterministic hash without HMAC** when you need multiple codes per URL, or care about preimage resistance.
- ❌ **Skipping the DB `UNIQUE` constraint** because you "trust" the generator — defense in depth is free; logic bugs happen.
- ❌ **Cron sweep to enforce URL expiration** — enforce at lookup time. Cron on the correctness path is fragile.
- ❌ **Caching with TTL longer than URL expiration** — cache lies about expired URLs to users.
- ❌ **Single Redis with no HA** for counter or cache — SPOF on a correctness-critical dependency.
- ❌ **Per-write Redis round-trip for the counter** when batched leases give 1000× reduction for free.
- ❌ **Cross-region counter synchronization** when disjoint ranges solve the same problem with zero coordination.
- ❌ **301 redirects in a system that ever wants to add analytics** — once cached in browsers, you've lost the call.
- ❌ **Sharding storage at 500 GB** — way premature optimization; modern SSDs handle this on one box.
- ❌ **Synchronous DB lookup for every redirect** at 600K QPS — DB will fall over; caching is structural, not optional.
- ❌ **Sharing the namespace between custom aliases and generated codes without a separation strategy** — eventual collision; either reserve a character class or use separate tables.
### Final consolidated takeaway
 
Bitly looks like a generation problem ("how do I make short codes?") but is actually a **read-scaling + namespace-coordination** problem. The architecture reflects that:
 
- **Reads** scale through **indexing + Redis cache + CDN/edge** — the read-scaling staircase.
- **Writes** are trivial in throughput (~1/sec); the interesting work is **guaranteeing uniqueness** via a centralized counter with batched leases.
- **Storage** is unremarkable (500 GB on one Postgres box) — same lesson as the auction and Ticketmaster notes.
- **HA** comes from layered redundancy: Postgres replication + Redis Sentinel + CDN edge — no single component is correctness-critical without a backup.
- **Multi-region** is solved by disjoint counter ranges and globally distributed caches — locality everywhere, coordination nowhere.
Each recipe is a direct application of patterns from `dealing-with-contention.md` (single-DB `UNIQUE` + atomic Redis primitives) and the caching/scaling patterns reused from `ticketmaster-notes.md` and `online-auction-notes.md`. **The same building blocks rearranged for a different binding constraint — here, namespace coordination on a sea of cheap reads.**
 