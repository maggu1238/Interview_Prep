# Robinhood — Revision Notes (Pre-Interview Quick Reference)

## One-Line Summary
Brokerage (not exchange): proxy user orders to external exchange via sync API, fan out real-time prices to millions via SSE + Redis Pub/Sub.

---

## Requirements — Say This Fast

**FRs:** (1) Live stock prices (2) Manage orders — create (market/limit) + cancel

**NFRs:** (1) High consistency for orders (2) 20M DAU, 100M orders/day, 1000s symbols (3) <200ms latency (4) **Minimize exchange connections** (easy to forget — it's the brokerage-specific NFR)

**Exchange gives you:** Sync order API (place/cancel → externalOrderId) + Async trade feed (pushes fills)

---

## Numbers to State Confidently

| Metric | Value |
|---|---|
| Orders avg | ~1,150/sec (100M ÷ 86,400) |
| Orders peak | ~11,500/sec (10×) |
| SSE connections | ~20M concurrent |
| Symbol Service servers | ~200 (@ 100K conns each) |
| Exchange connections | 2–3 (Symbol Price Processor) |
| Symbol Cache size | ~1MB (5K × 200B) |
| Order storage | ~20GB/day, ~7TB/year |

---

## Architecture — Two Paths

### Price Path (3 layers)
```
Exchange → Symbol Price Processor (2-3, active-passive)
             ↓ update cache + PUBLISH
         Redis Pub/Sub (channel per symbol) + Symbol Cache (Redis KV)
             ↓ consume
         Symbol Service (200 servers, in-memory HashMap: Symbol→Set<conn>)
             ↓ SSE push
         Client
```

### Order Path
```
Client → API Gateway → Order Service (stateless fleet)
                             ↓ sync via NAT Gateway (1-2 IPs)
                         Exchange (sync API)
                             
Exchange trade feed → Trade Processor (3-5 instances)
                        ↓ KV lookup: externalOrderId → (orderId, userId)
                        ↓ route to correct shard
                      Orders DB (Postgres, shard by userId)
```

---

## Order State Machine — Know Cold

```
CREATE:  pending → submitted → partially_filled → filled
         pending → failed

CANCEL:  submitted → pending_cancel → cancelled
         pending_cancel → filled (race: filled before cancel)
         pending_cancel → stays (exchange fail → cleanup retries)
```

**The pattern:** Intent (pending/pending_cancel) → External call → Confirm → Cleanup job resolves stuck states. Same as Payments PaymentIntent lifecycle.

---

## Six Key Decisions — State the Why

| Decision | Answer | One-Line Why |
|---|---|---|
| SSE vs WebSocket | SSE | Unidirectional (server→client), lighter, auto-reconnect |
| Redis Pub/Sub vs Kafka | Redis Pub/Sub | Prices are ephemeral — durability is wasted overhead |
| Sync vs Queue for orders | Sync (NAT Gateway) | <200ms SLA too tight for queue backlog |
| Postgres vs NoSQL for orders | Postgres | ACID needed; 11.5K/sec well within capacity |
| Separate KV vs secondary index | Separate KV (RocksDB) | Orders DB sharded by userId; can't query by externalOrderId without scatter-gather |
| In-memory HashMap vs DB for subscriptions | In-memory | Ephemeral, local, nanosecond lookup. DB = ms on every price tick = too slow |

---

## Anti-Pattern Table — Don't Do These

| Trap | Why It's Wrong | Say This Instead |
|---|---|---|
| Query DB on every price tick | ms latency on hot real-time path | In-memory HashMap, ns lookup |
| ZooKeeper for routing | Coordination tool, not message router | Redis Pub/Sub — purpose-built |
| Consistent hashing for SSE reconnect | Servers are stateless; HashMap rebuilds on reconnect | Round-robin + sticky sessions |
| Queue for order dispatch | <200ms SLA too tight for queue backlog under spikes | Sync through NAT Gateway |
| Float for money | Rounding errors in financial math | priceInCents (integer) |
| Skip pending_cancel | Jump to cancelled before telling exchange → ghost orders | Always record intent before external call |

---

## Scaling Bottleneck — Know What Breaks

**The bottleneck is price fan-out (push), NOT order writes.**

Orders: 11.5K/sec peak → single Postgres → sharding only at 10× (4-8 shards)

Prices: 20M SSE connections, popular symbol tick → 100+ servers. At 10×:
1. **Shard Redis Pub/Sub** by symbol range
2. **Throttle ticks** to 100ms batches per symbol (5-10× reduction)
3. **Hierarchical fan-out** — relay servers between Redis and Symbol Service

---

## Cross-Links to Say in Interview

- "This intent → external call → confirm pattern is the same as PaymentIntent in Stripe" (Area 11)
- "SSE for unidirectional push — same decision as eBay for max bid updates" (Area 12)
- "Separate reverse-lookup store because primary table is sharded by a different key — same problem as geospatial index in Tinder" (Area 18)
- "Queue vs sync is driven by latency budget: eBay uses queue (generous), Robinhood uses sync (<200ms), Stock Exchange does everything on one server (microseconds)" (Area 12)
- "Redis Pub/Sub for ephemeral fan-out, Kafka for durable messaging — same distinction as eBay bid durability vs price broadcasting" (Area 12)

---

## Cleanup Job — The Safety Net

```sql
SELECT * FROM orders
WHERE status IN ('pending', 'pending_cancel')
  AND updatedAt < NOW() - INTERVAL '30 seconds';
```
- Runs every 30-60s, scatter-gathers all shards (acceptable: background)
- Queries exchange via clientOrderId to resolve ambiguous states
- pending → check if exchange has it → submitted or failed
- pending_cancel → check if cancelled → cancelled, or still active → retry cancel, or filled → filled
