# Weak Areas — System Design Prep

## Area 18: Location / Proximity (Yelp session, Sep 2026)

### Conceptual Gaps (now fixed — verify under pressure)
1. **Reads don't contend.** When asked about a hot-spot (500K users reading the same area), I said "contention" and "serialise reads." Reads don't take locks on each other — the problem is raw volume (CPU/connection exhaustion), not locking. Fix is caching to absorb volume, not queuing.
2. **Buffer pool mental model was missing.** I assumed "database = disk = slow." Didn't understand that if the dataset fits in the buffer pool (~4 GB index in 64+ GB RAM), the DB already serves reads from RAM. External cache adds little. Must remember: "stored on disk" and "served from memory" are both true.
3. **Geohash vs quadtree for moving points — got it backwards.** Initially said quadtree is better for drivers. Wrong: geohash/encoded keys win for moving points (one-value UPDATE, no rebalance). Quadtree wins for static data (density-adaptive, great for nearest-K). Rule: encoded cells for moving points, trees for static data and shapes.
4. **Over-engineered recovery.** When asked about primary failover, tried to build custom WAL parsing, backfill scripts, audit tables. The database handles crash recovery, WAL replay, and transaction rollback automatically. Don't reinvent what the DB engine does. Just say: "committed writes survive via WAL replay, uncommitted transactions roll back, clients retry."
5. **Missed business-logic filters for density.** When a Manhattan cell had 15K restaurants, I suggested shrinking the radius (can't change the user's request!) and increasing geohash precision (helps only marginally). The real fix: push category/rating/open-closed into the query alongside the geohash. The spatial index is never the only filter.
6. **Reached for wrong tools under pressure.** For nearest-K, suggested caching (can't pre-compute location-dependent results). For viral hot-spot, suggested serialising reads. Pattern: under pressure, I grab familiar tools without checking if they fit the actual bottleneck. Slow down, identify what's actually breaking, then pick the tool.

### Vocabulary / Precision Gaps
- Said "add a new geohash index" instead of "single-row UPDATE to the existing indexed column."
- Said "UPDATE" for a new business instead of "INSERT."
- Didn't mention transactions wrapping multi-table writes.
- Forgot to name load balancer and API gateway as first hops in the read/write path.
- Didn't specify "read replica" when describing the read path (just said "database").

### Things That Went Well
- Correctly chose Option B (one row per pair) for the schema and identified the contention reason.
- Correctly chose geohash for Yelp, quadtree for nearest-K, R-tree for polygons.
- Correctly identified the boundary problem and the 3×3 fix.
- Correctly argued for replicas over sharding (data fits on one machine).
- Pushed back on the scatter-gather trap (recognised the false premise).
- Correctly justified eventual consistency via the next-day SLA.

---

## Area 7: Top-K / Leaderboard / Ranking (Gaming Leaderboard + YouTube Top-K sessions, Sep 2026)

### Conceptual Gaps (now fixed — verify under pressure)
1. **"Fits in RAM" is bottleneck-specific (RECURRING — same trap as Yelp #2, opposite direction).** At Yelp the bottleneck was disk I/O, so the buffer pool solved it. For leaderboard *rank*, the bottleneck is the **algorithm** (rank is O(rank)); caching pages in RAM makes each step faster but **doesn't make a linear count logarithmic**. Same fact, opposite relevance. Burn in the word **bottleneck** — name it before reaching for RAM/cache. This is my most persistent weak spot; it shows up as both "reach for cache too fast" (Yelp) and "dismiss a redesign because it's small" (leaderboard).
2. **Needed scaffolding to reach order-statistics.** Got the *shape* right unprompted ("binary search to turn O(rank) into O(log n)") but couldn't name the missing property: a plain B-tree stores sorted *order* but not *subtree sizes*; you need an **order-statistic tree** (each node stores its subtree count) so you sum-instead-of-walk. Redis sorted set ships this as skip-list **spans**. Verify I can state this cold.
3. **Consistency: strict ≠ primary-only reads (CORRECTED live).** Initially thought strict consistency forces reading from the primary. Wrong: you make **replicas safe to read** via synchronous replication or consensus/quorum (Raft/Paxos). Primary-only is the crudest option.
4. **Consistency tradeoff direction was inverted (CORRECTED live).** I said "primary-only when few writes, consensus when more writes." Backwards: the **more writes**, the **more** sync-repl/consensus *costs* (every write waits on acks). Real axis = "how badly do I need consistent reads vs how much write latency can I spend," not raw write volume.
5. **Attached CDC to a raw event stream (CORRECTED live).** Tried to put CDC between Kafka consumers and the DB for YouTube. Wrong: **CDC captures changes AFTER a DB wrote them; stream aggregation (Flink) happens BEFORE any DB.** Discriminator: *where does the source data live — a raw stream (Flink) or a DB that already recorded it (CDC)?* Views/likes-as-stream = pre-DB = Flink, no CDC.
6. **Fuzzy on Flink's fault-tolerance names.** Had the mechanism (checkpoint the offset, rewind, replay) but couldn't name **exactly-once** or that the checkpoint couples **state + Kafka offset atomically**, and that safe rewind needs **both** Flink's checkpoint AND Kafka still having the data (within retention + replicated). Kafka is the durability floor.
7. **Cache stampede needed full build-up.** Couldn't initially name why a cache miss under heavy traffic is a **cliff**: (1) DB crushed (feedback spiral), (2) SLA blown even for survivors. And why cron precompute fixes it: it **decouples the expensive computation from read volume** (reads are pure lookups; DB load constant). Patches: long TTL + request coalescing.

### Vocabulary / Precision Gaps
- Said "database can't provide a specialised structure" — more precise: the engine only builds a plain B-tree; the buffer pool can only cache what the engine built. It can't *invent* order-statistics.
- Conflated "top-10 is fast because QPS is low" with "top-10 is fast because of the index." Separate axes — top-10 is O(k) *because of the index*.
- Conflated auth ("is this user_9?") with client-authoritative-scores ("can I trust user_9's reported score?" — NO, even authenticated; proxy/modded client).
- When explaining scatter-gather validity, drifted to citing SLA/data-size. The real reason is the **query's nature** (bounded-local top-K vs global-count rank), independent of SLA/size.

### Things That Went Well
- Recognised the leaderboard as a Redis sorted set problem and derived the O(log n) requirement from the query needs.
- Independently derived **fixed partition (by score range)** from the query requirements, not by default.
- Correctly reasoned MySQL = source of truth, Redis = rebuildable derived view, and raised a genuinely good doubt ("why two stores if both can fail?") that led to the "not backups — different jobs" resolution.
- Correct write ordering (MySQL first — the unrecoverable store) with the right justification.
- Diagnosed that **both** throughput and size break the leaderboard model at YouTube scale, and reached for ~10 nodes on throughput grounds.
- Understood the 1-min delay unlocks processing slack; grasped batching + precompute as its payoffs.
- Independently proposed partitioning YouTube by videoID and, when prompted, saw scatter-gather as the read-path cost.
- Spotted the "full sorted list of all videos" as a global-ordering query that breaks scatter-gather (mirror of leaderboard rank) — good transfer.
- Correctly stated the aggregate-vs-raw discriminator (per-individual answers → store raw; totals only → aggregate) and connected it to why likes are stored individually.

### Recurring pattern to watch
The **"fits in RAM / reach for the familiar tool before naming the bottleneck"** habit spans Area 18 and Area 7. The counter-discipline: *name the exact resource/algorithmic bottleneck first, then check whether the tool even addresses it.*

---

## Area 5: Chat / Messaging (WhatsApp session, Sep 2026)

### Conceptual Gaps (now fixed — verify under pressure)
1. **Reached for ZooKeeper on a single-server design.** When asked how the Chat Server finds User B's WebSocket, I suggested ZooKeeper for connection mapping. On a single server, this is just an in-memory hash map: `userId → ws_connection`. ZooKeeper is for multi-server service discovery — a distributed systems tool for a local problem. Pattern: same as Area 18 #6 — reaching for distributed tools before checking if the problem is local.
2. **Confused "consistency" with "guaranteed delivery."** Said "the system should be consistent" when I meant "every message must be delivered." Consistency (CAP sense) = every read sees the latest write. Guaranteed delivery = no message lost. Different concepts. An interviewer hearing "consistent" will probe CAP/linearizability — a rabbit hole. Say "guaranteed delivery" instead.
3. **Couldn't articulate why Message + Inbox are separate tables.** Initially thought the split was about retention differences (Inbox deletes after delivery, Message keeps longer). The real reason: **different access patterns need different partition keys.** Message is keyed by chatId ("what was said in this chat"); Inbox is keyed by recipientClientId ("what hasn't this device received"). You can't efficiently serve both queries from one table. Same index + record store pattern as Yelp's geo_index → business.
4. **Couldn't build scaling intuition from first principles.** When asked "what breaks at 10×?" I couldn't walk the components or identify bottlenecks. The gap: I don't instinctively connect "this component consumes X resource" → "at 10× that resource overflows" → "adding boxes does/doesn't fix it." The four-question framework (resource, scaling dimension, horizontal?, failure mode) was explained but needs practice under pressure.
5. **Didn't know jittered reconnect backoff.** When asked how to handle 1M clients reconnecting after a server crash, I had no answer. The fix: client-side `random(0, 30s)` delay before reconnect. Spreads 1M simultaneous reconnects into ~33K/sec. Must be client-side because the server is dead. Exponential backoff with jitter on retries. This is an industry-standard pattern (AWS SDKs, gRPC).
6. **Didn't know how to handle presence for large groups.** When asked what changes for presence in a 100K-member group, I was stuck. The answer: the product requirement itself changes — nobody stares at one person's online status in a massive group. Below ~25 members: full per-user presence. Above ~25: aggregate ("48 online") or no presence. At extreme scale, requirements change — same meta-lesson as FB Live Comments mega-stream sampling.

### Vocabulary / Precision Gaps
- Listed too many message types in requirements (text, URL, media, location, live location) instead of focusing on the architecturally meaningful split: text (small, goes through chat path) vs media (large binary, needs presigned URLs). Scope creep burns interview clock.
- Said "send" and "receive" as separate functional requirements — interviewers hear that as one thing ("exchange messages"). More impactful: identify offline delivery as the separate, design-shaping requirement.
- Described WebSocket as "protocol" without naming the HTTP upgrade handshake or explaining why L4 LB (not L7) is correct.

### Things That Went Well
- Correctly identified WebSocket as the right protocol (bidirectional needed).
- Correctly identified the two-layer architecture: persist before push, inbox as durability backstop.
- Correctly identified Redis Pub/Sub over Kafka for cross-server routing (and articulated the 50TB waste argument).
- Correctly identified per-user channel partitioning as better than per-chat for 1:1-dominant workload, with good reasoning about combinatorial explosion.
- Good instinct on pull-based presence — pushed back on naive push without being told to.
- Correctly identified Cassandra/DynamoDB for write-heavy workload (~400K writes/sec).
- Correctly identified presigned URLs for media delivery (keep binary off chat path).
- Good pushback on per-chat channel "waste" — correctly noted only servers with participants subscribe, forcing a more precise explanation.
- Good question about consistent hashing: "if the server dies, the state is gone anyway, so what does consistent hashing actually buy?" Forced a more honest explanation of the three scenarios (brief disconnect, crash, scaling).

### Recurring patterns across areas
1. **"Reach for distributed tools before checking if the problem is local"** — ZooKeeper for single-server connection map (Area 5 #1), same family as reaching for cache/sharding before naming the bottleneck (Area 18 #6, Area 7 #1).
2. **"Scaling intuition gap"** — couldn't walk components at 10× (Area 5 #4). The four-question framework was taught in Tinder (Area 18) but hasn't been internalized enough to apply independently. Needs deliberate practice.
3. **Vocabulary precision under pressure** — "consistent" vs "guaranteed delivery" (Area 5 #2), "UPDATE" vs "INSERT" (Area 18), "top-10 fast because QPS is low" vs "because of the index" (Area 7). Pattern: under pressure, imprecise words slip out. Fix: practice stating the precise term cold.

---

## Area 2: Web Crawler / Scraping (Generic Web Crawler session, Sep 2026)

### Conceptual Gaps (now fixed — verify under pressure)
1. **Reached for a distributed lock where a Lua script was correct (RECURRING — same family as Area 5 #1, Area 18 #6).** For the politeness check I proposed a lock over the domain key. But the entire critical section (read last_crawl_time → compare → write new timestamp) stays *inside* Redis. Single-threaded Redis + a Lua script gives atomicity with no lock. **The diagnostic to burn in: "Does my critical section leave Redis?" No → Lua. Yes → lock.** Lock is only for holding exclusivity across *external* work (Stripe call, warehouse API) — e.g., Ticketmaster seat+payment. Also internalized: a minor race here (two requests in one second) is *harmless*, so even without Lua the cost doesn't justify a lock. Cost of the race, not the existence of a race, decides.
2. **Defaulted to "partition by domain" without seeing the skew (RECURRING — bottleneck-first failure, same family as Area 7 #1).** Domain-partitioning makes politeness trivial (one worker owns a domain) but nytimes.com's 10M URLs vs myblog.xyz's 50 means one worker drowns while others idle — the same hot-partition problem as the viral video (YouTube) and the hot leaderboard shard. Needed hints to flip to **partition by URL hash + centralized Redis politeness**. **Drill: for ANY partition decision, immediately ask "what's the hottest key, and what breaks when it's 1000× busier than the rest?"** before committing.
3. **Unbounded Cassandra scan for the re-crawl cron.** First instinct was "cron scans the table for due URLs." At 10B URLs that's ~2B rows/day — fatal. The fix uses the design I'd *already built*: the `(domain, crawl_day)` compound partition key lets the cron scan only the current time-bucket partition. **Rule: every Cassandra query must be partition-bounded; a full-table or multi-partition scan is a design smell. Time-bucketing is what makes bounded scans possible.**
4. **DNS was not on the radar as a bottleneck.** At 100K fetches/sec, DNS (a fixed per-request cost) becomes 100K queries/sec — external resolvers rate-limit and add 10–100ms each. Didn't surface this until prompted. **Rule: walk the per-request lifecycle (DNS → TCP → TLS → fetch → parse → store) and multiply each fixed cost by throughput. Any per-request overhead × high QPS is a candidate bottleneck.** Fix here: two-level DNS cache (per-server L1 + internal resolver cluster L2) + pre-warming.
5. **Over-reached toward Elasticsearch/inverted-index for exact content dedup.** For "is this page a duplicate?" I proposed an inverted index. That's the tool for *similarity search*, not exact-match dedup. The cheap answer mirrors URL dedup: **hash the content (SHA-256) → bloom filter / hash set.** Same conceptual move I'd already used for URLs — didn't transfer it. (Near-dup detection *does* need something fuzzier — SimHash + Hamming distance — but that's a separate, later refinement, not the first reach.)
6. **Skipped requirements + capacity, went straight to architecture.** The session dove into components without nailing FRs/NFRs, scope boundaries, or back-of-envelope numbers first. In a real loop the opening 5–8 minutes on requirements/capacity is itself scored and frames every later decision (e.g., "network-bound not CPU-bound," "16.5K/sec avg → Cassandra not Postgres"). **Discipline to build: always open with requirements → capacity → API before the box diagram.**

### Vocabulary / Precision Gaps
- Repeatedly said "chat servers" for the crawler **workers** (carryover from the WhatsApp session). In an interview this signals pattern-matching from the last problem rather than reasoning about this one.
- Said "casting" / imprecise phrasing around caching; be crisp: "cache robots.txt in Redis with a 24h TTL," "two-level DNS cache respecting record TTL."
- Described re-crawl scheduling as putting URLs in a queue "with a hidden watermark" — the precise framing is **SQS visibility timeout is for retry-on-failure, not scheduling**; scheduling lives in Cassandra (`next_crawl_time`) + a cron bridge. Conflating the two turns the queue into a storage system.
- Didn't initially name the mechanism as "check bloom filter *before* enqueue" — placement precision matters (dedup at the gate, not after a wasted fetch).

### Things That Went Well
- Correctly identified politeness/rate-limiting as a first-class concern unprompted (the insight most people miss) and connected it to a retry/dead-letter mechanism.
- Correctly reached for a **bloom filter** for URL dedup and stated the key property cold: no false negatives, false positives harmless.
- Correctly reasoned to **blob storage (S3) for raw HTML, DB for metadata** — right split of large-binary vs queryable.
- Correctly recognized the crawler is embarrassingly parallel *across* domains (one server, many concurrent connections to different domains) once the sequential misconception was corrected.
- Once unstuck, correctly derived **Lua script** for the atomic politeness check and **SHA-256 → bloom filter** for content dedup — good transfer of the URL-dedup pattern.
- Correctly picked **Cassandra** for the write-heavy metadata (10K–400K writes/sec > Postgres) and correctly chose **domain as the partition key**, then accepted the `(domain, crawl_day)` refinement readily.
- Correctly reasoned **check robots.txt at crawl time, not enqueue time** with the right justification (rules change; enqueue-time rejection loses the URL permanently).
- Good instinct on the hybrid re-crawl scheduling (frequent URLs via queue mechanism, infrequent via interval-bucketed cron) — the shape was right even before the Cassandra+cron separation was sharpened.

### Recurring patterns across areas
1. **"Reach for the heavier/distributed tool before naming the bottleneck"** now spans FOUR areas: lock-vs-Lua (Area 2 #1), ZooKeeper on single server (Area 5 #1), cache/serialize-reads (Area 18 #6), cache-before-bottleneck (Area 7 #1). This is the single most persistent habit. **Counter-discipline: name the exact resource/algorithmic bottleneck first; then check whether the tool even addresses it; then check whether the cheaper tool suffices.**
2. **Bottleneck-first still not automatic** — the domain-skew miss (Area 2 #2) is the same "jump to solution before naming what breaks" as the leaderboard RAM trap (Area 7 #1). The four-question framework helps but isn't yet reflexive.
3. **Pattern-transfer is inconsistent** — transferred URL-dedup → *nothing* for content dedup at first (Area 2 #5), yet transferred cleanly on partition keys and DB choice. When a new sub-problem appears, explicitly ask "have I solved a structurally identical problem already in this design?"
4. **Requirements/capacity discipline** — new this session (Area 2 #6): the tendency to skip the framing phase. Add to the pre-flight checklist for every problem.
