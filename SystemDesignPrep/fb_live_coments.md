# FB Live Comments — System Design Notes

## 1. Problem Statement

Design Facebook Live Comments: a feature that lets viewers post comments on a live video feed, see a continuous stream of new comments from other viewers in near-real-time, and scroll back to see comments made before they joined.

---

## 2. Functional Requirements

**In Scope**

1. Viewers can post comments on a live video feed.
2. Viewers can see new comments being posted while watching (real-time stream).
3. Viewers can see comments made *before* they joined (historical backfill / infinite scroll).

**Out of Scope**

- Replying to comments (threaded comments).
- Reactions on comments (likes, emojis, etc.).

---



## 3. Non-Functional Requirements

**In Scope**

1. **Scale** — millions of concurrent live videos, thousands of comments/sec per video.
2. **Availability > Consistency** — eventual consistency is acceptable (AP system).
3. **Low latency** — end-to-end comment broadcast < 200ms under typical network conditions (the human perceptual real-time threshold).

**Out of Scope**

- Security / authorization for posting.
- Content moderation (spam, hate speech, integrity).

---



## 4. Core Entities


| Entity                      | Key Fields                                                   | Notes                                                                                                                                    |
| --------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **Comment**                 | `commentId`, `liveVideoId`, `userId`, `message`, `createdAt` | Stored in DynamoDB. `commentId` is monotonic (Snowflake-style) and serves **three** purposes: sort key, pagination cursor, SSE event ID. |
| **LiveVideo**               | `liveVideoId`                                                | Partition key for comments + consistent-hash key for L7 load balancer.                                                                   |
| **User (Viewer/Commenter)** | `userId`                                                     | Auth out of scope.                                                                                                                       |


---



## 5. APIs


| Method + Endpoint                                                | Purpose                                                                                                             | Key Params           | Response                     |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | -------------------- | ---------------------------- |
| `POST /comments/:liveVideoId`                                    | Post a new comment                                                                                                  | body: `{ message }`  | `{ commentId, createdAt }`   |
| `GET /comments/:liveVideoId?cursor={last_comment_id}&pageSize=N` | Paginated historical fetch (infinite scroll up)                                                                     | `cursor`, `pageSize` | N comments older than cursor |
| `GET /comments/:liveVideoId/stream` *(SSE)*                      | Subscribe to live comments. Each event tagged with `commentId` as event ID. Reconnects send `Last-Event-ID` header. | —                    | Stream of new comments       |
| `GET /comments/:liveVideoId?since={last_comment_id}&limit=N`     | Explicit catch-up after disconnect (bounded, e.g. last 5 min)                                                       | `since`, `limit`     | Missed comments since cursor |


---



## 6. Back-of-the-Envelope Estimation (BOTE)

> ⚠ No explicit BOTE handed over in the problem. Anchors below are collected from NFRs and deep dives — enough to justify the architecture.


| Number                                                            | Source | → Implication                                                             |
| ----------------------------------------------------------------- | ------ | ------------------------------------------------------------------------- |
| Millions of concurrent live videos                                | NFR    | Per-video sharding; no global broadcast                                   |
| Thousands of comments/sec per video                               | NFR    | Hot-video write path; can't serialize                                     |
| <200ms end-to-end                                                 | NFR    | Push not poll → SSE (DD1)                                                 |
| ~100k SSE conns per modern server (CPU/mem/file-descriptor bound) | DD2    | Horizontal scaling of Realtime Messaging Servers                          |
| Mega-stream: ~5,000 comments/sec                                  | DD2    | 20 visible msgs × ~4ms each → humans can't read → sampling/CDN acceptable |
| Mega-stream threshold: ~100k viewers **or** ~500 cps              | DD2    | Trigger mode-flip SSE → CDN                                               |
| Sampling rate: 50% @ 100 cps → 1–2% @ 5000 cps                    | DD2    | Each viewer sees a roughly constant readable rate                         |
| Replay window: last ~5 min (or ~100 msgs)                         | DD3    | Bounds Redis recent-comments cache; caps catch-up payload                 |


**Common misconception flagged**: 65,535 is the *port* range, **not** a connection cap. A TCP connection is keyed by (src IP, src port, dst IP, dst port), so a single listening port can hold hundreds of thousands to millions of conns with proper OS tuning.

---



## 7. High-Level Design



### Components


| Component                                       | Role                                                                                                                                                                                                |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Client (Commenter / Viewer)**                 | Same app. POSTs writes; opens SSE for live feed (or polls CDN in mega-stream mode); GETs cursor for history; tracks last-seen `commentId` locally for reconnect catch-up.                           |
| **Comment Management Service**                  | Stateless. Handles writes and historical reads. On write: persists to DynamoDB, publishes to Pub/Sub, updates recent-comments cache.                                                                |
| **Realtime Messaging Servers**                  | Long-lived SSE connection holders. Stamp each SSE event with `commentId` as the event ID. On reconnect, replay from Redis recent-comments cache. Scale independently from writes (reads >> writes). |
| **Pub/Sub (Redis)**                             | Fan-out channel layer between writers and Realtime Messaging Servers. Channels: `hash(liveVideoId) % N`.                                                                                            |
| **Recent-Comments Cache (Redis)**               | Per-video ring buffer of last ~5 min of comments. Shared so any Realtime server can replay for any video.                                                                                           |
| **L7 Load Balancer (NGINX / Envoy)**            | Consistent hashing on `liveVideoId` → co-locates viewers of the same video on the same Realtime server.                                                                                             |
| **Comments DB (DynamoDB)**                      | Durable store. PK `liveVideoId`, SK `commentId`. AP, scales horizontally, native key-based queries.                                                                                                 |
| **Snapshot Service + CDN** *(mega-stream only)* | Periodic (~1s) snapshots of recent comments served via CDN edge.                                                                                                                                    |




### Why DynamoDB

- Comments are simple records — no joins, no multi-row transactions.
- AP-friendly (matches NFR).
- Key-based queries fit cursor pagination natively.
- (Postgres/MySQL also viable, but partitioning at this scale costs more effort.)



### Data Flow per Functional Requirement

**FR1 — Post a comment**

```
Client → POST → Comment Mgmt Service → DynamoDB
                              ↓
                       publish(hashed channel)
                              ↓
                       write into Redis recent-comments cache
```

**FR2 — See new comments in real-time**

- **Standard videos:** SSE via Realtime Messaging Servers; events stamped with `commentId` as event ID.
- **Mega-streams:** CDN snapshot polling (~1s).
**FR3 — Historical comments (infinite scroll up)**
- **Cursor pagination** on DynamoDB:
  ```
  KeyCondition:   liveVideoId = :vid AND commentId < :cursor
  ScanIndexForward: false
  Limit:          pageSize
  ```

**Reconnect / catch-up** (cross-cutting — see DD3)

- **SSE auto-reconnect:** browser sends `Last-Event-ID: <commentId>`; server reads recent-comments cache, replays missed, resumes live stream.
- **Explicit HTTP catch-up:** client tracks `lastCommentId` in local storage; on long disconnects, calls `GET ?since=...&limit=100` before re-opening SSE.



### Architecture diagram

```
                       ┌──────────────────┐
   Commenter ──POST──▶│ Comment Mgmt Svc │──put──▶ DynamoDB
                       └──┬────────────┬──┘
                          │            │
        publish (channel) │            │ write recent buffer
                          ▼            ▼
                  ┌──────────────┐  ┌──────────────────────┐
                  │ Pub/Sub      │  │ Redis Recent Cache   │
                  │ (Redis)      │  │ (per-video ring buf, │
                  └──────┬───────┘  │  last ~5 min)        │
                         │subscribe └──────────┬───────────┘
                         ▼                     │ read on reconnect
   ┌───────────────────────────────────────────┴───────┐
   │ Realtime Messaging Servers (N replicas, SSE conns)│
   └──────────────────────────┬────────────────────────┘
                              │ SSE (events tagged w/ commentId)
   Viewer ── L7 LB (consistent hash on liveVideoId) ──┘
        ↳ on reconnect: Last-Event-ID header OR explicit GET ?since=
 
   (Mega-stream branch — kicks in at ~100k viewers / 500 cps)
   Ring buffer ─▶ Snapshot every ~1s ─▶ CDN ─▶ Viewer polls
```



### Offset vs Cursor Pagination — why cursor


| Aspect                  | Offset                                         | **Cursor** *(chosen)*                     |
| ----------------------- | ---------------------------------------------- | ----------------------------------------- |
| DB cost                 | Counts / skips rows up to offset               | O(1) seek via indexed cursor              |
| Stability under inserts | New comments shift offset → duplicates / skips | Cursor pinned to a specific item → stable |
| Fit with DynamoDB       | Awkward                                        | Native key-based query                    |
| Scales with volume      | Degrades                                       | Constant                                  |


---



## 8. Deep Dives



### Deep Dive 1 — Real-time broadcast: push to viewers

**Problem.** The <200ms NFR rules out polling. Approximating real-time via polling would require sub-second intervals → massive load with mostly-empty responses + huge DB churn.

**Options considered.**


|                          | **WebSockets**                                            | **SSE** *(chosen)*                                                               | **Polling** *(rejected)* |
| ------------------------ | --------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------ |
| Direction                | Full duplex (client ↔ server)                             | Server → client; client→server via plain HTTP                                    | Pull only                |
| Transport                | Custom protocol over upgraded TCP                         | Standard HTTP                                                                    | Standard HTTP            |
| Fit when reads >> writes | Overkill — duplex channel wasted on viewers who only read | Perfect — POST is rare, stream is hot                                            | Wasteful                 |
| Complexity               | Higher (ping/pong, reconnect)                             | Lower (browser auto-reconnect built in)                                          | Trivial but fails NFR    |
| Infra gotchas            | LBs usually fine                                          | Some proxies buffer streamed responses; browser cap on concurrent SSE per domain | None                     |


**Decision: SSE.** The deciding factor is **read/write asymmetry**: most viewers never post — they only read. A full-duplex WebSocket is overhead a passive viewer never uses. SSE keeps the rare write path on a normal `POST` and gives the hot read path efficient one-way streaming.

**Trade-offs accepted.**

- Must configure infra (LBs, proxies) to disable buffering on streamed responses.
- Browser's per-domain SSE limit affects users watching multiple lives simultaneously.
- Long-lived connections complicate monitoring → need heartbeats + connection metrics.
**Cross-reference.** Identical reasoning appears in `online-auction-notes.md` DD #3 (SSE for max-bid push) and `ticketmaster-notes.md` DD #3 (SSE for seat-map updates). The pattern is universal for unidirectional broadcasts with passive viewer majorities.

---



### Deep Dive 2 — Scaling to millions of concurrent viewers

**Problem.** A single SSE server caps at ~100k connections (CPU/mem/file-descriptor bound). Millions of viewers ⇒ horizontal scaling. But spreading viewers across many Realtime Messaging Servers creates a **coordination problem**: a comment written via Server 1 must reach UserB connected to Server 2.
 

#### Part 1 — Server Coordination

Three approaches considered:

**A. Simple Pub/Sub (one channel)**

- Every Realtime server subscribes to one global channel; every comment lands on every server.
- ❌ Each server processes comments for videos none of its viewers care about — wasted CPU at FB scale.
**B. Partitioned Pub/Sub + L7 LB consistent hashing** *(chosen)*
- Channels = `hash(liveVideoId) % N` (one channel per video would be infeasible with Kafka-like systems).
- **L7 LB uses consistent hashing on** `liveVideoId` so all viewers of one video land on the same Realtime server → that server subscribes to fewer channels.
- Alternative coordination: dynamic `liveVideoId → server` map in Zookeeper (more flexibility, more ops).
- ⚠ Subscriptions must be updated when viewer composition or cluster size changes.
**C. Dispatcher Service (inverted model)**
- Replace pub/sub with a Dispatcher that knows which Realtime server holds which video's viewers.
- Comment Mgmt Service asks Dispatcher → Dispatcher pushes directly to the right Realtime servers.
- Heartbeats + registration keep the map fresh; multiple Dispatcher replicas share state via Zookeeper/etcd.
- ✅ Centralized routing logic; supports fancy rules (load-aware routing).
- ❌ Map staleness during viral spikes; coordinated cache invalidation across Dispatcher replicas.
**Decision: B (Pub/Sub + L7 consistent hash).** Easier in an interview, fewer corner cases. Mention C as an alternative for staff-level discussion.

**Pub/Sub tech choice — Redis over Kafka:**


|                                                | Kafka     | **Redis Pub/Sub** *(chosen)*                                                                                            |
| ---------------------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------- |
| Scale / durability                             | Excellent | OK                                                                                                                      |
| Latency                                        | Higher    | Very low                                                                                                                |
| Dynamic subscriptions (users switching videos) | Painful   | Native                                                                                                                  |
| Fire-and-forget                                | Durable   | Lossy — **but fine here** because DynamoDB is the source of truth and the catch-up mechanism (DD3) backstops any losses |


**Cross-reference.** Identical Pub/Sub fan-out pattern as `online-auction-notes.md` DD #4 ("100M+ SSE connections can't sit on one server") and `ticketmaster-notes.md` DD #3. **This is the canonical solution for multi-server SSE.**
 

#### Part 2 — Mega-streams (World Cup / Super Bowl tier)

**Problem.** At ~5,000 comments/sec, 20 visible messages × ~4ms each — humans can't read. Traditional "deliver every comment with low latency" goals stop mattering; users experience the *vibe*, not the conversation. This is the **hot partition / celebrity problem** (see `dealing-with-contention.md`) — concentrated load on a single entity that sharding alone can't fix.

**A. Sampling**

- Adaptive sampling rate inversely scaled with velocity: 50% @ 100 cps → 1–2% @ 5000 cps. Each viewer sees a roughly constant readable stream.
- Smart prioritization: comments from followed accounts, verified accounts, comments getting reactions.
- ✅ Drastically cuts fan-out load.
- ❌ Still maintains millions of SSE conns — infra cost remains substantial.
**B. CDN snapshot (pull-based)** *(staff-level answer)*
- Server keeps a ring buffer of last 100–200 comments per mega-stream.
- Every ~1s, snapshot → push to Redis / CDN origin → CDN edge caches.
- Client **polls the CDN** every ~1s instead of holding SSE.
- Client smooths arrivals: animates new comments spaced over the polling interval, using their timestamps so it feels organic (not a janky dump).
- Mode-flip trigger: > 100k viewers **or** > 500 cps → switch SSE → CDN. Use **hysteresis** to avoid flapping near the boundary.
- ✅ Leverages CDN, which is literally built to serve the same blob to millions.
- ❌ Latency rises to 1–2s — accepted because individual comments don't matter at this scale.
- ✅ **Read-your-own-write** handled client-side: optimistically insert your own comment locally; CDN catches up later.
**Decision.** Default → Pub/Sub + L7 LB. Mega-stream → CDN snapshot, with sampling as a middle ground. Recognizing that the **requirements themselves change at extreme scale** is the staff-level insight.

**Cross-reference.** Same "use CDN for read-heavy hot content" pattern as `youtube-notes.md` (segments + manifest cached at CDN edge). Snapshot is an immutable cacheable blob — no different from a video thumbnail.

---



### Deep Dive 3 — Handling disconnections & missed comments

**Problem.** Mobile networks are flaky: backgrounding, tunnels, WiFi↔cellular handoffs. Users should catch up on missed comments without losing their place.

**Options considered.**


|                            | **A. Do nothing** *(rejected)*  | **B. SSE Last-Event-ID** *(foundation)*                                                                                     | **C. Client-tracked + explicit HTTP catch-up** *(chosen, layered on B)*                                            |
| -------------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Mechanism                  | On reconnect, resume from "now" | Each SSE event carries `commentId` as event ID. Browser auto-reconnects with `Last-Event-ID` header → server replays missed | Client also stores `lastCommentId` in localStorage / mobile storage. On reconnect calls `GET ?since=...&limit=100` |
| UX after 5-sec WiFi hiccup | Visible hole in the feed        | Seamless replay                                                                                                             | Seamless replay + UX hooks ("You missed 47 comments — jump to live?", animate replay at 2–3× speed)                |
| Mobile background handling | Loses connection silently       | Reconnect costs round trips; mobile OS throttles bg conns anyway                                                            | Pre-emptively disconnect SSE before background; reconnect + catch up on foreground → battery-friendly              |
| Server-side state          | None                            | Needs access to recent history                                                                                              | Needs access to recent history                                                                                     |


**Decision.** Use **Last-Event-ID as the foundation** (it's built into SSE for free) and **layer client-tracked + explicit HTTP catch-up on top** for production-grade UX, mobile battery, and long-gap handling.

**Key supporting pieces.**

1. **Shared Redis recent-comments cache (~5 min ring buffer per video).**
  - After load balancing, a reconnecting viewer typically lands on a *different* Realtime server. Centralizing recent history in Redis lets any server replay for any video.
2. **Bounded replay.** Cap at ~5 min or N=100 messages. Past that → graceful degradation: "You missed a lot — jump to live."
  - Without bounds, an hour-disconnected user would get thousands of stale comments dumped on them at once.
3. **Dedup between SSE stream and HTTP catch-up.** During catch-up, fresh SSE events may also arrive. Client deduplicates on `commentId` and merges in order.
4. **Mobile-specific optimizations.**
  - Detect impending background → close SSE, record last `commentId`.
  - On foreground → HTTP catch-up first, then re-open SSE.

**Trade-offs accepted.**

- Extra Redis layer (write-through from Comment Mgmt Service; cache is best-effort since DynamoDB is source of truth).
- Client logic more complex (state machine: connected / catching-up / disconnected; dedup buffer).
**Cross-reference.** `online-auction-notes.md` DD #3 uses the same `Last-Event-ID + sharded history table` pattern. The lesson there ("Last-Event-ID + persistent history is the canonical SSE-reconnect pattern") applies one-for-one here.

---



## 9. Key Takeaways



### Interview-worthy points (problem-specific)

1. **Read/write asymmetry drives the SSE-over-WebSockets decision.** Most viewers never type → don't pay duplex overhead. State this proactively when justifying SSE.
2. **Cursor pagination is mandatory for fast-changing feeds.** Offset gets duplicates / skips under concurrent inserts and degrades with volume.
3. **Multi-server real-time push always needs a fan-out layer.** Pub/Sub (Redis) for cheap + lossy-OK, Kafka for durable + replayable. Use Redis here because DynamoDB + catch-up backstop any losses.
4. **Consistent hashing at the L7 LB co-locates subscribers** of the same topic on the same server → minimizes channel count per server and cross-node fan-out.
5. **At extreme scale, the NFRs themselves change.** Mega-stream latency target relaxes because humans can't process the firehose. Recognizing this is staff-level thinking.
6. **CDN snapshot for ultra-hot reads.** Immutable / near-immutable snapshots can be served from the same infra that already delivers video segments — no new infra needed.
7. **SSE's** `Last-Event-ID` **is the built-in reconnect tool**, but production needs **bounded replay + explicit HTTP catch-up + client dedup**.
8. **Shared Redis cache decouples reconnection from sticky routing** — viewers can reconnect to any server and still get continuity.
9. **A single monotonic ID can serve triple duty**: DynamoDB sort key + pagination cursor + SSE event ID. Pick a Snowflake-style ID and the rest follows.
10. **Fire-and-forget pub/sub is acceptable when a durable store + catch-up mechanism backstops it.** Don't pay for Kafka durability when the design already provides it elsewhere.



### Reusable patterns (cross-problem)


| Pattern                                                           | Where it appeared (this problem) | Reuse for                                                                                                                    |
| ----------------------------------------------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| **SSE > WebSockets for unidirectional broadcast**                 | DD1                              | Live scores, dashboards, presence, max-bid feeds (auctions), seat maps (ticketmaster)                                        |
| **Cursor pagination on monotonic ID**                             | FR3 (HLD)                        | Twitter feed, chat history, notifications, anywhere with high insert rate during pagination                                  |
| **L7 LB consistent hashing for subscriber co-location**           | DD2 Part 1                       | Any pub/sub-backed real-time service: chat rooms, collab editing, live dashboards                                            |
| **Pub/Sub fan-out (Redis) for multi-server push**                 | DD2 Part 1                       | Auctions (`online-auction-notes.md` DD #4), ticketmaster seat updates, every multi-server SSE/WS deployment                  |
| **CDN snapshot for read-heavy hot content**                       | DD2 Part 2                       | YouTube segment delivery, live scores, viral content fan-out, any "same data to millions" read path                          |
| **Mode-flip with hysteresis**                                     | DD2 Part 2                       | Adaptive caching, auto-scaling triggers, anywhere thresholds risk flapping                                                   |
| **Optimistic local insert for read-your-own-write**               | DD2 Part 2                       | Chat UIs, social posts, any system where the user expects to see their own writes immediately even before global propagation |
| **Last-Event-ID + bounded replay cache**                          | DD3                              | Auctions reconnect, any SSE service that survives flaky networks                                                             |
| **Same monotonic ID = sort key + cursor + event ID**              | Entities + APIs                  | Any append-only feed with both pagination and streaming                                                                      |
| **Hot partition / celebrity problem → change the delivery model** | DD2 Part 2                       | Ticketmaster's virtual waiting room, viral video CDN caching — same family of "sharding alone isn't enough" fixes            |




### Decision flow recap

```
"Push or poll?"
    → If reads >> writes and clients are mostly passive → SSE.
      Bidirectional? WebSocket. Otherwise polling fails on <200ms NFR.
 
"Multi-server push service with subscribers on different nodes?"
    → Pub/Sub fan-out. Redis for cheap+lossy-OK, Kafka for durable+replayable.
      Use Redis if the source of truth + a catch-up mechanism already exist.
 
"How to keep channel count manageable?"
    → hash(topic) % N channels. Combine with L7 consistent hashing on topic
      so viewers of the same topic co-locate → each server subscribes
      to fewer channels.
 
"Hot entity (mega-stream / celebrity) overwhelms even sharded design?"
    → Change the model, not the infra:
        a) Sampling (trade completeness for readability).
        b) CDN snapshot polling (trade latency for cacheability).
      Use hysteresis around the mode-flip threshold.
 
"Flaky-network reconnect?"
    → SSE Last-Event-ID as foundation
      + explicit HTTP catch-up endpoint (?since=...&limit=N)
      + shared Redis recent-comments cache (since LB → different server)
      + client-side dedup on commentId
      + bounded replay window with "jump to live" fallback.
 
"Read your own write under eventual consistency?"
    → Client-side optimistic insert. The author sees their own comment
      immediately; the global system catches up asynchronously.
```

