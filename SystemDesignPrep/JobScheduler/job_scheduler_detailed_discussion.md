# Job Scheduler (Airflow-style) — Detailed Discussion Notes

**Area:** 21 (Job Scheduling / Async / Workflows)
**Mode:** COACHING — CONCEPT-FIRST (starting with Job Scheduler)
**Date:** 2026-12-02

---

## Step 1: Requirement Analysis

### Core Concept

A distributed job scheduler has **two separate responsibilities** that must not be blurred:

1. **Scheduling & Orchestration** — deciding *when* a task should run, *in what order* (dependencies, priority), and making sure it gets dispatched at the right time
2. **Execution** — actually *doing the work*, which is the worker's job, not the scheduler's

The scheduler is stateless with respect to the task's business logic — it doesn't know or care whether the task is "send an email" or "retrain an ML model." It just tracks state transitions: pending → queued → running → success/failed.

### Functional Requirements

1. **Submit/register a task** (one-time or recurring via cron expression)
2. **Schedule and dispatch** within an SLA threshold of the scheduled time
3. **Query task/job status** and execution history
4. **Priority-based scheduling**
5. **DAG dependencies** — topological execution order
6. **Retry on failure** — max retries, backoff (table stakes for production)
7. **Cancellation** — cancel queued or recurring jobs
8. **Timeout detection** — detect hung tasks via heartbeat/liveness, kill + retry or mark failed
9. **Logging/observability** — execution history, failure reasons, duration

### Non-Functional Requirements

| NFR | Target |
|---|---|
| Throughput | ~10K tasks dispatched/sec |
| Timeliness | Task starts within ≤5s of scheduled time |
| Availability | 99.99% — no SPOF |
| Execution guarantee | **At-least-once** (never miss a scheduled task) |
| Task state consistency | No double-assignment of the same task instance |
| Worker scalability | Horizontal — add workers to increase capacity |
| Durability | Survive any single-node crash without data loss |

### Key Insight: At-Least-Once vs Exactly-Once

Most job schedulers guarantee at-least-once: a crashed worker's task gets re-dispatched. Tasks **must be idempotent** (caller's responsibility). Why not exactly-once? A worker picks up a task, runs it, then crashes *before* reporting success. The scheduler doesn't know it finished → re-dispatches → task runs twice.

### Mechanism to Prevent Double-Execution

**Atomic state transition** (compare-and-swap) — the core mechanism, NOT a cache:

1. **DB row-level lock**: `UPDATE tasks SET status = 'RUNNING', worker_id = ? WHERE id = ? AND status = 'READY'` — only one transaction wins the row.
2. **Queue visibility timeout** (SQS-style): once a worker receives a message, no other worker sees it for N seconds.

Combined with **lease pattern** (locked_until): worker claims task with time-bounded lease. If it doesn't report back before lease expires, scheduler assumes dead and re-enqueues.

**Wrong turn corrected:** Initially reached for Redis cache for checking task state before naming the atomic claim mechanism. The cache is an optimization for read performance, not the contention solution. The fundamental problem is two workers racing to claim the same task — that's solved by atomic UPDATE, not by caching.

### Back-of-Envelope Estimation

**Storage per task:** ~250 bytes (task_id 8B, scheduled_time 8B, status 1B, worker_id 8B, timestamps 24B, payload ~200B JSONB, retry/priority 8B, dag_id 8B)

**Tasks per day:** 10K/sec × 86,400 sec = **864M ≈ ~1 billion tasks/day**

**Storage per day:** 1B × 250B = **~250 GB/day** (NOT 2.5 TB — common math error: 10^9 × 250 = 2.5 × 10^11 = 250 GB, not 2.5 × 10^12)

**7-day hot window:** 250 GB × 7 = **~1.75 TB** — manageable for sharded Postgres

**Write QPS on metadata store:** Each task has ~5 writes over its lifecycle:
1. INSERT (created, status=PENDING)
2. UPDATE (status=READY)
3. UPDATE (status=RUNNING, worker_id, locked_until — the claim)
4. UPDATE (heartbeat — extend locked_until, 1-2 per task)
5. UPDATE (status=SUCCESS/FAILED)

→ 10K tasks/sec × 5 writes = **~50K writes/sec**

**Why 50K and not 100K despite 100K concurrent tasks:** Writes are driven by **arrival rate**, not concurrency. 100K tasks are alive at any instant, but each does its 5 writes spread over its 10-second lifetime (0.5 writes/sec each). 100K × 0.5 = 50K writes/sec. Same as 10K arrivals × 5 writes. This is a **Little's Law** application.

**Postgres shards needed:** Single Postgres ≈ 10-20K writes/sec. 50K ÷ 15K = **3-4 shards** (shard key = task_id). Storage doesn't force sharding (1.75 TB fits on one node) — **write QPS is the bottleneck**.

**Workers needed:** Concurrency = arrival_rate × avg_duration (Little's Law). At 10s average: 10K × 10 = **100K concurrent tasks**. At 10 tasks/worker: **~10K workers**. Worker count is a function of task duration, not just arrival rate.

| Metric | Value |
|---|---|
| Task arrival rate | 10K/sec |
| DB writes (with state transitions) | ~50K/sec |
| Postgres shards needed | 3–4 (by task_id) |
| Active storage (7-day hot window) | ~1.75 TB |
| Concurrent in-flight tasks | 10K–100K (depends on avg duration) |
| Workers (at 10s avg task) | ~10K |

---

## Step 2: High-Level Design

### Components

| Component | Responsibility |
|---|---|
| **API Service** (stateless) | Accept task submissions, cancellations, status queries. Write to DB. |
| **Scheduler/Sweeper** (the brain) | Scan for due tasks, resolve DAG dependencies, enqueue ready tasks, handle recurring re-scheduling |
| **Task Queue** (SQS/RabbitMQ) | Decouple scheduling from execution. Buffer tasks. |
| **Worker Pool** (stateless) | Pull from queue, execute, heartbeat, report result |
| **Metadata Store** (Postgres, sharded) | Source of truth: job definitions, task states, execution history |

### Why Three Scheduling-Side Components (not two)

API Service and Scheduler are separate because they have different scaling profiles:
- API scales with client request rate
- Scheduler scales with the number of due tasks to evaluate

### Flow

1. Client → API Service → persist to Postgres (job + first execution row)
2. Scheduler polls Postgres for due tasks (next_run_at ≤ NOW(), status = active)
3. Scheduler creates execution rows, enqueues to Task Queue
4. Workers pull from queue, execute, send heartbeats, report status to Postgres
5. For recurring jobs: on completion, Scheduler computes next cron time, inserts new execution row

### Scheduler HA — Single Point of Failure Resolution

Two approaches discussed:

**Option 1 — Leader election (active-passive):** One active Scheduler, standby via ZooKeeper/etcd. Simple but has 5-10s failover gap during lease TTL.

**Option 2 — Multiple active schedulers with shard-partitioned polling:** All instances poll simultaneously. Each owns a shard range of task_ids so they don't collide. Atomic UPDATE prevents double-enqueuing (`WHERE status = 'PENDING'`). No failover gap, scales with shards.

**Decision:** Option 2 at our scale (10K/sec) — no SPOF, no failover gap, contention eliminated by partitioning.

---

## Step 3: Low-Level Design — APIs & Data Model

### APIs

| Endpoint | Method | Purpose |
|---|---|---|
| `/v1/jobs` | POST | Submit a job (returns job_id) |
| `/v1/jobs/{jobId}` | GET | Get job status and definition |
| `/v1/jobs/{jobId}` | PUT | Update job (schedule, priority) |
| `/v1/jobs/{jobId}` | DELETE | Cancel a job |
| `/v1/jobs/{jobId}/executions` | GET | Get execution history |

### The Two-Table Insight

**Key design decision:** Separate **Job** (the definition/template) from **Execution** (a single run).

Without this split, recurring jobs would keep overwriting status and execution_time, losing all history. While one execution is running, there's no way to schedule the next one — the row is "occupied."

**Wrong turn corrected:** Initially considered a single table for everything. The tension was identified: "if it was a recurring job, the execution time would keep updating." This led to the correct two-table design.

### Schema

**Jobs table** (the definition — low write rate):
```
job_id        UUID (PK)
owner_id      UUID
schedule      VARCHAR  -- cron expression OR null for one-time
payload       JSONB    -- what to execute (declarative, not code)
priority      INT
max_retries   INT
timeout_sec   INT
status        ENUM(active, paused, cancelled)
next_run_at   TIMESTAMP  -- precomputed from cron; null if one-time already enqueued
created_at    TIMESTAMP
callback_url  VARCHAR  -- optional webhook for completion notification
```

**Executions table** (runtime state — high write rate, sharded):
```
execution_id    UUID (PK)
job_id          UUID (FK → jobs)
scheduled_at    TIMESTAMP
started_at      TIMESTAMP
completed_at    TIMESTAMP
status          ENUM(pending, queued, running, success, failed, retry)
worker_id       UUID
locked_until    TIMESTAMP  -- the lease
retry_count     INT
pending_dep_count INT  -- for DAG dependencies (Kahn's algorithm)
error_message   TEXT
```

**Task_dependencies table** (DAG edges):
```
execution_id   UUID (FK → executions)  -- downstream task
depends_on_id  UUID (FK → executions)  -- upstream task
```

### Which Table Does the Scheduler Poll?

**Discussion:** Two valid approaches — poll Jobs table (which owns next_run_at) vs poll Executions table (pre-created rows with scheduled_at).

**Decision:** Scheduler polls the **Jobs table**. Cleaner because:
- Avoids pre-creating future execution rows that might never run (what if cancelled?)
- Keeps Executions table smaller
- Jobs table owns the schedule as source of truth
- Flow: poll Jobs → INSERT execution → UPDATE next_run_at → enqueue

### Indexes

**Scheduler's poll query:** `WHERE status = 'active' AND next_run_at <= NOW()`

- Composite index: `(status, next_run_at)` — narrows to active jobs first, then range scan on time
- **Partial index (Postgres-specific, best option):**
  ```sql
  CREATE INDEX idx_jobs_due ON jobs (next_run_at) WHERE status = 'active';
  ```
  Indexes only active jobs → stays small as cancelled/completed jobs accumulate. Same pattern as Area 24 (Scaling Reads).

### DAG Dependency Model — Kahn's Algorithm

Models arbitrary DAG shapes: fan-in, fan-out, chains, diamonds.

**Mechanism:**
1. When creating DAG executions: insert all rows, set each `pending_dep_count` to number of upstream deps. Populate edges table. Root tasks get count = 0.
2. Scheduler's poll adds: `AND pending_dep_count = 0` — only dependency-free tasks get enqueued. O(1) filter.
3. On task completion:
   ```sql
   UPDATE executions SET pending_dep_count = pending_dep_count - 1
   WHERE execution_id IN (
       SELECT execution_id FROM task_dependencies WHERE depends_on_id = <completed_id>
   )
   ```
4. Any downstream task hitting count = 0 becomes eligible next poll cycle.

**Key properties:**
- No chain-walking at poll time — counter eliminates graph traversal
- Atomic decrement — Postgres row-level lock serializes concurrent updates
- Cycle detection at submission time (topological sort; reject if fails), never at runtime
- Upstream failure policy: either mark downstream as `skipped` or block until upstream retried

---

## Step 4: Technology Selection

### Metadata Store: Postgres

**Why Postgres over Cassandra/DynamoDB:**
- **ACID transactions** — atomic claim (UPDATE WHERE) is non-negotiable
- **Efficient B-tree range scans** — the scheduler's poll query
- **Partial indexes** — index only active jobs
- **Strong consistency** — no stale reads of task status
- **Complex queries** — joins for DAG dependency lookups

Workload is **write-moderate with complex queries** — Postgres's sweet spot. If write rate outgrows, shard rather than switch to weaker-consistency store.

### Task Queue: SQS/RabbitMQ (not Kafka, not DB-as-queue)

| | Kafka | SQS/RabbitMQ | DB-as-queue |
|---|---|---|---|
| Fits our needs? | Overkill — no replay needed, no priority support | Yes — visibility timeout = lease, managed | Breaks at 50K writes/sec |
| Ordering | Per-partition only | FIFO variant exists | Natural (ORDER BY) |
| Priority | Multiple topics needed | Multiple queues | Easy but adds DB load |
| Ops | High | Low (managed) | Zero |

**Decision:** SQS/RabbitMQ with separate queues per priority tier.

### Workers: Pull over Push

Pull gives **natural backpressure** — busy workers don't get overwhelmed. Queue absorbs bursts. With push, scheduler needs to track worker capacity, health, load — unnecessary complexity.

---

## Step 5: Database Design

(Covered in Step 3 above — Jobs, Executions, Task_dependencies tables with indexes and DAG model)

---

## Step 6: Scalability Planning

### Scaling Each Component

| Component | Scaling Strategy |
|---|---|
| API Service | Stateless, horizontal behind LB |
| Postgres | 3-4 shards by task_id + read replicas per shard for status queries |
| Scheduler | Multiple active instances, shard-partitioned polling |
| Task Queue | Priority-partitioned: separate queues per tier |
| Workers | Two pools: dedicated high-priority + shared normal/low-priority |

### Fast Path Optimization

For immediate tasks (scheduled_time ≤ NOW()): API writes to Postgres with status = `queued` AND enqueues directly to queue, **bypassing the 1-2s scheduler poll delay**. The Scheduler's `WHERE status = 'pending'` skips it since status is already `queued`.

### Priority Worker Pools + Work-Stealing

```
High-priority queue  →  Dedicated worker pool (always available)
Normal queue         →  Shared worker pool
Low-priority queue   →  Shared worker pool (backfills capacity)
```

Tradeoff: dedicated high-priority workers sit idle when no high-priority tasks. **Mitigation:** idle high-priority workers **steal from normal queue** as fallback (work-stealing pattern).

### DAG Bottleneck: Batched Dependency Resolution

At 10K completions/sec, each triggering dependency lookups and decrements → write amplification on Executions table. **Fix:** Scheduler collects completions over 100ms micro-batches, does bulk UPDATE for all affected downstream tasks. Same pattern from Area 10 (Ad Click Aggregation) and Area 7 (YouTube Top-K).

### Archival

Completed executions older than 7 days → archived to S3 via periodic archiver job. Keeps active Postgres at ~1.75 TB.

---

## Step 7: Security Design

### Four Key Concerns (for internal infrastructure service)

1. **Authentication & Authorization**
   - mTLS or JWT for client service identity
   - Namespace isolation: each service owns its jobs (enforced via owner_id)
   - Role-based: read-only vs full CRUD vs admin

2. **Payload Security**
   - Payload is declarative (task_type + parameters), never executable code
   - Encrypt sensitive payloads at rest; decrypt at execution via secrets manager (Vault)

3. **Worker Isolation**
   - Resource limits: CPU, memory, time caps per task (timeout_sec)
   - Container isolation (Docker/cgroups) per task
   - Network policies: workers can't directly access metadata store

4. **Audit Logging**
   - Append-only log of all submissions, cancellations, state changes with caller identity
   - Executions table captures most; separate audit log for tamper-resistance

---

## Step 8: Integration Design

### Completion Notification — Three Patterns (support all)

| Pattern | Mechanism | Best for |
|---|---|---|
| Webhook | POST result to callback_url on completion | Time-sensitive (payments) |
| Polling | GET /v1/jobs/{id}/executions | Cron jobs, batch work |
| Event topic | Publish completion to Kafka/SNS topic | Large org, many consumers |

### Sync vs Async Boundaries

| Interaction | Sync/Async | Why |
|---|---|---|
| API → Postgres (write) | Sync | API blocks until INSERT confirms |
| Scheduler → Postgres (poll) | Sync | Scheduler blocks on SELECT |
| Scheduler → Queue (enqueue) | Sync | Waits for queue ACK |
| Queue → Worker (pull) | **Async** | End-to-end: client submits and walks away |
| Worker → Postgres (status) | Sync | Worker blocks on UPDATE |
| Scheduler → Client (webhook) | Async | Fire-and-forget, retried on failure |

**Key insight:** End-to-end flow is **asynchronous** even though individual hops are synchronous. The queue is the boundary that converts sync → async, decoupling submission timeline from execution timeline.

### Monitoring

| Metric | Source |
|---|---|
| Task success/failure rate | Executions table (aggregate by status) |
| Queue depth (backlog) | Queue metrics API (SQS/RabbitMQ) |
| Scheduling delay | Executions: started_at - scheduled_at |
| Worker utilization | Workers via heartbeat / metrics agent |
| p99 task duration | Executions: completed_at - started_at |
| Scheduler poll latency | Scheduler emits directly |

Don't query Executions table live for dashboards at scale — use CDC or periodic ETL to push aggregated metrics to TSDB (Prometheus/Datadog). Cross-link: Area 9 (Metrics Monitoring).

---

## Step 9: Review & Validation

| Requirement | How Met | Status |
|---|---|---|
| 10K tasks/sec throughput | Sharded Postgres (3-4), horizontal API + workers, priority queues | ✓ |
| ≤5s timeliness SLA | Scheduler polls every 1-2s; fast path ~100ms for immediate | ✓ |
| At-least-once execution | Atomic claim, lease + heartbeat, re-enqueue on expiry | ✓ |
| No double-assignment | Row-level lock / queue visibility timeout | ✓ |
| HA / no SPOF | Multiple active schedulers, stateless API + workers, sharded DB | ✓ |
| Recurring jobs | Jobs table owns cron, Scheduler computes next_run_at | ✓ |
| DAG dependencies | task_dependencies + pending_dep_count (Kahn's), batched | ✓ |
| Priority scheduling | Separate queues per tier, dedicated workers, work-stealing | ✓ |
| Retry on failure | max_retries, retry_count, re-enqueue on failure | ✓ |
| Cancellation | DELETE endpoint, updates Jobs + pending Executions | ✓ |
| Observability | Execution history, webhook/poll/event, metrics to TSDB | ✓ |

### Queue Failure Resilience

If SQS/RabbitMQ goes down: Scheduler marks tasks as `queued` only after ACK. Failed enqueue → task stays `pending` → retried next poll. **Postgres is the safety net; queue is a performance optimization, not a durability layer.**

---

## Cross-Area Links

| Concept | Source Area |
|---|---|
| Atomic claim / contention | Area 23 (Dealing with Contention) |
| Leader election | Area 30 (ZooKeeper) |
| Partial indexes, read replicas | Area 24 (Scaling Reads) |
| Sharding by write QPS | Area 25 (Scaling Writes) |
| Kafka/Flink (why NOT Kafka here) | Area 14 (Message Queue) |
| Saga pattern (Multi-step Processes) | Area 11 (Payments) |
| CDC for monitoring | Area 26 (Change Data Capture) |
| Micro-batching writes | Area 10 (Ad Click Aggregation), Area 7 (YouTube Top-K) |
| TSDB for metrics | Area 9 (Metrics Monitoring) |
| Hold-and-expire (lease) | Area 13 (Booking/Reservation) |

---

## Wrong Turns & Corrections (preserved for learning)

1. **Redis cache before atomic claim** — reached for cache optimization before naming the fundamental contention mechanism. Fix: always name the bottleneck and the mechanism before optimizing read path.
2. **Storage math: 2.5 TB instead of 250 GB** — 10^9 × 250 = 2.5 × 10^11 (250 GB), not 2.5 × 10^12 (2.5 TB). Common power-of-ten slip.
3. **Single table for jobs + executions** — correctly identified the tension but needed prompting to arrive at the two-table split. Key insight: recurring jobs need the row "unoccupied" to schedule the next run.
4. **Scheduler polling Executions vs Jobs table** — initially unclear on which table the Scheduler should poll. Resolution: Jobs table owns next_run_at, Scheduler polls Jobs and creates Execution rows on demand.

---

## Parked Deep-Dives (for future sessions)

- Clock drift between scheduler and workers — NTP vs server-issued deadlines
- Noisy neighbors — task-level resource isolation in worker pools
- Poison messages — max-retry + dead-letter queue mechanics
- DAG-heavy workload: write amplification math at 10K completions/sec with fan-out 5+
- Comparison with Temporal/durable execution model
- Multi-step Processes (sagas) — orchestration vs choreography deep-dive
- Managing Long-Running Tasks — checkpointing, progress tracking, resumability
