# WhatsApp / Chat System — Detailed Discussion (seed-into-context for deep dives)

**Area 5 (Chat / Messaging / Live Comments) · Sources: Hello Interview "WhatsApp" (Stefan Mai) + Alex Xu V1 Ch11**

Purpose: full narrative of the reasoning chain — every *why*, every wrong turn corrected,
every distinction — dense enough that re-pasting restores the whole mental model. Deep-dive
queue and pressure-test areas at the end.

---

## 0. Identity of the problem

"Deliver messages between users in real time, with guaranteed delivery even when recipients
are offline." At its core: a **two-layer architecture** problem — an ephemeral real-time
layer (Redis Pub/Sub + WebSocket) for instant delivery, and a durable persistence layer
(Inbox + Message table) as a guaranteed backstop. The entire design flows from the tension
between these two layers.

The unifying thread: **durability before delivery.** Every message is persisted before any
real-time push is attempted. If the real-time layer fails (dead connection, Redis node down,
network blip), the durability layer catches it. Neither layer alone is sufficient.

---

## 1. Requirements

### Functional Requirements
1. **Send and receive messages** — 1:1 and group chat (up to 100 participants).
2. **Real-time delivery** — online users see messages instantly.
3. **Offline delivery** — messages sent while a user is offline are delivered on reconnect
   (up to 30-day retention).
4. **Media attachments** — images, video, documents via presigned URLs to blob storage.

**Parked:** Read receipts, typing indicators, online presence / "last seen" (covered in
Deep Dive 4), end-to-end encryption, multi-device sync.

### Non-Functional Requirements
1. **Guaranteed delivery** — no message lost, even across offline periods.
2. **Low latency** — sub-500ms delivery to online users. [source: WhatsApp doc]
3. **Scale** — 2B total users, 200M concurrent, ~100K messages/sec.
4. **Minimal server-side retention** — messages deleted after delivery; 30-day max for
   undelivered. Server is a relay station, not an archive. [source: WhatsApp doc]
5. **Fault-tolerant** — no single point of failure; component failures don't lose messages.

### Key clarifications to ask in interview
- "1:1 and group, or just 1:1?" → Both; group capped at 100.
- "How many users?" → This unlocks the entire scaling story (200M concurrent → 200 servers).
- "How long do we store messages?" → 30-day TTL; shapes storage strategy.
- "Media support?" → Yes; text vs media is the architecturally interesting split (small
  payloads through chat path vs large binaries via presigned URLs).

### Back-of-envelope
```
Concurrent users:     200M
Connections/server:   ~1M WebSocket connections per Chat Server
Chat Servers:         200M ÷ 1M = ~200 servers

Messages/sec:         ~100K system-wide
                      (derived: ~50-100M DAU × 20 msgs/day ÷ 100K sec/day)

Fan-out write amplification:
  Avg recipients/msg: ~3 (mix of 1:1 + groups)
  Message table:      100K writes/sec (one per message)
  Inbox table:        ~300K writes/sec (one per recipient client)
  Total DB writes:    ~400K writes/sec

Daily storage:        100K msgs/sec × ~500 bytes × 86,400 sec ≈ ~4 TB/day
Steady-state (30d):   ~120 TB

Heartbeats:           200M ÷ 15 sec avg = ~13M pings/sec (local to Chat Servers)
```

---

## 2. Core Entities

| Entity | Key | Why it exists separately |
|---|---|---|
| **User** | userId | The person — profile, auth, preferences |
| **Client** | clientId (belongs to userId) | A specific device — holds a WebSocket, tracks its own delivery state |
| **Chat** | chatId | Container for conversation — 1:1 and group are the same structure (1:1 = chat with 2 participants) |
| **Message** | messageId (belongs to chatId) | The payload — text or media reference, sender, timestamp |

**Key insight:** 1:1 chats are NOT a special case — they're just chats with
`participants.length == 2`. One codepath handles both. [source: WhatsApp doc]

**Why Client exists separately from User:** Multi-device support. A User has a phone and
a laptop. Both need to receive messages independently. Inbox must be per-client, not
per-user — if phone ACKs and we delete the inbox entry, laptop never gets the message.
[source: WhatsApp doc]

---

## 3. API — WebSocket Commands

Both sides communicate over a persistent bidirectional WebSocket connection. No REST
endpoints for messaging — both sides push data anytime.

**Client → Server (user actions):**
- `createChat` — start a new conversation with participant list
- `sendMessage { chatId, content, attachmentId? }` — send to a chat, not to a user
- `modifyParticipants` — add/remove members from group
- `createAttachment { chatId, fileType, fileSize }` — get presigned upload URL
- `ack { messageId }` — confirm receipt of a message (critical for guaranteed delivery)

**Server → Client (events):**
- `newMessage` — someone in your chat sent a message
- `chatUpdate` — chat metadata changed (member added/removed, name changed)
- `ping` — heartbeat (detect dead connections)
- `presenceUpdate` — contact's online status changed (only while chat is open)

**Key design decision:** Match detection doesn't apply here like Tinder — but the `ack` is
the equivalent critical bidirectional command. Without ACKs, the server can't distinguish
"delivered successfully" from "pushed into a dead connection."

---

## 4. WebSocket Connection Lifecycle

**Step 1:** Client sends standard HTTP GET with `Upgrade: websocket` header.
**Step 2:** L4 Load Balancer forwards the entire TCP stream to one Chat Server.
**Step 3:** Chat Server responds 101 Switching Protocols — HTTP is done, same TCP
connection is now WebSocket.
**Step 4:** Bidirectional messaging flows over the persistent connection.

**Why L4 not L7:** After the upgrade, there's no HTTP to inspect — it's a raw byte stream.
L7 features have nothing to work with. L4 operates at TCP level, lower overhead.
[source: WhatsApp doc]

**Critical implication:** Client is **stuck to that Chat Server** for the life of the
connection. This is a **stateful binding**. Server holds the WebSocket in memory. If server
dies, connection dies. This is fundamentally different from stateless REST services (Yelp
LBS, Tinder API). [cross-link: Area 18 — stateless vs stateful contrast]

---

## 5. High-Level Architecture

### The Two-Layer Model (the architectural spine)

```
REAL-TIME LAYER (best-effort, ephemeral)
  Redis Pub/Sub · WebSocket push · In-memory connection map
  Fast but lossy — if it fails, inbox catches it

DURABILITY LAYER (guaranteed, persistent)
  Message table · Inbox table · ACK-based cleanup
  Slow but safe — every message written before delivery attempted
```

### Full Architecture
```
📱 Clients (phone, laptop)
    ↕ WebSocket (persistent, bidirectional)
L4 Load Balancer (TCP-level routing, transparent pipe)
    ↕
Chat Servers (stateful — ~200 servers, ~1M connections each)
  ├── In-memory map: userId → WebSocket connection
  ├── Subscribes to Redis Pub/Sub channels per connected user
  └── Reads/writes to Cassandra
    ↕
Redis Pub/Sub Cluster (~200 nodes, consistent hash by userId)
  ├── Per-user channels (1:1 + small groups < 25)
  └── Per-chat channels (large groups ≥ 25)
    ↕
Cassandra / DynamoDB (write-optimized, ~400K writes/sec)
  ├── Message table (PK: chatId, Sort: messageId)
  ├── Inbox table (PK: recipientClientId, Sort: messageId)
  ├── ChatParticipant (PK: chatId, Sort: userId)
  ├── UserChat (PK: userId, Sort: chatId) — denormalized reverse lookup
  ├── User table
  └── Client table (PK: userId, Sort: clientId)

Blob Storage (S3/GCS) + CDN — media attachments via presigned URLs
Push Notification (APNS/FCM) — offline delivery fallback
```

### Send Path — User A sends message to chat with User B
1. Server 1 receives `sendMessage` via WebSocket
2. Look up ChatParticipant table → find User B
3. **Persist first:** write to Message table + Inbox (per-client entries)
4. Return SUCCESS to User A
5. Publish to Redis channels: `user:B_phone`, `user:B_laptop`
6. Server 2 receives → pushes via WebSocket → waits for ACK
7. ACK received → delete inbox entry

**Durability before delivery.** If steps 5-7 fail, inbox catches it on reconnect.

### Reconnect Path — User B comes online after being offline
1. Client connects → L4 LB → any Chat Server (interchangeable)
2. Server subscribes to User B's Redis channels
3. Query Inbox table: all undelivered for B's client
4. Batch-fetch message content from Message table
5. Push all pending messages via WebSocket
6. Client ACKs each → delete inbox entries

---

## 6. Data Model — Six Tables

### Message Table
```
PK: chatId    Sort: messageId (time-sortable: Snowflake/ULID)
─────────────────────────────────
chatId, messageId, senderId, content, attachmentUrl, createdAt
TTL: 30 days
```
- One write per message (not per recipient)
- Query: "last 50 messages in this chat" — single partition reverse scan
- messageId is time-sortable so physical ordering = chronological ordering
  [source: Xu Ch11 — IDs must be unique AND sortable by time]

### Inbox Table
```
PK: recipientClientId    Sort: messageId
─────────────────────────────────
recipientClientId, messageId, chatId
TTL: 30 days
```
- One write PER RECIPIENT CLIENT (fan-out happens here)
- Query: "all undelivered for this client" — fires on every reconnect
- Deleted on ACK — high churn, lightweight pointer table (~50 bytes/row)
- Per-client, not per-user (multi-device support)
- Same index + record store pattern as Yelp's geo_index → business table
  [cross-link: Area 18]

### ChatParticipant Table
```
PK: chatId    Sort: userId
─────────────────────────────────
chatId, userId, role, joinedAt
```
- Fan-out lookup: "who is in this chat?" — fires on every sendMessage
- 100-person group = 100 rows in one partition

### UserChat Table (denormalized reverse lookup)
```
PK: userId    Sort: chatId
─────────────────────────────────
userId, chatId, lastMessageAt
```
- "What chats is User B in?" — fires when user opens app (chat list)
- Sorted by lastMessageAt for recency ordering
- Standard NoSQL denormalization: write duplication for fast reads both directions

### User Table
```
PK: userId
─────────────────────────────────
userId, displayName, phoneNumber, avatarUrl, createdAt
```

### Client Table
```
PK: userId    Sort: clientId
─────────────────────────────────
userId, clientId, deviceType, pushToken, lastConnectedAt
```
- "All devices for this user" — fires for inbox fan-out and push notifications

### Write amplification for one message to 50-person group
| Table | Writes |
|---|---|
| Message | 1 |
| Inbox | ~74 (49 users × ~1.5 devices avg) |
| **Total** | **~75 writes** |

At 100K messages/sec with 1:1 + group mix → ~400K total writes/sec → Cassandra/DynamoDB
territory. Postgres can't handle this.

---

## 7. Deep Dive 1: Media Delivery (Presigned URLs)

**Problem:** Sending a 5MB photo through the WebSocket occupies the connection (blocking
other messages for that user) and turns the Chat Server into a file transfer server
(consuming CPU/memory meant for routing millions of small messages).
[source: WhatsApp doc — "all three of these are bad for the same reason"]

**Solution — presigned URLs:**
1. Client sends `createAttachment` over WebSocket
2. Chat Server generates presigned upload URL (S3) → returns to client
3. Client uploads directly to blob storage via HTTPS (NOT through Chat Server)
4. Blob storage returns attachment ID
5. Client sends `sendMessage { chatId, content, attachmentId }` over WebSocket
6. Normal message flow — persist, inbox, pub/sub, deliver
7. Recipient downloads directly from blob storage / CDN

**Chat Server never touches the binary.** Only lightweight metadata flows through the
chat path. The heavy lifting (upload/download) goes directly between client and blob storage.

**CDN layer:** For group media (photo sent to 100 people), CDN caches the file at edge
nodes. First download pulls from S3, subsequent downloads from CDN edge. Without CDN:
99 people × 5MB = 495MB from S3. With CDN: 5MB from S3 + 490MB from edge.

**Upload failure:** If upload fails halfway, no message is sent. Client retries the upload.
The message and inbox entries are never created because step 5 (sendMessage) hasn't happened.

**Download authorization:** Presigned download URLs with TTL matching 30-day retention.
Expired links = no access. Only recipients have the URL (delivered through encrypted chat).

---

## 8. Deep Dive 2: Group Fan-Out + Adaptive Channel Switching

### Three approaches to cross-server routing (hop 2)

**Approach 1: Consistent hashing + direct server-to-server calls ("Good")**
- Each user deterministically assigned to a Chat Server via hash ring + ZooKeeper
- Server 1 computes hash(user_B) → Server 2, calls directly
- Problem: O(N²) server connections, thundering herd on rebalance, operational complexity
  [source: WhatsApp doc]

**Approach 2: Dispatcher service ("Great" alternative)**
- Centralized router maintains user→server mapping
- Chat Servers only talk to Dispatcher, not each other
- Problem: potential bottleneck/SPOF, coordination of mapping state
  [source: FB Live Comments doc]

**Approach 3: Redis Pub/Sub ("Great")**
- Per-user channels: each connected user = one channel
- Server subscribes on connect, unsubscribes on disconnect
- Sender publishes to recipient's channel → Redis delivers to subscribing server
- Channels are nearly free (in-memory pointers, no disk)
- **Inbox is the durability backstop** — Pub/Sub is best-effort only
  [source: WhatsApp doc]

### Why NOT Kafka per-user topics
Kafka topics carry ~50KB overhead each. 1B users × 50KB = 50TB+ just for empty topics.
Redis Pub/Sub channels are in-memory pointers — near-zero cost. We don't need persistence
(inbox handles that). [source: WhatsApp doc]

### Per-user vs per-chat channels

**Per-user channels** (default for 1:1 + small groups):
- 1 subscription per connected user → 1M users/server = 1M subscriptions
- Sender publishes to each recipient's channel individually
- For 80-person group: 79 publish operations per message
- At 50 msgs/sec in one group: 79 × 50 = 3,950 publishes/sec (hot server problem)

**Per-chat channels** (for large groups ≥ ~25):
- One channel per chat; servers subscribe when first local participant connects
- Sender publishes once to `chat:GroupXYZ`
- Redis delivers to ~10 subscribed servers (only those with participants)
- At 50 msgs/sec: 50 publishes/sec (vs 3,950)
- **80× less work on the publish side**

**Server subscription lifecycle for per-chat channels:**
- Server maintains local reference count per chat channel
- First participant connects → ref count 0→1 → subscribe
- Last participant disconnects → ref count 1→0 → unsubscribe
- Reference counts built organically from connections, no cold-start data to load

**Adaptive hybrid:**
| Group size | Strategy | Why |
|---|---|---|
| 1:1 + small (< 25) | Per-user channels | Fan-out is small; subscription overhead of per-chat not worth it |
| Large (≥ 25) | Per-chat channel | Fan-out publish cost dominates; one publish vs N |

Decision logic lives in the sender's Chat Server during sendMessage processing.

**"Waste" in per-chat channels:** Server with 1 participant receives all group messages but
only delivers to 1 user. But receive + check + deliver = microseconds. Negligible vs the
server's million other users. [source: WhatsApp doc]

---

## 9. Deep Dive 3: Connection Failure + Reconnection

### Detecting dead connections — Application-level heartbeats

TCP keepalive defaults to ~2 hours — useless for chat. Application-level heartbeats: server
sends `ping` every 10-30 seconds, client responds `pong`. 3 missed pings → declare dead
(~30-90 seconds). [source: WhatsApp doc]

**Dual purpose:** Detect dead connections AND keep the connection alive through mobile
carrier/corporate proxy idle-connection timeouts (30-60 seconds).

### The dead window — why the two-layer architecture exists

```
T=0:00  Connection silently dies (train enters tunnel)
T=0:00  Server doesn't know — User B still in connection map
T=0:05  Message arrives → persisted to Message + Inbox ← SAFE
T=0:05  Published to user:B on Redis → Server pushes to dead WebSocket
T=0:05  Write goes into OS TCP send buffer (kernel doesn't know it's dead either)
        No ACK arrives → inbox entry stays
T=0:30  3 missed pings → declare dead → remove from map, unsubscribe from Redis
T=3:00  Client reconnects → new server → subscribe → drain inbox → deliver → ACK → cleanup
```

**This is the deepest justification for two layers.** The real-time layer (Pub/Sub + WS push)
is best-effort — it can silently fail during the dead window. The durability layer (Inbox +
ACK) is the guarantee. Neither alone is sufficient.

### Thundering herd on server crash

Server crash → 1M clients detect dead connection at same time → all reconnect simultaneously.

**Fix: Jittered reconnect delay on the client.**
```
reconnect_delay = random(0, 30 seconds)
1M reconnects spread over 30 seconds = ~33K/sec (manageable)
vs 1M in 2 seconds (catastrophic)
```

Exponential backoff with jitter on failed retries:
```
Attempt 1: wait random(0, 1s)
Attempt 2: wait random(0, 2s)
Attempt 3: wait random(0, 4s)
... up to cap (30s)
```

**Must be client-side** — server is dead, can't tell clients to slow down. Baked into client
app before failure happens. [general — industry standard, used by AWS SDKs, gRPC]

**Safe to be slow:** Inbox makes reconnection timing irrelevant to correctness. Whether
user reconnects in 1 second or 30 seconds, their messages are waiting.

---

## 10. Deep Dive 4: Online Presence / Last Seen

### The scaling problem with naive push

```
200M users × 5 status changes/day × 300 friends to notify
= 300B notifications/day = 3,000,000/sec
Most are wasted — recipients aren't looking at the sender's chat.
```

### The hybrid model (push + pull)

**Pull** — when User C opens chat with User B, one-time query: "is B online? Last seen?"
**Push** — while chat is open, presence updates piggybacked on existing WebSocket. No new
connection needed. When User C closes the chat, stop pushing.

**Numbers for hybrid:**
```
Pull (chat open):     200M users × 20 opens/day ÷ 100K sec = ~40K lookups/sec
Push (transitions):   1B events/day × ~3 watchers avg ÷ 100K sec = ~30K pushes/sec
Total: ~70K ops/sec   (vs 3M/sec naive push or 13M/sec pure pull)
```

### Presence storage — Redis hash per user
```
Key: presence:{userId}
Fields: status (online/offline), lastSeen (timestamp), serverId
```

**Only write on status transitions** (connect, heartbeat timeout, explicit close) — ~5 writes
per user per day. NOT on every heartbeat (which would be 20M writes/sec). The heartbeat's
primary job is dead connection detection, not presence tracking.

### Large group presence — don't push at all
| Group size | Presence behavior |
|---|---|---|
| 1:1 | Full: "online" / "last seen 5m ago" |
| Small (< 25) | Full for each member |
| Large (≥ 25) | Aggregate only: "48 online" — polled every 30-60s |
| Very large (≥ 1000) | No presence, or "1.2K members" |

**Meta-lesson:** At extreme scale, the requirements change. Same as FB Live Comments
mega-stream sampling. [cross-link: Area 5 — FB Live Comments]

---

## 11. Deep Dive 5: Scaling Pressure Tests (10× to 2B concurrent)

### The four-question framework per component
1. What **resource** is it bounded by?
2. Does load scale with **users, data, or density**?
3. Does it scale **horizontally**?
4. Failure mode: **gradual or cliff**?

### 10× numbers
```
Concurrent:    200M → 2B
Chat Servers:  200 → 2,000
Messages/sec:  100K → 1M
DB writes/sec: 400K → 4M
Redis nodes:   200 → 2,000
Storage:       4 TB/day → 40 TB/day (steady-state: ~1.2 PB)
```

### Component-by-component

| Component | Rating | Bounded by | Scales with | Concern at 10× |
|---|---|---|---|---|
| L4 Load Balancer | 🟢 | Network + connections | Users | Cloud-managed, transparent |
| Chat Servers | 🟢 | Memory (connections) + CPU | Users | Clone freely; interchangeable |
| Redis Pub/Sub | 🟡 | CPU (single-threaded) + memory | Users | Connection fan-out: 2K servers × 2K Redis nodes |
| **Cassandra** | **🟡** | **Disk I/O + CPU (compaction)** | **Users + data** | **Compaction pressure from Inbox churn (tombstones); 1.2 PB storage** |
| Blob/CDN | 🟢 | Storage cost | Users | Money problem, not engineering |
| Push (APNS/FCM) | 🟢 | External service | Users | Batch + rate-limit per user |

### Cassandra compaction — the sneaky risk

Inbox table has extremely high churn: rows inserted on send, deleted on ACK. Cassandra
deletes write tombstone markers; actual removal during compaction. At 4M writes/sec with
high delete rate, compaction must keep up or:
- Tombstones accumulate → reads slow down
- SSTable count grows → more disk I/O per read
- Gradual degradation (not cliff) — latency creeps over days/weeks

Fix: LeveledCompactionStrategy (better for high-delete workloads), CPU headroom for
compaction, monitor compaction lag as leading indicator.

### Key insight for interview

"Nothing here requires an architectural change at 10×. The two-layer architecture — ephemeral
Pub/Sub for real-time, durable Inbox for guarantee — makes horizontal scaling clean. Every
stateful concern is bounded per-user, every component can fail independently without losing
data. The areas needing most attention are Cassandra compaction tuning and Redis cluster
connection fan-out — operational challenges, not redesigns."

---

## 12. Design Decisions Summary

| Decision | Choice | Why |
|---|---|---|
| Protocol | WebSocket over L4 LB | Bidirectional; L4 lower overhead than L7 for persistent connections |
| Cross-server routing | Redis Pub/Sub | Near-zero cost channels; inbox as durability backstop; avoids O(N²) direct calls |
| Channel partitioning | Per-user (default) + per-chat (≥ 25) | 1:1 dominant = 1 sub/user; large groups = 1 publish vs N |
| Write ordering | Persist BEFORE real-time delivery | Guaranteed delivery requires message to survive regardless of recipient state |
| Database | Cassandra / DynamoDB | ~400K writes/sec; write-optimized; native TTL; partition-key-based |
| Message vs Inbox tables | Separate tables | Different access patterns, different keys (chatId vs recipientClientId) |
| Media delivery | Presigned URLs to blob storage | Keep binary off chat path; CDN for group downloads |
| Dead connection detection | Application-level heartbeats (10-30s) | TCP keepalive too slow (2hrs); also keeps connection alive through middleboxes |
| Reconnect resilience | Client-side jittered exponential backoff | Prevent thundering herd; safe because inbox holds all missed messages |
| Presence model | Hybrid push + pull | Push only to users with chat open; pull on chat open; 70K ops/sec vs 3M/sec naive |
| Server assignment | Round-robin (NOT consistent hashing) | State rebuilds in ms; servers interchangeable; no rebalancing on failure |

---

## 13. Cross-Area Links

| Concept | Area | Connection |
|---|---|---|
| Consistent hashing | 15 (NoSQL/KV) | Redis Pub/Sub cluster sharding by userId |
| Redis Pub/Sub internals | 15 | Channels, subscribers, fire-and-forget semantics |
| Nearby Friends | 18 (Location/Proximity) | Same per-user Redis Pub/Sub channel pattern, WebSocket push |
| Stateless vs Stateful | 18 (Yelp) | Chat Servers are stateful (connections); contrast with stateless LBS |
| Index + record store pattern | 18 (Yelp), 7 (Leaderboard) | Inbox → Message table = geo_index → business = Redis ZSET → MySQL |
| Write-optimized DB | 18 (Tinder) | Cassandra for high write volume; same choice as Tinder swipes |
| One access pattern, one store | 18 (Tinder) | Message table vs Inbox vs Presence Redis — each serves one query |
| Dealing with Contention | 23 | Per-client inbox avoids shared-row contention (like Yelp Option B) |
| Scaling Writes | 25 | Cassandra partitioning, fan-out write amplification |
| Real-time Updates | 22 | WebSocket vs SSE vs polling; hop-1 / hop-2 framework |
| ZooKeeper | 30 | Service discovery for consistent-hashing approach (not used in our design) |
| Notification | 3 | Push notifications (APNS/FCM) for offline users |
| Unique ID | 31 | Time-sortable messageId (Snowflake/ULID) |
| FB Live Comments | 5 | Broadcast variant; SSE; mega-stream sampling; contrast with 1:1 chat |
| Scaling framework | — | Four-question framework applied to all components |

---

## 14. Deep-Dive Queue (parked — drill later)

1. **Message ordering guarantees** — NTP timestamp ordering vs causal ordering vs vector
   clocks. When does "good enough" ordering break? What about clock skew?
2. **End-to-end encryption** — key exchange, how it changes the server's role (can't read
   messages), impact on search/moderation.
3. **Multi-device sync** — per-client inbox tracking, cur_max_message_id per device
   [source: Xu Ch11], what happens when a new device is added.
4. **Read receipts and typing indicators** — ephemeral signals, no persistence needed,
   pure pub/sub. How they differ from messages.
5. **Group admin operations** — leave/join/promote, how ChatParticipant + UserChat tables
   stay consistent under concurrent modifications.
6. **Message search** — full-text search across chat history. Where does Elasticsearch
   fit? CDC from Cassandra?
7. **FB Live Comments deep dive** — broadcast variant, SSE, mega-stream/celebrity problem,
   CDN snapshot delivery, cursor-based pagination.

## 15. Pressure-Test Areas (interviewer probes)

### A. Correctness
1. Message delivered to dead socket during dead window — walk the exact failure timeline.
2. User has 2 devices, phone ACKs but laptop was asleep — show per-client inbox prevents data loss.
3. Redis node dies — messages published to its channels vanish. How many users affected? Recovery path?
4. Cassandra write succeeds for Message but fails for Inbox — is the message lost? (No — but it might be delayed until reconnect inbox drain finds it.)

### B. Scaling
5. Connection fan-out: 2,000 Chat Servers × 2,000 Redis nodes — prove this is manageable.
6. Cassandra compaction falling behind on Inbox table — symptoms, detection, fix.
7. Hot group: 100 people, 50 msgs/sec — per-user vs per-chat channel math.
8. Server crash: 1M reconnects — walk the jittered backoff timeline.

### C. Design choices
9. "Why not Kafka per-user topics?" — 50KB/topic × 1B users math.
10. "Why Cassandra not Postgres?" — 400K writes/sec with fan-out.
11. "Why two tables (Message + Inbox) not one?" — different access patterns, different keys.
12. "Why L4 not L7?" — no HTTP to inspect after WebSocket upgrade.
13. "Why round-robin not consistent hashing for Chat Servers?" — state rebuilds in ms.

### D. Requirement mutations
14. "What if messages must be stored permanently (like Slack)?" — TTL removal, storage grows unbounded, need archival strategy.
15. "What if group size grows to 100,000 (community channels)?" — per-chat pub/sub breaks, need broadcast/sampling approach (FB Live Comments territory).
16. "What if you need message search?" — Elasticsearch + CDC pipeline.
17. "What if end-to-end encryption is required?" — server can't read content, inbox stores encrypted blobs, key exchange protocol needed.
