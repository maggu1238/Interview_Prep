# Web Crawler — Complete Implementation

## Architecture Overview

```
Version 1: Single Lock (synchronized)
    One lock guards queue + visited + inFlight

Version 2: Fancy Concurrent Structures
    ConcurrentHashMap + LinkedBlockingQueue + AtomicInteger + CountDownLatch

Version 3: Two Plain Locks (synchronized)
    queueLock (queue + inFlight) + visitedLock (visited set)

Version 4: Bounded Queue (ReentrantLock + 2 Conditions)
    Capacity limit on queue, targeted wake-ups

Extensions:
    Error Handling / Retries
    Graceful Shutdown
    Rate Limiting
    URL Normalization
    Depth Limiting
    Priority Crawling
    Memory Pressure (Bloom Filters)
    Spider Trap Detection
    Distributed Crawling
```

### Shared helper — hostname extraction

Used by all versions:

```java
private String getHostname(String url) {
    int start = url.indexOf("//") + 2;
    int end = url.indexOf("/", start);
    return end == -1 ? url.substring(start) : url.substring(start, end);
}
```

---

## Version 1: Single Lock — Correct and Simple

One lock guards everything. Maximum safety, maximum contention.

```java
class WebCrawler {

    public List<String> crawl(String startUrl, HtmlParser htmlParser) {
        String targetHost = getHostname(startUrl);

        Object lock = new Object();
        Set<String> visited = new HashSet<>();
        Queue<String> queue = new LinkedList<>();
        int[] inFlight = {0};

        visited.add(startUrl);
        queue.add(startUrl);

        int workerCount = 4;
        Thread[] workers = new Thread[workerCount];

        for (int i = 0; i < workerCount; i++) {
            workers[i] = new Thread(() -> {
                try {
                    while (true) {
                        String url;

                        synchronized (lock) {
                            while (queue.isEmpty() && inFlight[0] > 0) {
                                lock.wait();
                            }
                            if (queue.isEmpty()) {
                                lock.notifyAll();
                                return;
                            }
                            url = queue.poll();
                            inFlight[0]++;
                        }

                        // fetch OUTSIDE the lock
                        List<String> links = htmlParser.getUrls(url);

                        synchronized (lock) {
                            for (String link : links) {
                                if (getHostname(link).equals(targetHost)
                                        && !visited.contains(link)) {
                                    visited.add(link);
                                    queue.add(link);
                                }
                            }
                            inFlight[0]--;
                            lock.notifyAll();
                        }
                    }
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            });
            workers[i].start();
        }

        for (Thread w : workers) {
            try { w.join(); } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }

        return new ArrayList<>(visited);
    }

    private String getHostname(String url) {
        int start = url.indexOf("//") + 2;
        int end = url.indexOf("/", start);
        return end == -1 ? url.substring(start) : url.substring(start, end);
    }
}
```

### Why synchronized?

One wait condition — every worker waits for the same thing:

```java
while (queue.isEmpty() && inFlight[0] > 0)
```

One wait set → synchronized is sufficient.

### Why inFlight?

Termination is `queue.isEmpty() AND inFlight == 0`. Queue empty alone is wrong —
a worker mid-fetch might add new URLs.

### Why fetch outside the lock?

Each fetch takes ~200ms. Holding the lock during fetch destroys all parallelism.

### Limitation

Dedup blocks queue access and vice versa — completely independent operations
serialized behind one lock.

---

## Version 2: Fancy Concurrent Structures

Replace the single lock with purpose-built concurrent primitives.

| Single lock version | Concurrent replacement | Why faster |
|---|---|---|
| HashSet + lock | ConcurrentHashMap.newKeySet() | Per-bucket locking |
| LinkedList + lock | LinkedBlockingQueue | Own internal lock |
| int inFlight + lock | AtomicInteger (pending) | Lock-free CAS |
| boolean done + wait/notify | CountDownLatch | One-shot signal |

### Key insight: pending counter

Merge inFlight and queue size into one AtomicInteger:

```
pending++ when URL enqueued      (work created)
pending-- when fetch completes   (work finished)
pending == 0 → nothing queued AND nothing in flight → done
```

```java
class WebCrawler {

    public List<String> crawl(String startUrl, HtmlParser htmlParser) {
        String targetHost = getHostname(startUrl);

        Set<String> visited = ConcurrentHashMap.newKeySet();
        BlockingQueue<String> queue = new LinkedBlockingQueue<>();
        AtomicInteger pending = new AtomicInteger(0);
        CountDownLatch done = new CountDownLatch(1);

        visited.add(startUrl);
        queue.add(startUrl);
        pending.set(1);

        int workerCount = 4;
        Thread[] workers = new Thread[workerCount];

        for (int i = 0; i < workerCount; i++) {
            workers[i] = new Thread(() -> {
                try {
                    while (done.getCount() > 0) {
                        String url = queue.poll(50, TimeUnit.MILLISECONDS);
                        if (url == null) continue;

                        List<String> links = htmlParser.getUrls(url);

                        for (String link : links) {
                            if (getHostname(link).equals(targetHost)
                                    && visited.add(link)) {
                                pending.incrementAndGet();
                                queue.add(link);
                            }
                        }

                        if (pending.decrementAndGet() == 0) {
                            done.countDown();
                        }
                    }
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            });
            workers[i].start();
        }

        try {
            done.await();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }

        for (Thread w : workers) {
            try { w.join(); } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }

        return new ArrayList<>(visited);
    }

    private String getHostname(String url) {
        int start = url.indexOf("//") + 2;
        int end = url.indexOf("/", start);
        return end == -1 ? url.substring(start) : url.substring(start, end);
    }
}
```

### Why visited.add(link) is both check and insert

`ConcurrentHashMap.newKeySet().add()` returns `true` if the element was new,
`false` if already present. This is atomic check-and-insert in one call —
no gap for another thread to slip in.

### Why poll with timeout

```java
String url = queue.poll(50, TimeUnit.MILLISECONDS);
if (url == null) continue;
```

Workers poll with 50ms timeout. If nothing arrives, they loop back and check
`done.getCount() > 0`. Wastes up to 50ms at termination. The alternative —
`queue.take()` — blocks forever since there's no `close()` on the queue.

### Contention comparison with Version 1

```
Version 1:
    Worker 1 enqueuing → lock held
    Worker 2 wants to dedup → BLOCKS
    Worker 3 wants next URL → BLOCKS

Version 2:
    Worker 1: visited.add(link)         → CAS on bucket (lock-free)
    Worker 2: visited.add(other)        → different bucket (parallel)
    Worker 3: queue.poll()              → queue's own lock (independent)
    Worker 4: pending.decrementAndGet() → CAS (lock-free)
    → all four proceed simultaneously
```

---

## Version 3: Two Plain Locks — No Fancy Structures

Split by asking: which things MUST be checked together atomically?

```java
while (queue.isEmpty() && inFlight[0] > 0)  // queue + inFlight → same lock
```

`visited` appears nowhere in that condition → separate lock.

```
queueLock   → queue + inFlight + termination
visitedLock → visited set
```

### The trick: dedup first, enqueue separately

Dedup into a local list under visitedLock, then enqueue under queueLock.
Two locks never held simultaneously → no deadlock.

```java
class WebCrawler {

    public List<String> crawl(String startUrl, HtmlParser htmlParser) {
        String targetHost = getHostname(startUrl);

        Object queueLock = new Object();
        Object visitedLock = new Object();

        Queue<String> queue = new LinkedList<>();
        Set<String> visited = new HashSet<>();
        int[] inFlight = {0};

        visited.add(startUrl);
        queue.add(startUrl);

        int workerCount = 4;
        Thread[] workers = new Thread[workerCount];

        for (int i = 0; i < workerCount; i++) {
            workers[i] = new Thread(() -> {
                try {
                    while (true) {
                        String url;

                        // TAKE — queueLock only
                        synchronized (queueLock) {
                            while (queue.isEmpty() && inFlight[0] > 0) {
                                queueLock.wait();
                            }
                            if (queue.isEmpty()) {
                                queueLock.notifyAll();
                                return;
                            }
                            url = queue.poll();
                            inFlight[0]++;
                        }

                        // FETCH — no locks
                        List<String> links = htmlParser.getUrls(url);

                        // DEDUP — visitedLock only
                        List<String> newUrls = new ArrayList<>();
                        synchronized (visitedLock) {
                            for (String link : links) {
                                if (getHostname(link).equals(targetHost)
                                        && !visited.contains(link)) {
                                    visited.add(link);
                                    newUrls.add(link);
                                }
                            }
                        }

                        // ENQUEUE — queueLock only
                        synchronized (queueLock) {
                            for (String newUrl : newUrls) {
                                queue.add(newUrl);
                            }
                            inFlight[0]--;
                            queueLock.notifyAll();
                        }
                    }
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            });
            workers[i].start();
        }

        for (Thread w : workers) {
            try { w.join(); } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }

        synchronized (visitedLock) {
            return new ArrayList<>(visited);
        }
    }

    private String getHostname(String url) {
        int start = url.indexOf("//") + 2;
        int end = url.indexOf("/", start);
        return end == -1 ? url.substring(start) : url.substring(start, end);
    }
}
```

### Why we can't split further

Three locks (queue, inFlight, visited) breaks because queue and inFlight
appear in the same condition:

```
Thread reads: queue.isEmpty() → true     (under queueLock)
                                          Another thread adds to queue
Thread reads: inFlight > 0               (under inFlightLock)
Thread waits                              ← WRONG — queue has work
```

**Rule: things in the same condition check share a lock.**

### Why both locks stay as synchronized

queueLock: one wait condition (work available or done) → synchronized.
visitedLock: zero wait conditions (pure mutual exclusion) → synchronized.

---

## Version 4: Bounded Queue — Forces ReentrantLock

Capacity limit creates a second wait condition on queueLock:

```
Workers wanting work:      "queue empty, someone fetching → wait for URLs"
Workers wanting to enqueue: "queue full → wait for space"
```

Two Conditions enable targeted wake-ups:

```java
notFull.signal();    // only wakes a worker waiting for space
notEmpty.signal();   // only wakes a worker waiting for a URL
```

```java
class WebCrawler {

    public List<String> crawl(String startUrl, HtmlParser htmlParser) {
        String targetHost = getHostname(startUrl);

        int maxQueueSize = 100;

        ReentrantLock queueLock = new ReentrantLock();
        Condition notEmpty = queueLock.newCondition();
        Condition notFull = queueLock.newCondition();
        Object visitedLock = new Object();

        Queue<String> queue = new LinkedList<>();
        Set<String> visited = new HashSet<>();
        int[] inFlight = {0};

        visited.add(startUrl);
        queue.add(startUrl);

        int workerCount = 4;
        Thread[] workers = new Thread[workerCount];

        for (int i = 0; i < workerCount; i++) {
            workers[i] = new Thread(() -> {
                try {
                    while (true) {
                        String url;

                        // TAKE — wait for a URL
                        queueLock.lock();
                        try {
                            while (queue.isEmpty() && inFlight[0] > 0) {
                                notEmpty.await();
                            }
                            if (queue.isEmpty()) {
                                notEmpty.signalAll();
                                return;
                            }
                            url = queue.poll();
                            inFlight[0]++;
                            notFull.signal();
                        } finally {
                            queueLock.unlock();
                        }

                        // FETCH — no locks
                        List<String> links = htmlParser.getUrls(url);

                        // DEDUP — visitedLock only
                        List<String> newUrls = new ArrayList<>();
                        synchronized (visitedLock) {
                            for (String link : links) {
                                if (getHostname(link).equals(targetHost)
                                        && !visited.contains(link)) {
                                    visited.add(link);
                                    newUrls.add(link);
                                }
                            }
                        }

                        // ENQUEUE — wait for space if full
                        queueLock.lock();
                        try {
                            for (String newUrl : newUrls) {
                                while (queue.size() == maxQueueSize) {
                                    notFull.await();
                                }
                                queue.add(newUrl);
                                notEmpty.signal();
                            }
                            inFlight[0]--;
                            notEmpty.signalAll();
                        } finally {
                            queueLock.unlock();
                        }
                    }
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            });
            workers[i].start();
        }

        for (Thread w : workers) {
            try { w.join(); } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }

        synchronized (visitedLock) {
            return new ArrayList<>(visited);
        }
    }

    private String getHostname(String url) {
        int start = url.indexOf("//") + 2;
        int end = url.indexOf("/", start);
        return end == -1 ? url.substring(start) : url.substring(start, end);
    }
}
```

### Why visitedLock stays as synchronized

Zero wait conditions — pure mutual exclusion. Only queueLock graduated to
ReentrantLock because it gained a second wait condition.

---

## Extension 1: Error Handling and Retries

Wrap the fetch so worker threads survive failures. inFlight decrement must
happen in ALL cases via a finally block.

```java
// Replace the FETCH + DEDUP + ENQUEUE phases in any version:

try {
    // FETCH
    List<String> links;
    try {
        links = htmlParser.getUrls(url);
    } catch (Exception e) {
        links = Collections.emptyList();
    }

    // DEDUP + ENQUEUE (same as before)
    synchronized (visitedLock) { /* ... */ }
    synchronized (queueLock) {
        for (String newUrl : newUrls) {
            queue.add(newUrl);
        }
    }
} finally {
    // ALWAYS decrement — even if dedup/enqueue fails
    synchronized (queueLock) {
        inFlight[0]--;
        queueLock.notifyAll();
    }
}
```

### Retry with counter

```java
class CrawlTask {
    String url;
    int retriesLeft;

    CrawlTask(String url, int retries) {
        this.url = url;
        this.retriesLeft = retries;
    }
}

// Queue<String> becomes Queue<CrawlTask>

// on failure:
if (task.retriesLeft > 0) {
    queue.add(new CrawlTask(task.url, task.retriesLeft - 1));
}
```

Retry counter is per-task metadata — no synchronization needed. Re-enqueueing
touches the queue → must happen under the queue lock.

---

## Extension 2: Graceful Shutdown

Add a volatile stop flag. Workers check it each iteration.

```java
private volatile boolean stopped = false;

public void stop() {
    synchronized (queueLock) {
        stopped = true;
        queueLock.notifyAll();
    }
}

// In worker loop:
synchronized (queueLock) {
    while (queue.isEmpty() && inFlight[0] > 0 && !stopped) {
        queueLock.wait();
    }
    if (stopped || queue.isEmpty()) {
        queueLock.notifyAll();
        return;
    }
    // ... take URL
}
```

### Three shutdown strategies

| Strategy | Behavior | How |
|---|---|---|
| Hard stop | Exit immediately, discard queue | Check stopped before fetch AND enqueue |
| Soft stop | Stop accepting new URLs, drain existing | Check stopped only in enqueue |
| Wait for in-flight | Let current fetches finish | stop() sets flag, then join() all workers |

---

## Extension 3: Rate Limiting

Add a Semaphore before the fetch. Completely independent of queue/visited locks.

```java
Semaphore rateLimiter = new Semaphore(maxRequestsPerSecond);
ScheduledExecutorService scheduler = Executors.newSingleThreadScheduledExecutor();

// In worker, before fetch:
rateLimiter.acquire();
List<String> links = htmlParser.getUrls(url);
// release after 1 second — caps throughput
scheduler.schedule(() -> rateLimiter.release(), 1, TimeUnit.SECONDS);
```

### Per-host rate limiting

```java
ConcurrentHashMap<String, Semaphore> rateLimiters = new ConcurrentHashMap<>();

Semaphore limiter = rateLimiters.computeIfAbsent(
    getHostname(url),
    host -> new Semaphore(maxPerHost)
);
limiter.acquire();
```

**Deadlock risk:** If all workers are blocked on acquire() and the token producer
is also blocked on a lock → deadlock. The token producer must NEVER touch the
queue lock or visited lock.

---

## Extension 4: URL Normalization

Pure computation — no synchronization impact. Normalize before every visited check.

```java
private String normalize(String url) {
    URI uri = URI.create(url).normalize();
    String host = uri.getHost().toLowerCase();
    String path = uri.getPath();
    if (path.isEmpty()) path = "/";
    // remove default port, trailing slash, sort query params, remove fragment
    return scheme + "://" + host + path + sortedQuery;
}

// Store normalized URLs in visited, fetch with original:
String normalizedLink = normalize(link);
if (!visited.contains(normalizedLink)) {
    visited.add(normalizedLink);
    queue.add(link);   // original URL for fetching
}
```

---

## Extension 5: Depth Limiting

Per-task metadata — no synchronization change.

```java
class CrawlTask {
    String url;
    int depth;

    CrawlTask(String url, int depth) {
        this.url = url;
        this.depth = depth;
    }
}

// Seed with depth 0
queue.add(new CrawlTask(startUrl, 0));

// When enqueuing:
if (currentTask.depth + 1 <= maxDepth) {
    queue.add(new CrawlTask(link, currentTask.depth + 1));
}
```

---

## Extension 6: Priority Crawling

Swap FIFO queue for PriorityQueue. Lock structure unchanged.

```java
class ScoredUrl implements Comparable<ScoredUrl> {
    String url;
    int priority;

    public int compareTo(ScoredUrl other) {
        return Integer.compare(this.priority, other.priority);
    }
}

PriorityQueue<ScoredUrl> queue = new PriorityQueue<>();
```

PriorityQueue is not thread-safe — still needs the queue lock.

### Advanced: priority workers (two Conditions)

```java
Condition highPriorityAvailable = queueLock.newCondition();
Condition anyAvailable = queueLock.newCondition();

// High-priority URL enqueued → signal both
// Low-priority URL enqueued → signal only anyAvailable
```

---

## Extension 7: Memory Pressure — Bloom Filters

Replace HashSet with a Bloom filter for constant memory at scale.

```java
BloomFilter<String> visited = BloomFilter.create(
    Funnels.stringFunnel(Charsets.UTF_8),
    expectedUrlCount,
    0.001   // 0.1% false positive rate
);

// Usage:
if (!visited.mightContain(normalizedLink)) {
    visited.put(normalizedLink);
    queue.add(link);
}
```

1 billion URLs at 0.1% FP rate → ~1.7 GB (vs ~64 GB for HashSet).

**Thread safety:** Standard Bloom filter is NOT thread-safe. Wrap in
synchronized(visitedLock) — same lock structure, different data structure.

---

## Extension 8: Spider Trap Detection

Cap URLs per hostname. Detection runs during enqueue, already under lock.

```java
ConcurrentHashMap<String, AtomicInteger> urlCountPerHost = new ConcurrentHashMap<>();

// During enqueue:
AtomicInteger count = urlCountPerHost.computeIfAbsent(
    getHostname(link), k -> new AtomicInteger(0)
);
if (count.get() >= MAX_URLS_PER_HOST) {
    continue;
}
count.incrementAndGet();
```

Combine with depth limiting (Extension 5) and URL pattern detection for
comprehensive trap defense.

---

## Extension 9: Distributed Crawling

Single machine → distributed equivalents:

| Single machine | Distributed |
|---|---|
| In-memory queue | Kafka / RabbitMQ / Redis |
| HashSet visited | Redis (SETNX) / Cassandra |
| Worker threads | Worker processes across machines |
| inFlight counter | Redis INCR/DECR / ZooKeeper |
| Termination detection | Distributed coordination |

### Distributed termination

The hard problem — can't check queue + inFlight atomically across machines:

```
1. Centralized coordinator: all state goes through one machine
   Pro: simple. Con: bottleneck, SPOF.

2. Quiescence detection: all machines report idle AND empty.
   Coordinator declares done when all idle for T seconds.

3. Poison pills: machines send "done" messages.
   Coordinator terminates when all report done for T seconds.
```

### Distributed dedup

```
SETNX visited:http://example.com/page 1
→ returns 1 (new — crawl it)
→ returns 0 (exists — skip)
```

Atomic check-and-insert, O(1), but adds network latency per check.
Batch checks to amortize round-trip cost.

---

## Version Comparison

### Contention at each stage

| Version | Locks | Dedup blocks queue? | Queue blocks dedup? | Targeted wakes? |
|---|---|---|---|---|
| 1 Single lock | 1 synchronized | Yes | Yes | No (notifyAll) |
| 2 Fancy structures | 0 explicit | No | No | N/A (lock-free) |
| 3 Two locks | 2 synchronized | No | No | No (notifyAll) |
| 4 Bounded queue | 2 (sync + ReentrantLock) | No | No | Yes (2 Conditions) |

### What drove each transition

| Transition | Trigger | Principle |
|---|---|---|
| 1 → 2 | Independent concerns serialized | Use concurrent structures |
| 2 → 3 | "No fancy structures" | Split by condition check membership |
| 3 → 4 | Unbounded queue | Bounded → second wait condition → ReentrantLock |

### Decision rules

**"Can this be split?"** → Do they share a condition check? Same check = same lock.

**"synchronized or ReentrantLock?"** → Count wait conditions per lock. One = synchronized. Two+ = ReentrantLock.

**"Where's the lock boundary?"** → Lock for minimum time. Fetch outside. Only mutations inside.

---

## Extension Compatibility

| Extension | Touches queue lock? | Touches visited lock? | Adds primitives? |
|---|---|---|---|
| Error handling | Yes (finally block) | No | No |
| Graceful shutdown | Yes (stop flag) | No | volatile boolean |
| Rate limiting | No (separate Semaphore) | No | Semaphore |
| URL normalization | No (pure computation) | Yes (normalize) | No |
| Depth limiting | Yes (CrawlTask) | No | No |
| Priority crawling | Yes (PriorityQueue) | No | Comparable |
| Bloom filter | No | Yes (swap set) | BloomFilter |
| Spider traps | Yes (count check) | No | AtomicInteger |
| Distributed | Replaces everything | Replaces everything | Kafka, Redis |

Most extensions change one component while leaving the synchronization intact.
That's the sign of a good design — locking architecture is independent of
business logic.

---

## Patterns Reused from Earlier Problems

| Component | Pattern from |
|---|---|
| Worker loop pulling from queue | ThreadPool |
| while (empty && inFlight > 0) wait | ClosableBoundedQueue drain |
| visited.add() atomic dedup | ConcurrentHashMap (KeyedTaskExecutor) |
| Fetch outside lock, enqueue under | VersionedValueStore phase separation |
| signalAll on termination | CountDownLatch / Promise |
| Bounded queue with 2 Conditions | ClosableBoundedQueue |
| Striped per-key locking | TTL Cache striped |
| inFlight counter | New — tracks active work for termination |
