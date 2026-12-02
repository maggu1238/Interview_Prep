# Job Scheduler — Revision Notes (Interview Quick Reference)

## One-Liner
Schedule and execute DAGs of tasks reliably at 10K/sec with at-least-once guarantee, ≤5s dispatch SLA.

## Key Numbers
- 10K tasks/sec arrival → 50K DB writes/sec (5 state transitions per task)
- 100K concurrent tasks (at 10s avg duration) — Little's Law
- ~250 bytes/task → 250 GB/day → 1.75 TB hot window (7 days)
- 3-4 Postgres shards (driven by write QPS, not storage)
- ~10K workers (at 10 tasks/worker)

## Architecture (5 components)
```
Client → API Service → Postgres (sharded) ← Scheduler/Sweeper → Task Queue → Worker Pool
                                                                      ↑ heartbeat + status ↑
```

## Three Must-Name Mechanisms

1. **Atomic claim** — `UPDATE SET status='running' WHERE id=? AND status='pending'` — prevents double-assignment. One winner, loser's UPDATE affects zero rows.

2. **Lease + heartbeat** — worker sets `locked_until` on claim, extends via periodic heartbeat. Lease expires → scheduler re-enqueues. Prevents stuck tasks.

3. **DAG counter (Kahn's)** — `pending_dep_count` on each execution, decremented as upstreams complete. Poll filter: `WHERE pending_dep_count = 0`. No graph traversal at runtime.

## Two-Table Design (THE key insight)
- **Jobs** = definition (cron schedule, payload, priority). Low write.
- **Executions** = runtime (one row per run). High write. Sharded.
- Scheduler polls Jobs (`next_run_at ≤ NOW()`), creates Execution rows on demand.
- Why: recurring job needs the row "free" to schedule next run; preserves full history.

## Technology Choices (know the WHY)
| Choice | Why | Why NOT alternatives |
|---|---|---|
| Postgres | ACID (atomic claim), range scans (poll), partial indexes | Cassandra: no range scan across partitions. DynamoDB: GSI is eventually consistent |
| SQS/RabbitMQ | Visibility timeout = lease, managed, priority via multiple queues | Kafka: overkill (no replay needed, no native priority). DB-as-queue: 50K writes/sec contention |
| Pull (not push) | Natural backpressure, no scheduler-side load tracking | Push: scheduler must track worker capacity |
| Multiple active schedulers | No SPOF, no failover gap, scales with shards | Leader election: 5-10s failover gap |

## Scalability Additions
- **Fast path**: immediate tasks → API enqueues directly (status='queued'), bypasses scheduler poll delay
- **Priority queues**: separate queues per tier + dedicated high-priority workers + work-stealing
- **Batched dependency resolution**: 100ms micro-batches for completion → decrement, reduces write amplification
- **Archival**: >7 day executions → S3 via periodic archiver

## Index to Remember
```sql
CREATE INDEX idx_jobs_due ON jobs (next_run_at) WHERE status = 'active';
```
Partial index — only indexes active jobs. Stays small as old jobs accumulate.

## Failure Modes
| Failure | Recovery |
|---|---|
| Worker dies mid-task | Lease expires → scheduler re-enqueues → at-least-once |
| Scheduler instance dies | Other active instances cover its shard range |
| Queue goes down | Enqueue fails → task stays 'pending' → retried next poll. Postgres is safety net |
| Upstream DAG task fails | Policy: skip downstream (mark 'skipped') OR block until upstream retried |
| Poison message (always fails) | max_retries exhausted → dead-letter queue |

## Integration
- **Completion notification**: webhook (callback_url), polling (GET /executions), event topic (Kafka/SNS)
- **Sync boundary**: individual hops are sync; end-to-end is async (queue decouples submission from execution)
- **Monitoring**: don't query prod DB for dashboards — CDC/ETL → TSDB (Prometheus/Datadog)

## Cross-Area Patterns
- Atomic claim → Area 23 (Contention)
- Lease/hold pattern → Area 13 (Booking)
- Micro-batching writes → Area 10 (Ad Click), Area 7 (YouTube Top-K)
- Partial indexes → Area 24 (Scaling Reads)
- Shard by write QPS → Area 25 (Scaling Writes)

## My Weak Spots (from this session)
1. Reached for Redis cache before naming the atomic claim mechanism — always name the bottleneck first
2. Storage math slip (2.5 TB vs 250 GB) — watch power-of-ten multiplications
3. Needed prompting for two-table split — internalize: definition vs instance is a universal pattern
4. Unclear on which table scheduler polls — remember: Jobs owns the schedule, Executions is runtime
