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

---

## Area 10: Ad Click Aggregation (Oct 2026)

### Conceptual Gaps (now fixed — verify under pressure)
*(No major wrong turns recorded in the discussion notes for this session. The session focused on the streaming architecture derivation and was mostly clean.)*

### Key Principles Reinforced
- Derived streaming architecture from "write-heavy → pre-aggregate" observation.
- Chose event time over processing time with billing justification.
- Identified Kafka-first, Redis-second ordering and explained why.
- Named Lambda vs Kappa unprompted.
- Proactively raised hot shard problem.

### Recurring pattern reinforced
Correctly applied the "name the bottleneck before the tool" discipline for Flink vs plain consumers.

---

## Area 13: Hotel Reservation (Oct 2026)

### Conceptual Gaps (now fixed — verify under pressure)
1. **Jumped to requirements without clarifying questions.** Always ask about scale, room vs room type distinction, overbooking. The room-TYPE distinction (fungible) vs specific seat (non-fungible) is THE defining schema decision.
2. **Proposed single `available_rooms` column.** Corrected to `total_inventory` + `total_reserved` — enables CHECK constraint, atomic conditional updates, and overbooking math.
3. **Mixed pessimistic locking into CHECK constraint discussion.** When asked about multi-room-type booking, reached for locks and deadlock ordering. CHECK constraint + transaction atomicity handle everything — no explicit locks needed.
4. **Confused atomic conditional UPDATE with OCC.** Key distinction: atomic conditional update = one step, checks business invariant; OCC = two steps, checks generic version. If logic fits in SQL, you don't need OCC.
5. **Vague on scaling — correct instinct, weak justification.** Said "reads are also not much so we won't need sharding" — right, but needed to show the math (300 QPS reads, 3 TPS writes). Also proposed S3 archival as the scaling lever when the actual bottleneck was QPS, not storage.
6. **User booking lookup after sharding.** Proposed sharding bookings by user_id in a separate store — breaks the atomic transaction with inventory. Corrected: bookings stay sharded by hotel_id; user lookup via scatter-gather or CDC-fed secondary index.
7. **Described payment flow as synchronous.** Corrected to Stripe webhook pattern. Same pattern as Ticketmaster.

### Things That Went Well
- Identified room-type fungibility as the key distinction from Ticketmaster.
- Correct instinct on scale (single Postgres handles it).

---

## Area 13: Ticketmaster (Oct 2026)

### Conceptual Gaps (now fixed — verify under pressure)
1. **State machine vocabulary inconsistency.** Used HELD/RESERVED/CONFIRMED interchangeably. In an interview, pick one set of names and stick with it.
2. **Blended OCC + pessimistic lock language.** Said "OCC with distributed locks." These are opposite strategies. Corrected: pure pessimistic temporary hold via Redis.
3. **Reached for Kafka for the virtual queue (RECURRING).** Redis ZSET maps perfectly to queue operations (position lookup, selective removal). Kafka doesn't support these. Recurring: reaching for heavier tool.
4. **Reached for Elasticsearch + CDC for read scaling.** Confused the view path (point lookup by eventId) with the search path (full-text query). View scaling = caching + SSE, not a search engine.
5. **Reached for CDC to clean up Redis locks.** A simple `DEL` call in the webhook handler suffices. CDC is a heavy mechanism for a one-line operation.
6. **Fuzzy operation ordering.** Wasn't initially clear on Redis lock → Postgres write → Stripe. Principle: cheap/reversible first, expensive/durable last.

### Things That Went Well
- Correctly identified the fungible vs non-fungible distinction driving the design difference from Hotel.
- Correctly designed the TTL race condition fix (`WHERE booking_id = ?` as the safety net).

---

## Area 11: Payment System / Stripe (Oct 2026)

### Conceptual Gaps (now fixed — verify under pressure)
*(No major wrong turns recorded — this session was largely concept-first teaching. The key learning was conceptual, not error-correction.)*

### Key Concepts Built
1. **Timeout = "pending_verification", not failure or success.** Never assume outcome on timeout. Model uncertainty explicitly as a state.
2. **Three-layer safety:** Idempotency (prevent double-charge) + timeout handling (pending_verification state) + reconciliation (batch comparison with settlement files).
3. **CDC is NOT a transactional outbox.** CDC captures after-write changes from the WAL. Outbox is a table written in the same transaction. CDC can read the outbox table, but they are orthogonal concepts.
4. **Match technique to bottleneck.** 10K TPS is moderate — sharded Postgres + CDC handles it. No need for complex distributed transactions.

---

## Area 11: Digital Wallet (Oct 2026)

### Conceptual Gaps (now fixed — verify under pressure)
1. **CDC→Elasticsearch jump for balance read (RECURRING).** Pattern-matched to Tinder before checking consistency posture. CDC lag reopens the race for balance reads → stale balance = double-spend → can't use eventual consistency. Counter-discipline held once prompted: name cost of stale read first.
2. **Couldn't start the sharding bottleneck analysis.** When asked "why did we shard?", was stuck. The reframe "return to what the earlier decision was optimizing for" unlocked it. Reinforce: when stuck, go back to the motivation for the previous decision.
3. **Distributed-transaction vocabulary was absent at start.** 2PC/saga/outbox/OCC decision table was built from scratch. Drill until outbox-vs-saga line is reflexive.
4. **Dual-write gap initially missed.** Proposed Kafka write after debit, but crash between commit and Kafka write = money vanishes. Spotted the gap himself when traced step by step. Solution: transactional outbox.

### Things That Went Well
- Nailed the race trace immediately, chose consistency over availability with right justification.
- Challenged "what did the ledger buy if we're back to row-locks?" — led to auditability/recoverability distinction (staff-level skepticism).
- Derived credits-don't-need-the-lock asymmetry mostly independently.
- Deadlock lock-ordering: cold, no hint.

---

## Area 12: eBay Auction (Oct 2026)

### Conceptual Gaps (now fixed — verify under pressure)
1. **Missing "create the entity" FR.** Jumped to bidding/viewing, forgot auction creation. Rule: always ask "what creates the thing other FRs operate on?"
2. **FR/NFR blending.** Mixed durability (NFR) and rejection logic (business rule) into FRs. FRs = what users do. NFRs = system qualities. Business rules live inside FRs.
3. **Consistent hashing for bid routing.** Proposed routing all bids for an auction to same server. Unnecessary — DB handles consistency via OCC. Stateless services don't need sticky routing.
4. **Math error on SSE fan-out.** Calculated 15K × 10M updates/sec. 15K is TOTAL across all auctions, not per-auction. Fan-out is per-auction.

### Things That Went Well
- Correctly identified OCC as the right concurrency model (low contention on bids).
- Correctly ordered write path: DB commit before Redis publish (write unrecoverable store first).

---

## Area 12: Robinhood (Oct 2026)

### Conceptual Gaps (now fixed — verify under pressure)
1. **ZooKeeper for message routing (RECURRING).** Proposed ZooKeeper to track which servers want which symbols. ZooKeeper = coordination, not message routing. Redis Pub/Sub is purpose-built. Flagged in Areas 5, 7, 2, now also 12.
2. **SQL on real-time hot path.** Proposed DB query on every price tick to find subscribers. Should be in-memory HashMap — ns lookup, not ms DB query.
3. **Consistent hashing for stateless reconnect.** Proposed consistent hashing for SSE server recovery. Unnecessary — servers are stateless, HashMap rebuilt on reconnect. Round-robin + sticky sessions suffices.
4. **Confused sync and async exchange interfaces.** Mixed up which interface returns fill status. Sync API = acknowledgment only. Fills arrive via async trade feed.
5. **Missing lifecycle actions.** Only listed "place order," missed "cancel." Rule: always ask what lifecycle actions exist beyond create.
6. **Arithmetic error.** 100M/86400 = "hundred" per second. Should be ~1,150/sec. Double-check division.
7. **"Waiting" model for fills.** Thought Order Service blocks until fill. HTTP cycle completes at submission. Fills arrive asynchronously at Trade Processor.

### Things That Went Well
- Good grasp of broker vs exchange separation.
- Correctly identified sync dispatch necessity (<200ms SLA).

---

## Area 4: Social Feed / Instagram (Nov 2026)

### Conceptual Gaps (now fixed — verify under pressure)
1. **Staleness window too aggressive.** Proposed 2 seconds. Corrected to 1–2 minutes. 2 seconds forces real-time push architecture. Apply "cost of stale read" before naming a number.
2. **Jumped to sharding before naming the bottleneck (RECURRING).** Started reasoning about partition strategies before calculating actual read amplification. Each user-visible read fans out to ~1,000 index lookups. User QPS ≠ DB QPS.
3. **Tried selective scatter for unpredictable virality.** Suffix/scatter works for predictable hotness (Ad Click campaigns, Starbucks wallet). Unpredictable virality (viral post) needs full replication. Decision rule: predictable → scatter, unpredictable → replicate.
4. **Storage math inconsistency.** Didn't distinguish media from metadata. Metadata = ~600GB/day, media = ~200TB/day — orders of magnitude apart, different stores.
5. **Missing GSI on Post table.** Forgot the creatorId + createdAt GSI that enables the fan-out-on-read path for celebrities.
6. **S3 notification routing.** Said S3 sends notification back to Post Service. Corrected: S3 event goes to a separate background worker, not Post Service.
7. **Follower lookup in wrong component.** Placed "get followers" in Post Service. Belongs in fan-out worker. Post Service stays thin.

### Things That Went Well
- Good understanding of fan-out-on-write vs fan-out-on-read tradeoff.
- Correctly identified the celebrity threshold as a tunable knob.

---

## Area 2: News Aggregator (Nov 2026)

### Conceptual Gaps (now fixed — verify under pressure)
1. **RSS is pull, not push.** Described publishers "pushing via RSS." RSS is a pull mechanism (poll feed URLs). Webhooks are push.
2. **Breaking news detection logic backwards.** Proposed counting dedup rejections as a breaking news signal. High dedup rejection = same content submitted many times, not importance. Breaking news = temporal burst of *different* articles on same topic.
3. **Cache topology over-complexity.** Proposed separate Redis keys for region+genre, separate storage for breaking news. Simpler: one sorted set per region, in-memory filter.
4. **Dual-write instinct.** Described writing to DB "and also to cache." Recognized the dual-write problem when prompted and correctly identified CDC.
5. **QPS estimation too low.** Divided DAU by 86,400 without accounting for multiple refreshes per user per day. Corrected to 10× multiplier.
6. **Redis scaling: shard vs replicate confusion.** Said "shard by region" for spike handling. Sharding isolates but doesn't help when 10M users hit the same shard. Read replicas solve within-region throughput. Partition for independence, replicate for throughput.
7. **Kafka consumer group model confusion.** Mixed up partition-to-consumer assignment (within group) with cross-group independence.
8. **SQL weakness.** Needed teaching on INSERT ON CONFLICT, index-backed range scans, cursor pagination mechanics.

---

## Area 21: Job Scheduler (Nov 2026)

### Conceptual Gaps (now fixed — verify under pressure)
1. **Redis cache before atomic claim (RECURRING).** Reached for cache optimization before naming the fundamental contention mechanism. The bottleneck is two workers racing to claim the same task — solved by atomic UPDATE, not caching.
2. **Storage math: power-of-ten slip.** 10^9 × 250 = 250 GB, not 2.5 TB. Common error — double-check division in interviews.
3. **Single table for jobs + executions.** Needed prompting to arrive at two-table split. Key insight: recurring jobs need the row "unoccupied" to schedule the next run.
4. **Scheduler polling wrong table.** Initially unclear on which table the Scheduler polls. Resolution: Jobs table owns next_run_at, Scheduler polls Jobs and creates Execution rows.

---

## Area 7: Confluence Top-K (Nov 2026)

### Conceptual Gaps
*(No major wrong turns — this was a clean session.)*

### Things That Went Well
- Caught Redis memory blowup for per-user exclusion sets before being prompted.
- Challenged Kafka introduction for real-time, correctly reasoning write volume didn't justify it.
- Strong unprompted cross-area connections: Bloom filter ↔ Tinder dedup, bucketed counters ↔ YouTube Top-K.
- **Applied "name the bottleneck with calculations before reaching for the heavier tool" correctly** — both for Bloom filter decision and for rejecting Kafka. Shows strong improvement on the most persistent weak area.

---

## Area 2: Price Tracker / CamelCamelCamel (Nov 2026)

### Conceptual Gaps (now fixed — verify under pressure)
*(Session notes show mostly clean execution with concept-first teaching. No major wrong turns recorded.)*

### Anti-Patterns Avoided
1. Avoided synchronous chain (making extension wait for full pipeline).
2. Avoided polling where events exist (CDC instead of 2-hr cron).
3. Avoided dual-write (CDC over Postgres+Kafka independent writes).

### Staff-Level Gaps Identified (not wrong turns — knowledge gaps for depth)
1. Amazon anti-scraping countermeasures (CAPTCHAs, IP blocking, rotating proxies).
2. Extension data privacy (behavioral data anonymization).
3. Page structure changes (extraction failure monitoring).

---

## Cross-Session Recurring Pattern Summary (Updated Dec 2026)

### #1 (MOST PERSISTENT): "Reach for heavier/distributed tool before naming the bottleneck"
Flagged in: Area 18 (cache for Yelp), Area 7 (cache before bottleneck), Area 5 (ZooKeeper on single server), Area 2 (lock vs Lua), Area 13-Ticketmaster (Kafka for virtual queue, ES+CDC for view, CDC for lock cleanup), Area 12-Robinhood (ZooKeeper for routing), Area 11-Wallet (CDC→ES before consistency check), Area 4-Social Feed (sharding before QPS calc), Area 21-Job Scheduler (cache before atomic claim).
**Counter-discipline:** Name the exact resource/algorithmic bottleneck first → check whether the tool addresses it → check whether the cheaper tool suffices.
**Improvement trend:** Confluence Top-K and Price Tracker sessions show this discipline being applied correctly without prompting. Pattern is internalized but needs pressure-testing in mocks.

### #2: Vocabulary imprecision under pressure
Flagged in: Area 18 (UPDATE vs INSERT), Area 7 (QPS vs index), Area 5 (consistent vs guaranteed delivery), Area 13-Ticketmaster (OCC + pessimistic blended), Area 13-Hotel (atomic conditional vs OCC), Area 12-eBay (FR/NFR blending).
**Fix:** Practice stating the precise term cold. Pick one vocabulary set and stick with it.

### #3: Estimation errors
Flagged in: Area 12-Robinhood (dropped a zero), Area 21-Job Scheduler (power-of-ten slip), Area 2-News Aggregator (missing refresh multiplier), Area 4-Social Feed (user QPS ≠ DB QPS).
**Fix:** Always double-check division. State the formula before computing. Distinguish user-visible QPS from internal DB QPS.

### #4: Missing entity / lifecycle actions in requirements
Flagged in: Area 12-eBay (forgot auction creation), Area 12-Robinhood (forgot cancel order), Area 13-Hotel (skipped clarifying questions).
**Fix:** Always ask: "What creates the entity?" and "What lifecycle actions exist beyond create?"

### #5: Dual-write instinct (improving)
Flagged in: Area 2-News Aggregator (write DB and cache), Area 11-Wallet (Kafka after commit).
**Improvement:** Now consistently identified and self-corrected when prompted. CDC as the solution is well-internalized.
