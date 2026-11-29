# WhatsApp / Chat System — Revision Notes

**Area 5 · Sources: Hello Interview "WhatsApp" + Alex Xu V1 Ch11**

One-liner: **Two-layer architecture** — ephemeral real-time layer (Redis Pub/Sub + WebSocket)
for instant delivery, durable persistence layer (Inbox + Message table) as guaranteed
backstop. Every message persisted before any real-time push attempted. If real-time fails,
inbox catches it. Neither layer alone is sufficient.

---

## Requirements
- **FR:** Send/receive messages (1:1 + group ≤ 100), real-time delivery, offline delivery
  (30-day retention), media attachments.
- **NFR:** Guaranteed delivery, sub-500ms latency, 2B users / 200M concurrent, minimal
  server-side retention (relay, not archive), fault-tolerant.

## Numbers (re-derive)
```
Concurrent: 200M   |  Connections/server: ~1M   |  Chat Servers: ~200
Messages/sec: ~100K
Fan-out writes: ~400K/sec (100K messages + ~300K inbox entries)
Storage: ~4 TB/day, steady-state ~120 TB (30-day TTL)
Heartbeats: ~13M pings/sec (local to Chat Servers, NOT hitting DB/Redis)
```

## Core Entities
- **User** (userId) — the person
- **Client** (clientId, belongs to userId) — a specific device; inbox is per-client
- **Chat** (chatId) — 1:1 and group are the same structure
- **Message** (messageId, belongs to chatId) — time-sortable ID (Snowflake/ULID)

## Protocol — WebSocket over L4 LB
- HTTP GET with `Upgrade: websocket` → 101 Switching Protocols → bidirectional pipe
- L4 not L7: after upgrade, no HTTP to inspect; L4 lower overhead
- Client stuck to one Chat Server for connection lifetime (stateful binding)
- Client → Server: sendMessage, createChat, ack, createAttachment, modifyParticipants
- Server → Client: newMessage, chatUpdate, ping, presenceUpdate

## Architecture
```
Clients ↔ L4 LB ↔ Chat Servers (~200, stateful, ~1M connections each)
                       ├── In-memory map: userId → WebSocket
                       ├── Redis Pub/Sub (per-user + per-chat channels)
                       └── Cassandra (Message + Inbox tables)
                   + Blob Storage/CDN (media) + Push Notification (APNS/FCM)
```

## Cross-Server Routing — Redis Pub/Sub (the "Great" solution)
- Per-user channels: `user:B` — server subscribes on connect, unsubscribes on disconnect
- Publish to recipient's channel → Redis delivers to subscribing server
- Channels are near-zero cost (in-memory pointers, no disk)
- NOT Kafka: 50KB/topic × 1B users = 50TB+ waste
- Inbox is the durability backstop — Pub/Sub is best-effort only

## Adaptive Channel Strategy
| Group size | Strategy | Publishes per message |
|---|---|---|
| 1:1 + small (< 25) | Per-user channels | N (one per recipient) |
| Large (≥ 25) | Per-chat channel | 1 (Redis delivers to subscribed servers) |

Per-chat subscription: server maintains local ref count per chat. Subscribe on 0→1,
unsubscribe on 1→0. Only servers with participants subscribe.

## Data Model — Six Tables
```
Message:          PK=chatId, Sort=messageId   — content; 1 write/msg; TTL 30d
Inbox:            PK=recipientClientId, Sort=messageId — pointer; 1 write/recipient; deleted on ACK
ChatParticipant:  PK=chatId, Sort=userId      — "who's in this chat?" (fan-out lookup)
UserChat:         PK=userId, Sort=chatId      — "what chats am I in?" (denormalized reverse)
User:             PK=userId                   — profile
Client:           PK=userId, Sort=clientId    — devices (push tokens, inbox fan-out)
```

## Send Path
1. Receive sendMessage via WS → 2. Look up participants → 3. **Persist first** (Message +
Inbox) → 4. Return SUCCESS → 5. Publish to Redis channels → 6. Recipient server pushes
via WS → 7. ACK received → delete inbox entry.

## Reconnect Path
1. Connect → L4 LB → any server → 2. Subscribe to Redis channels → 3. Query Inbox →
4. Batch-fetch from Message table → 5. Push all missed → 6. ACK → delete inbox entries.

## Media — Presigned URLs
- Client requests presigned upload URL over WS → uploads directly to S3 → sends message
  with attachmentId → recipients download directly from CDN/S3.
- Chat Server never touches binary. Chat path stays lightweight.
- CDN caches for group media (avoids 100× download from S3).

## Connection Failure — Heartbeats + Dead Window
- Application-level ping/pong every 10-30s (TCP keepalive too slow: 2hrs)
- 3 missed pings → declare dead → remove from map, unsubscribe
- Dead window (0-30s): messages pushed to dead socket, no ACK → stay in inbox
- **This IS why the two-layer architecture exists** — real-time layer silently fails; inbox catches it

## Reconnect Resilience — Jittered Backoff
- Server crash: 1M clients detect simultaneously → thundering herd
- Fix: client-side `random(0, 30s)` delay before reconnect → 33K/sec instead of 1M/2sec
- Exponential backoff on retries: random(0, 1s), random(0, 2s), random(0, 4s)...
- Safe to be slow: inbox holds all missed messages regardless of timing

## Online Presence — Hybrid Push + Pull
- **Pull:** One-time query on chat open ("is B online?") → Redis hash lookup
- **Push:** While chat is open, piggyback on existing WS → no new connection
- **Write only on transitions** (not every heartbeat): ~5 writes/user/day
- **Large groups (≥ 25):** Aggregate only ("48 online") or no presence
- Total: ~70K ops/sec (vs 3M/sec naive push)
- Storage: Redis hash per user: `presence:{userId} → {status, lastSeen, serverId}`

## Scaling (10×: 200M → 2B concurrent)
| Component | Rating | Key concern |
|---|---|---|
| L4 LB | 🟢 | Cloud-managed |
| Chat Servers | 🟢 | Clone freely; interchangeable |
| Redis Pub/Sub | 🟡 | Connection fan-out: 2K servers × 2K nodes |
| **Cassandra** | **🟡** | **Compaction pressure (Inbox tombstones); 1.2 PB storage** |
| Blob/CDN | 🟢 | Money, not engineering |
| Push (APNS/FCM) | 🟢 | Batch + rate-limit |

Nothing requires architectural change. Two-layer design makes horizontal scaling clean.

## Key Decisions
| Decision | Choice | One-Sentence Why |
|---|---|---|
| Protocol | WebSocket + L4 LB | Bidirectional; L4 = lower overhead for persistent connections |
| Routing | Redis Pub/Sub | Near-zero cost; inbox is durability backstop; avoids Kafka 50TB waste |
| Channels | Per-user default + per-chat for ≥ 25 | 1 sub/user for 1:1; 1 publish vs N for large groups |
| Write order | Persist before push | Guaranteed delivery: message survives regardless of recipient state |
| Database | Cassandra/DynamoDB | 400K writes/sec; write-optimized; native TTL |
| Tables | Message + Inbox separate | Different keys: chatId vs recipientClientId |
| Media | Presigned URLs + CDN | Keep binary off chat path |
| Dead detection | App-level heartbeats 10-30s | TCP keepalive too slow; also keeps alive through middleboxes |
| Reconnect | Client-side jitter + backoff | Prevent thundering herd; safe because inbox holds missed msgs |
| Presence | Hybrid push + pull | Push only while chat open; 70K vs 3M ops/sec |
| Server assignment | Round-robin (not consistent hash) | State rebuilds in ms; servers interchangeable |

## Parked Deep Dives
1. Message ordering (NTP vs causal vs vector clocks)
2. End-to-end encryption (key exchange, server can't read)
3. Multi-device sync (per-client inbox, cur_max_message_id)
4. Read receipts / typing indicators (ephemeral, no persistence)
5. Message search (Elasticsearch + CDC)
6. FB Live Comments (broadcast variant, SSE, mega-stream)

## Cross-Links
15 (Redis/consistent hashing) · 18 (Nearby Friends same pattern; Yelp stateless contrast;
Tinder write-optimized DB) · 22 (Real-time Updates: WS vs SSE) · 23 (Contention: per-client
inbox like Option B) · 25 (Scaling Writes) · 30 (ZooKeeper: not used here) · 3 (Push notif) ·
31 (Unique ID: Snowflake/ULID) · 5 (FB Live Comments contrast)
