# Online Auction (eBay) — Revision Notes

> Pre-interview scannable reference. Pair with HLD diagram.

---

## Requirements (30 seconds)

**FRs:** (1) Post auction (item + start price + end date), (2) Place bid (accept if > current max), (3) View auction + current max bid.

**NFRs:** (1) Strong consistency for bids, (2) No bid lost (fault tolerance), (3) Real-time max bid display, (4) 10M concurrent auctions.

**Scale:** ~1,400 bids/sec avg → ~15K peak. 25TB/year storage. Shard key: auctionId.

---

## Data Model (30 seconds)

**Four entities:** User, Item, Auction, Bid.

`Auction.maxBidPrice` = denormalized max bid. Dual purpose: fast read cache + OCC version. Initialized to `startingPrice`.

`Bid.status` = accepted | rejected. Always store both — audit trail.

---

## Architecture (1 minute)

```
Client → API Gateway → Kafka (partition by auctionId)
                            ↓
                        Bid Service → Postgres (shard by auctionId)
                            ↓
                        Redis Pub/Sub → SSE servers → Clients

Client → API Gateway → Auction Service → Postgres (read path)
```

**Service separation:** Auction Service (read-heavy CRUD) vs Bid Service (write-heavy + contention). ~100x more bids than auctions → independent scaling.

---

## Contention Solution: OCC (the core deep dive)

### Why OCC wins here
15K bids/sec ÷ 10M auctions = rare per-auction collision → low contention → OCC.

### The SQL
```sql
SELECT max_bid_price FROM auctions WHERE id = :auction_id;
-- App: compare
UPDATE auctions SET max_bid_price = :new_bid
  WHERE id = :auction_id AND max_bid_price = :original_max_bid;
-- 0 rows → retry. 1 row → insert bid as accepted.
```

### Bad alternatives and why

| Approach | Problem |
|---|---|
| `SELECT FOR UPDATE` on bids table | Doesn't block INSERTs (only locks existing rows). Locks grow with bid count. |
| Redis cache for max bid | Cross-system consistency — Redis can't join Postgres transactions. |
| Pessimistic lock on auction row | Correct but unnecessary blocking at low contention. Valid fallback under high contention. |

### Contention spectrum (cross-area)
- Near-zero contention → CHECK constraint (Hotel Reservation, 3 TPS)
- Low contention → OCC (eBay auctions)
- High contention → Pessimistic / Redis locks (Ticketmaster hot seats)

---

## Durability: Kafka

**Why:** Bid enqueued immediately; survives Bid Service crash or overload.

**Config:** Partition by auctionId (ordering per auction), `acks=all` (no data loss).

**Latency tradeoff:** +2–10ms. Acceptable for auctions. Client gets "bid received," SSE pushes result later.

**Why not Redis Streams:** Async persistence → crash loses recent writes. For "no bid dropped," Kafka's disk-first durability wins.

**One-liner:** Kafka for durable queuing, Redis for ephemeral Pub/Sub. Different roles.

---

## Real-Time: SSE + Redis Pub/Sub

**Why SSE:** Unidirectional (server → client). Lighter than WebSocket. Auto-reconnect built in.

**Multi-server problem:** Bid lands on Server A, watchers on Servers B/C/D.

**Solution:** Bid Service → DB commit → Redis PUBLISH (auctionId channel) → all SSE servers subscribed → fan out to local clients.

**DB + Redis atomicity rule:** "Write unrecoverable store first, let rebuildable one lag."
- DB first, publish second. Failure = temporary stale display, not data loss.
- Same rule as: Gaming Leaderboard (MySQL → Redis), Payments (ledger → notification).

---

## Scaling Cheat Sheet

| Component | Status at 10M auctions | Action |
|---|---|---|
| Kafka | 15K msgs/sec is easy | Few dozen partitions sufficient |
| Bid / Auction Service | Stateless | Horizontal auto-scale |
| Postgres | 15K writes/sec exceeds single instance | Shard by auctionId — no scatter-gather |
| Redis Pub/Sub | 15K publishes/sec total (NOT per-auction) | Comfortable |
| SSE connections | Potentially tens of millions | Distribute across servers via LB, ~100K per server |

---

## Key Anti-Patterns to Avoid

| Trap | Why it's wrong | Say instead |
|---|---|---|
| Lock all bid rows | Doesn't prevent inserts; lock set grows | Lock ONE auction row, or use OCC |
| Redis as max bid cache | Cross-system atomicity impossible | Keep max bid IN the DB (Auction table) |
| Consistent hashing for bid routing | Creates hot-spots; DB handles consistency | Stateless services, any instance handles any bid |
| Conflating bid correctness with display freshness | Different concerns, different solutions | OCC in DB for correctness; SSE/Pub/Sub for display |
| Queue for latency-sensitive orders | Backlog violates SLA under spikes | Queue OK for eBay; sync for Robinhood; mmap for exchange |

---

## Quick Cross-Area References

- **Contention spectrum:** Area 23, Area 13 (Ticketmaster, Hotel)
- **Write-unrecoverable-first rule:** Area 7 (Leaderboard), Area 11 (Payments)
- **Kafka durability:** Area 10 (Ad Click), Area 14 (Kafka deep dive)
- **SSE + Pub/Sub:** Area 22 (Real-time Updates), Area 5 (WhatsApp)
- **Queue vs sync decision:** Robinhood (sync), Stock Exchange (mmap)
- **Event sourcing alternative:** Area 11 (Digital Wallet), Stock Exchange (Xu Ch13)
