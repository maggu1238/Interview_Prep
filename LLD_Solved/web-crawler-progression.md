# Web Crawler — Implementation Progression

## The Problem

Given a startUrl and an HtmlParser that returns every link on a page, crawl every
reachable same-host URL using multiple worker threads. Return the complete list.

Three challenges: deduplication (don't crawl twice), concurrency (fetch pages in
parallel), and termination (know when the entire graph is explored).

---

## Step 0: Understanding Why This Is Hard

The naive single-threaded solution is trivial:

```java
public List<String> crawl(String startUrl, HtmlParser htmlParser) {
    Set<String> visited = new HashSet<>();
    Queue<String> queue = new LinkedList<>();
    String host = getHostname(startUrl);

    visited.add(startUrl);
    queue.add(startUrl);

    while (!queue.isEmpty()) {
        String url = queue.poll();
        for (String link : htmlParser.getUrls(url)) {
            if (getHostname(link).equals(host) && !visited.contains(link)) {
                visited.add(link);
                queue.add(link);
            }
        }
    }
    return new ArrayList<>(visited);
}
```

This works but fetches one page at a time. If each fetch takes 200ms and there are
1000 pages, that's 200 seconds. With 10 workers fetching in parallel, it's 20 seconds.

The moment you add multiple workers, three races appear:

**Race 1 — Dedup:** Two workers discover the same URL simultaneously. Both check
`visited.contains(link)` → false. Both add it. Both enqueue it. Now it gets crawled twice.

**Race 2 — Queue:** Two workers call `queue.poll()` at the same time on a LinkedList.
Internal pointers get corrupted — lost entries, null pointer exceptions, infinite loops.

**Race 3 — Termination:** Worker A takes the last URL from the queue. Worker B checks
`queue.isEmpty()` → true and exits. But Worker A is about to discover 10 new URLs. Worker B
left too early.

Every version below solves all three. The progression is about reducing contention.

---

## Version 1: Single Lock — Correct and Simple

**Philosophy:** Put everything behind one lock. Maximum safety, maximum contention.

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

### Design decisions explained

**Why `synchronized` and not `ReentrantLock`?**

Count the wait conditions. Every worker waits for the exact same thing:

```java
while (queue.isEmpty() && inFlight[0] > 0)
```

One wait condition → `synchronized` is sufficient. No need for multiple Conditions.

**Why `inFlight` exists — the termination problem:**

Queue being empty is NOT enough to declare termination. A worker might be mid-fetch
and about to add new URLs. The real termination condition is:

```
done = queue.isEmpty() AND inFlight == 0
```

Trace through to see why:

```
Queue: [url1]    inFlight: 0

Worker A: takes url1       → Queue: []  inFlight: 1
Worker B: checks queue     → empty!
          checks inFlight  → 1, someone is working
          → waits (correct!)

Worker A: finishes fetch, adds url2, url3
          → Queue: [url2, url3]  inFlight: 0
          → notifyAll()

Worker B: wakes up, takes url2 → continues working
```

Without inFlight, Worker B would have exited when it saw the empty queue.

**Why fetch is outside the lock:**

```java
synchronized (lock) {
    url = queue.poll();        // take URL
    inFlight[0]++;
}
// lock released here
List<String> links = htmlParser.getUrls(url);   // slow I/O — 200ms
// other workers can take URLs and fetch in parallel
synchronized (lock) {
    // enqueue discoveries
}
```

If the fetch happened inside the lock, every other worker would block for 200ms
waiting for one worker to finish its HTTP request. All parallelism would be destroyed.

**Why `notifyAll` and not `notify`?**

Multiple workers could be waiting. `notify` wakes one — the others stay asleep even
though there might be URLs for them. `notifyAll` wakes everyone; each rechecks the
condition and either takes work or goes back to sleep.

### What's wrong with this version

Trace two workers finishing fetches simultaneously:

```
Worker 1: has 50 new URLs to enqueue
    synchronized (lock) → enters
        loop: check visited, add to visited, add to queue (×50)
        inFlight--
        notifyAll
    → exits

Worker 2: finished its fetch, wants to enqueue its URLs
    synchronized (lock) → BLOCKS for entire duration of Worker 1's enqueue

Worker 3: idle, wants to take next URL from queue
    synchronized (lock) → BLOCKS — even though it doesn't touch visited at all

Worker 4: idle, wants to take next URL
    synchronized (lock) → BLOCKS
```

Worker 2's enqueue, Worker 3's dequeue, and Worker 4's dequeue are all independent
operations, but they're serialized behind one lock. The visited set check has nothing
to do with queue operations, yet they block each other.

---

## Version 2: Fancy Concurrent Structures — Maximum Concurrency

**Philosophy:** Replace the single lock with purpose-built concurrent primitives.
Each concern gets its own lock-free or fine-grained-locking structure.

### What each structure replaces

| Single lock version            | Concurrent replacement              | Why faster                    |
|-------------------------------|-------------------------------------|-------------------------------|
| `HashSet` + lock for dedup     | `ConcurrentHashMap.newKeySet()`     | Per-bucket locking, lock-free reads |
| `LinkedList` + lock for queue  | `LinkedBlockingQueue`               | Own internal lock, built-in blocking |
| `int inFlight` + lock          | `AtomicInteger`                     | Lock-free CAS operations      |
| `boolean done` + wait/notify   | `CountDownLatch`                    | Purpose-built one-shot signal  |

### The key insight: merge inFlight and queue size into one counter

Instead of separately tracking "how many items in queue" and "how many workers fetching,"
use a single `AtomicInteger pending`:

```
pending++ when a URL is enqueued     (work created)
pending-- when a fetch completes     (work finished)
pending == 0 means: nothing queued AND nothing in flight → done
```

This eliminates the need to check two variables atomically under one lock.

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

### How the pending counter works — traced through the example

```
Start: pending = 0

Enqueue "yahoo.com/topics/"    → pending = 1

Worker 1 takes "topics/"       → pending still 1 (in flight)
  fetch returns: [yahoo/news, google/news]
  google/news → different host, skip
  yahoo/news  → same host, visited.add() returns true
    → pending.incrementAndGet() → pending = 2
    → queue.add(yahoo/news)
  pending.decrementAndGet()    → pending = 1 (topics/ done)

Worker 2 takes "yahoo/news"    → pending still 1
  fetch returns: [yahoo.com, yahoo/us]
  yahoo.com → visited.add() returns true → pending = 2
  yahoo/us  → visited.add() returns true → pending = 3
  pending.decrementAndGet()    → pending = 2

Worker 1 takes "yahoo.com"     → pending still 2
  fetch returns: [] (no new links)
  pending.decrementAndGet()    → pending = 1

Worker 2 takes "yahoo/us"      → pending still 1
  fetch returns: [] (no new links)
  pending.decrementAndGet()    → pending = 0  ← done.countDown()!
```

### Why this is faster — contention comparison

```
Version 1 (single lock):
    Worker 1 enqueuing URLs → lock held
    Worker 2 wants to dedup → BLOCKS (same lock)
    Worker 3 wants next URL → BLOCKS (same lock)

Version 2 (concurrent structures):
    Worker 1: visited.add(link)         → CAS on bucket (lock-free)
    Worker 2: visited.add(other_link)   → CAS on different bucket (parallel)
    Worker 3: queue.poll()              → queue's own lock (independent)
    Worker 4: pending.decrementAndGet() → CAS (lock-free)
    → all four proceed simultaneously
```

### The poll timeout tradeoff

```java
String url = queue.poll(50, TimeUnit.MILLISECONDS);
if (url == null) continue;
```

Workers poll with a 50ms timeout. If nothing arrives, they loop back and check if
`done.getCount() > 0`. This wastes up to 50ms at termination (workers don't realize
it's done until their current poll times out). The alternative — `queue.take()` with
no timeout — would block forever because there's no `close()` on the queue.

---

## Version 3: Two Plain Locks — No Fancy Structures

**Philosophy:** The interviewer says "no ConcurrentHashMap, no BlockingQueue, no
AtomicInteger." Back to plain primitives, but split intelligently.

### Deciding what to split

Ask: which things MUST be checked together atomically?

```java
while (queue.isEmpty() && inFlight[0] > 0) {
    lock.wait();
}
```

`queue` and `inFlight` appear in the same condition → must share a lock.

`visited` appears nowhere in that condition. It's checked only during enqueue:

```java
if (!visited.contains(link)) {
    visited.add(link);
    queue.add(link);      // this touches the queue, but can be deferred
}
```

The dedup check is independent. Separate it:

```
queueLock   → queue + inFlight + termination (tightly coupled)
visitedLock → visited set (independent)
```

### The trick: dedup first, enqueue separately

If visited and queue shared a lock, splitting would be impossible. But you can dedup
into a local list first, then enqueue under the queue lock:

```java
// Phase 1: dedup under visitedLock
List<String> newUrls = new ArrayList<>();
synchronized (visitedLock) {
    for (String link : links) {
        if (getHostname(link).equals(targetHost) && !visited.contains(link)) {
            visited.add(link);
            newUrls.add(link);        // collect, don't enqueue yet
        }
    }
}

// Phase 2: enqueue under queueLock
synchronized (queueLock) {
    for (String url : newUrls) {
        queue.add(url);
    }
    inFlight[0]--;
    queueLock.notifyAll();
}
```

Two locks are never held at the same time → no deadlock possible.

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

### Contention comparison with Version 1

```
Version 1 (single lock):
    Worker 1: lock → dedup 50 URLs → enqueue 10 → unlock
    Worker 2: BLOCKS entire time (wants to dedup its own URLs)
    Worker 3: BLOCKS entire time (wants to take from queue)

Version 3 (two locks):
    Worker 1: visitedLock → dedup 50 URLs → unlock visitedLock
    Worker 2: visitedLock → BLOCKS only during dedup (not during enqueue)
    Worker 3: queueLock → takes URL → proceeds immediately
              ↑ completely independent of Worker 1's dedup
```

Worker 3 never waits for dedup to finish. That's the win.

### Why we can't split further

You might think: three locks — queueLock, inFlightLock, visitedLock. But:

```java
while (queue.isEmpty() && inFlight[0] > 0)
```

Both must be read atomically. Under separate locks:

```
Thread reads: queue.isEmpty() → true     (under queueLock)
                                          Another thread adds to queue
Thread reads: inFlight[0] > 0 → true     (under inFlightLock)
Thread decides to wait                    ← WRONG — queue has work!
```

**Rule: things in the same condition check share a lock.**

---

## Version 4: Bounded Queue — Forces ReentrantLock

**Philosophy:** Real crawlers can't let the queue grow to millions of URLs. Add a
capacity limit. This creates a second wait condition, which forces the upgrade from
synchronized to ReentrantLock.

### The new problem

With an unbounded queue, enqueue never blocks — workers just add URLs and move on.
With a bounded queue:

```
Worker finishing fetch: "I found 50 new URLs but queue is full → wait for space"
Worker wanting work:    "Queue is empty but someone is fetching → wait for URLs"
```

Two distinct groups waiting for different things on the same lock. This is exactly the
ClosableBoundedQueue pattern — producers (enqueuers) wait for "not full," consumers
(workers) wait for "not empty."

With `synchronized` + `notifyAll`, every wake-up disturbs everyone:

```
Worker takes a URL from queue → space opened → notifyAll
    → wakes workers waiting for URLs (WRONG group — they need items, not space)
    → wakes workers waiting for space (correct group)
```

Two Conditions fix this:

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
                            notFull.signal();       // freed a slot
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

### Trace: bounded queue in action (capacity = 3)

```
Queue: [url1, url2, url3]  (full, capacity 3)
inFlight: 1 (Worker A is fetching, found 5 new URLs to enqueue)

Worker A: queueLock.lock()
    queue.size() == 3 == maxQueueSize
    → notFull.await()  (releases queueLock, parks)

Worker B: queueLock.lock()
    queue is not empty → takes url1
    inFlight++
    notFull.signal()   → wakes Worker A (space available now)
    queueLock.unlock()

Worker A: wakes from notFull.await()
    queue.size() == 2 < 3 → adds newUrl1
    notEmpty.signal()      → wakes any worker waiting for URLs
    loop continues: queue.size() == 3 == maxQueueSize → notFull.await() again
    (repeats until all 5 URLs are enqueued)
```

### Why visitedLock stays as synchronized

visitedLock still has zero wait conditions — nobody calls wait() on it. It's pure
mutual exclusion. So synchronized remains the right tool. Only queueLock graduated
to ReentrantLock because it gained a second wait condition.

---

## The Full Progression Summary

```
Version 1: Single Lock (synchronized)
    ↓ Problem: dedup blocks queue access, queue blocks dedup
    ↓ Fix: use structures with their own internal locks

Version 2: Fancy Concurrent Structures
    ↓ Problem: interviewer says "no fancy structures"
    ↓ Fix: split by asking "what must be checked atomically together?"

Version 3: Two Plain Locks (synchronized)
    ↓ Problem: unbounded queue can exhaust memory
    ↓ Fix: add capacity limit → creates second wait condition

Version 4: Bounded Queue (ReentrantLock + 2 Conditions)
    → Final form: minimal contention, bounded memory, targeted wake-ups
```

### Contention at each stage

| Version | Locks | Dedup blocks queue? | Queue blocks dedup? | Targeted wakes? |
|---------|-------|--------------------|--------------------|-----------------|
| 1       | 1 (synchronized) | Yes | Yes | No (notifyAll) |
| 2       | 0 explicit (internal fine-grained) | No | No | N/A (lock-free) |
| 3       | 2 (synchronized) | No | No | No (notifyAll) |
| 4       | 2 (synchronized + ReentrantLock) | No | No | Yes (2 Conditions) |

### What drove each transition

| Transition | Trigger | Core principle |
|-----------|---------|----------------|
| 1 → 2 | Different concerns serialized unnecessarily | Independent operations need independent locks |
| 2 → 3 | "No fancy structures" constraint | Every concurrent structure is just lock + condition + while loop |
| 3 → 4 | Bounded queue creates second wait condition | Two wait reasons on one lock → ReentrantLock + Conditions |

### Decision rules that emerged

**"Can this be split?"** → Ask if the things share a condition check. Same condition
check = same lock. Different condition checks = can be separate locks.

**"synchronized or ReentrantLock?"** → Count wait conditions per lock. One = synchronized.
Two = ReentrantLock + Conditions.

**"Where does the lock boundary go?"** → Lock for the minimum time needed. Fetch/compute
outside. Only queue mutations and state checks inside.

---

## Interview Follow-Up Extensions

These are the extensions an interviewer is likely to ask after you present any of the
versions above. Each one is a self-contained improvement. They're ordered from most
likely to least likely in a real interview, and each includes the concurrency angle
the interviewer is really probing for.

---

### Extension 1: Error Handling and Retries

**Interviewer prompt:** "What happens if getUrls() throws for one page?"

**The problem:** An unhandled exception kills the worker thread. The inFlight counter
is never decremented (the finally block doesn't cover it in the current design). Other
workers eventually see `queue.isEmpty() && inFlight > 0` forever — the crawler hangs.

**The fix — resilient worker loop:**

```java
// inside the worker loop, wrap the fetch
List<String> links;
try {
    links = htmlParser.getUrls(url);
} catch (Exception e) {
    links = Collections.emptyList();  // skip this URL, keep worker alive
}
```

The inFlight decrement must happen in ALL cases — success, failure, or exception. Move
it into a finally-like structure:

```java
// TAKE
synchronized (lock) {
    url = queue.poll();
    inFlight[0]++;
}

try {
    // FETCH
    List<String> links;
    try {
        links = htmlParser.getUrls(url);
    } catch (Exception e) {
        links = Collections.emptyList();
    }

    // DEDUP + ENQUEUE
    synchronized (lock) {
        for (String link : links) { /* ... */ }
    }
} finally {
    // ALWAYS decrement — even if dedup/enqueue somehow fails
    synchronized (lock) {
        inFlight[0]--;
        lock.notifyAll();
    }
}
```

**Retry extension:** Track attempt count per URL. On failure, re-enqueue with a
decremented retry counter:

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

// on fetch failure:
if (task.retriesLeft > 0) {
    queue.add(new CrawlTask(task.url, task.retriesLeft - 1));
}
```

**Concurrency angle:** The retry counter is part of the task object, not shared state,
so it needs no synchronization. But re-enqueueing does touch the queue — it must happen
under the queue lock.

**Advanced follow-up — exponential backoff:** Don't retry immediately. Use a
`DelayQueue<DelayedCrawlTask>` where each retry has an increasing delay. This prevents
hammering a failing server. The concurrency question: `DelayQueue` is its own blocking
structure with internal locking — integrating it means workers must poll from two
different queues (the main queue and the retry queue), or you merge them.

---

### Extension 2: Graceful Shutdown

**Interviewer prompt:** "What if you want to stop the crawl before it finishes?"

**The problem:** Currently the only way to stop is to wait for the entire reachable
graph to be explored. A real crawler needs a `stop()` method — time limit reached,
user cancelled, or resource budget exhausted.

**The fix — add a volatile stop flag:**

```java
private volatile boolean stopped = false;

public void stop() {
    synchronized (lock) {
        stopped = true;
        lock.notifyAll();    // wake all workers so they see the flag
    }
}
```

Workers check the flag at the top of each iteration:

```java
while (true) {
    synchronized (lock) {
        while (queue.isEmpty() && inFlight[0] > 0 && !stopped) {
            lock.wait();
        }
        if (stopped || queue.isEmpty()) {
            lock.notifyAll();
            return;
        }
        url = queue.poll();
        inFlight[0]++;
    }
    // fetch...
}
```

**Concurrency subtlety — drain vs abandon:**

| Strategy | Behavior | Implementation |
|----------|----------|----------------|
| Hard stop | Workers exit immediately, discard queue | Check `stopped` before fetch AND before enqueue |
| Soft stop | Stop accepting new URLs, drain existing | Only check `stopped` in the enqueue phase |
| Wait for in-flight | Let current fetches finish, then exit | `stop()` sets flag, then calls `join()` on all workers |

The interviewer wants to hear you articulate the tradeoff. Hard stop loses work.
Soft stop may take a while if the queue is large. Wait-for-in-flight is the ThreadPool
shutdown pattern — `stop()` blocks until workers finish their current task.

**Thread safety of the stop flag:** Marked `volatile` so the write from the thread
calling `stop()` is immediately visible to all worker threads. Without `volatile`, a
worker might cache `stopped = false` and never see the update.

---

### Extension 3: Rate Limiting

**Interviewer prompt:** "Don't overwhelm the server — limit to N requests per second."

**The problem:** 10 workers firing requests as fast as possible can DDoS a small server
or get your IP blocked. Real crawlers respect rate limits.

**Approach 1 — Semaphore with timed release (simplest):**

```java
Semaphore rateLimiter = new Semaphore(maxRequestsPerSecond);

// in worker, before fetch:
rateLimiter.acquire();

// after fetch, release on a timer — not immediately
ScheduledExecutorService scheduler = Executors.newSingleThreadScheduledExecutor();

// in worker:
rateLimiter.acquire();
List<String> links = htmlParser.getUrls(url);
scheduler.schedule(() -> rateLimiter.release(), 1, TimeUnit.SECONDS);
```

Each permit is "used" for 1 second regardless of how fast the fetch completes. This
caps throughput at N requests per second.

**Approach 2 — Token bucket (more sophisticated):**

A background thread adds permits at a fixed rate:

```java
// background thread
while (!stopped) {
    Thread.sleep(1000 / tokensPerSecond);
    if (rateLimiter.availablePermits() < maxBurst) {
        rateLimiter.release();  // add one token
    }
}
```

Workers acquire before fetching. Allows bursts up to `maxBurst` then enforces the
steady rate.

**Concurrency angle — deadlock risk:** If all workers are blocked on `rateLimiter.acquire()`
and the token-producing thread is also blocked on something (maybe the queue lock?), the
crawler deadlocks. The token producer must NEVER touch the queue lock or the visited lock.
Keep it completely independent — its only interaction with workers is through the Semaphore.

**Per-host rate limiting:** If crawling multiple hosts (extension of the original
problem), use a `ConcurrentHashMap<String, Semaphore>` — one rate limiter per hostname:

```java
Semaphore limiter = rateLimiters.computeIfAbsent(
    getHostname(url),
    host -> new Semaphore(maxPerHost)
);
limiter.acquire();
```

---

### Extension 4: URL Normalization

**Interviewer prompt:** "What about URLs that look different but point to the same page?"

**The problem:**

```
http://Example.com/Path   and   http://example.com/path     — case difference
http://example.com/       and   http://example.com           — trailing slash
http://example.com:80/    and   http://example.com/          — default port
http://example.com/a/../b and   http://example.com/b         — path traversal
http://example.com/page?b=2&a=1 and http://example.com/page?a=1&b=2 — param order
```

Without normalization, your visited set treats these as different URLs and crawls
duplicates, wasting time and potentially creating infinite loops.

**The fix — normalize before every visited check:**

```java
private String normalize(String url) {
    // lowercase the scheme and hostname
    // remove default port (:80 for http, :443 for https)
    // remove trailing slash
    // resolve path traversals (/../, /./)
    // sort query parameters
    // remove fragment (#section)
    URI uri = URI.create(url).normalize();
    String host = uri.getHost().toLowerCase();
    String path = uri.getPath();
    if (path.isEmpty()) path = "/";
    // ... build normalized string
    return normalized;
}
```

Apply it everywhere:

```java
String normalizedStart = normalize(startUrl);
visited.add(normalizedStart);

// in the enqueue phase:
String normalizedLink = normalize(link);
if (!visited.contains(normalizedLink)) {
    visited.add(normalizedLink);
    queue.add(link);   // enqueue the ORIGINAL URL for fetching
}
```

**Concurrency impact:** Minimal — `normalize()` is pure computation with no shared
state. It runs inside the visited lock section but adds no new synchronization concerns.
The key insight is to store normalized URLs in the visited set but fetch using the
original URL (the server might care about the exact form).

---

### Extension 5: Depth Limiting

**Interviewer prompt:** "Only crawl pages within N hops of the start URL."

**The fix — track depth alongside each URL:**

```java
class CrawlTask {
    String url;
    int depth;

    CrawlTask(String url, int depth) {
        this.url = url;
        this.depth = depth;
    }
}

// Queue<String> becomes Queue<CrawlTask>

// seed with depth 0
queue.add(new CrawlTask(startUrl, 0));

// when enqueuing discoveries:
if (currentTask.depth + 1 <= maxDepth) {
    queue.add(new CrawlTask(link, currentTask.depth + 1));
}
// if over max depth, simply don't enqueue — effectively pruning the BFS
```

**Concurrency impact:** Almost none. Depth is per-task metadata, not shared state.
The only change to synchronization is that the queue now holds `CrawlTask` objects
instead of strings. The depth check happens during the enqueue phase, which is already
under the lock.

**Design insight:** This tests whether your architecture cleanly separates metadata
from synchronization. The lock doesn't care about depth — it protects the queue
structure. The depth decision is a filtering step that happens to run inside the
locked section.

---

### Extension 6: Priority Crawling

**Interviewer prompt:** "Crawl more important pages first."

**The fix — replace FIFO queue with a priority queue:**

```java
class ScoredUrl implements Comparable<ScoredUrl> {
    String url;
    int priority;  // lower = higher priority (depth, PageRank, etc.)

    public int compareTo(ScoredUrl other) {
        return Integer.compare(this.priority, other.priority);
    }
}

// Queue<String> becomes PriorityQueue<ScoredUrl>
PriorityQueue<ScoredUrl> queue = new PriorityQueue<>();
```

**Concurrency impact:** `PriorityQueue` is not thread-safe, so it still needs your lock
(same as LinkedList). The synchronization code doesn't change at all — only the queue
implementation swaps out.

**Advanced follow-up — priority workers:** If some workers should handle only
high-priority URLs and others handle anything, you now have two wait conditions:

```java
Condition highPriorityAvailable = queueLock.newCondition();
Condition anyAvailable = queueLock.newCondition();
```

High-priority workers wait on `highPriorityAvailable`. Normal workers wait on
`anyAvailable`. When enqueuing a high-priority URL, signal both. When enqueuing a
low-priority URL, signal only `anyAvailable`. This is the ClosableBoundedQueue
two-Condition pattern applied differently.

---

### Extension 7: Memory Pressure — Bloom Filters

**Interviewer prompt:** "What if there are billions of URLs? The visited set will
exhaust memory."

**The problem:** A HashSet storing 1 billion URLs as strings consumes ~64 GB of memory.
A real web-scale crawler can't keep the full visited set in RAM.

**Approach 1 — Bloom filter (probabilistic, constant memory):**

```java
// Instead of Set<String> visited = new HashSet<>();
BloomFilter<String> visited = BloomFilter.create(
    Funnels.stringFunnel(Charsets.UTF_8),
    expectedUrlCount,    // estimated total URLs
    0.001                // 0.1% false positive rate
);

// Usage is identical:
if (!visited.mightContain(normalizedLink)) {
    visited.put(normalizedLink);
    queue.add(link);
}
```

A Bloom filter for 1 billion URLs at 0.1% false positive rate uses ~1.7 GB — 40x less
than the HashSet.

**Tradeoff:** False positives mean occasionally skipping a URL you haven't actually
visited. False negatives never happen — you'll never crawl the same URL twice. For a
web crawler, missing 0.1% of pages is acceptable. Crawling duplicates is not.

**Concurrency angle:** A standard Bloom filter is NOT thread-safe. Multiple threads
calling `put()` concurrently can corrupt the internal bit array. Options:

```java
// Option 1: wrap in synchronized (simple, more contention)
synchronized (visitedLock) {
    if (!visited.mightContain(link)) {
        visited.put(link);
        newUrls.add(link);
    }
}

// Option 2: use a thread-safe implementation
// Guava doesn't provide one, but you can partition into segments
// (same idea as ConcurrentHashMap — per-segment locks)
```

**Approach 2 — Disk-backed set:**

Store visited URLs in a local database (RocksDB, LevelDB, SQLite):

```java
// Pseudocode
RocksDB visitedDb = RocksDB.open(options, "/tmp/visited");

boolean isNew = visitedDb.get(normalizedLink.getBytes()) == null;
if (isNew) {
    visitedDb.put(normalizedLink.getBytes(), EMPTY_VALUE);
    queue.add(link);
}
```

**Concurrency angle:** Disk I/O under a lock is devastating for throughput. If the
visited check takes 1ms (SSD read) and you hold the lock the entire time, you've
serialized workers at 1000 checks/second max. Solutions: batch writes, read-ahead
cache, or async write-behind where you optimistically add to the queue and
deduplicate later.

---

### Extension 8: Spider Trap Detection

**Interviewer prompt:** "What if a page generates infinite unique URLs?"

**The problem:** Some pages dynamically generate links:

```
/page?id=1 → links to /page?id=2
/page?id=2 → links to /page?id=3
... infinite
```

Calendar pages are classic traps:

```
/calendar/2024/01 → links to /calendar/2024/02
/calendar/2024/02 → links to /calendar/2024/03
... infinite
```

Your crawler follows all of them forever.

**Defense layers:**

```java
// 1. Cap total URLs per hostname
Map<String, AtomicInteger> urlCountPerHost = new ConcurrentHashMap<>();

// in enqueue phase:
AtomicInteger count = urlCountPerHost.computeIfAbsent(
    getHostname(link), k -> new AtomicInteger(0)
);
if (count.get() >= MAX_URLS_PER_HOST) {
    continue;  // skip — this host has too many URLs
}
count.incrementAndGet();

// 2. Cap depth (Extension 5 already handles this)
if (currentDepth + 1 > maxDepth) continue;

// 3. Detect URL patterns
// If more than N URLs match the same path template (differing only in
// a query parameter), stop following that pattern
// e.g., /page?id=* seen 1000 times → stop
```

**Concurrency angle:** The per-host counter uses `AtomicInteger` inside a
`ConcurrentHashMap` — both lock-free. The pattern detection logic runs during the
enqueue phase, already inside the lock. The key concern is keeping detection fast
because it runs under the lock — an O(n) scan over all seen URLs would be a bottleneck.
Use a HashSet of URL path templates for O(1) lookup.

---

### Extension 9: Distributed Crawling

**Interviewer prompt:** "Scale this to multiple machines."

This is where the problem pivots from a coding exercise into system design. Every
component maps to a distributed equivalent:

| Single machine | Distributed |
|---|---|
| In-memory queue | Message queue (Kafka, RabbitMQ, Redis) |
| HashSet visited | Distributed cache (Redis) or database (Cassandra) |
| Worker threads | Worker processes across machines |
| inFlight counter | Distributed counter (Redis INCR/DECR, ZooKeeper) |
| Termination detection | Distributed coordination |

**The hard problem — distributed termination:**

On a single machine, `queue.isEmpty() && inFlight == 0` is checked atomically under
one lock. Across machines:

```
Machine A checks: its local queue is empty
Machine B checks: its local queue is empty
Machine A checks: global inFlight counter is 0
    → but Machine C just added 10 URLs to Machine B's queue 1ms ago
    → Machine A concludes "done" → WRONG
```

Solutions:

```
1. Centralized coordinator: one machine tracks global state.
   All enqueues and completions go through it.
   Pro: simple logic. Con: single point of failure, bottleneck.

2. Quiescence detection: each machine reports "I'm idle AND my queue
   is empty." Coordinator declares done only when ALL machines report
   idle AND the global inFlight counter has been zero for T seconds.
   The timeout guards against messages in transit.

3. Poison pills: when a machine finishes its queue and has no inFlight
   work, it sends a "done" message. Coordinator counts done messages.
   When all machines have sent "done" and no new URLs have appeared
   for T seconds, terminate.
```

**Consistency of the visited set:**

With Redis as the visited set, `SETNX` (set if not exists) is the distributed
equivalent of `ConcurrentHashMap.computeIfAbsent` — atomic check-and-insert:

```
SETNX visited:http://example.com/page 1
→ returns 1 (inserted, this URL is new — crawl it)
→ returns 0 (already existed — skip it)
```

This is lock-free and O(1), but adds network latency to every dedup check.
Batch the checks to amortize the round-trip cost.

---

### Follow-Up Likelihood Ranking

| Extension | Interview likelihood | What it really tests |
|---|---|---|
| 1. Error handling / retry | Very high | Worker resilience, production thinking |
| 2. Graceful shutdown | Very high | Clean termination (ThreadPool pattern) |
| 3. Rate limiting | High | Layering concurrency primitives |
| 4. URL normalization | High | Correctness, attention to detail |
| 5. Depth limiting | Medium | Clean design separation |
| 6. Priority crawling | Medium | Data structure swap under concurrency |
| 7. Memory pressure | Medium-high | Scalability, alternative data structures |
| 8. Spider trap detection | Low | Edge case awareness |
| 9. Distributed | High (senior/staff) | System design bridge |

The first three are almost guaranteed because they test concurrency directly. The
distributed question is how the interviewer pivots from coding into system design.

---

### How Extensions Layer Onto Each Version

Each extension is independent and can be applied to any version. Here's the compatibility:

| Extension | Touches queue lock? | Touches visited lock? | Adds new primitives? |
|---|---|---|---|
| Error handling | Yes (inFlight decrement in finally) | No | No |
| Graceful shutdown | Yes (stop flag in wait condition) | No | volatile boolean |
| Rate limiting | No (separate Semaphore before fetch) | No | Semaphore or ScheduledExecutor |
| URL normalization | No (pure computation) | Yes (normalize before check) | No |
| Depth limiting | Yes (CrawlTask instead of String) | No | No |
| Priority crawling | Yes (PriorityQueue swap) | No | Comparable wrapper |
| Bloom filter | No | Yes (swap HashSet for BloomFilter) | BloomFilter |
| Spider traps | Yes (count check before enqueue) | No | AtomicInteger per host |
| Distributed | Replaces everything | Replaces everything | Kafka, Redis, ZooKeeper |

The key insight: most extensions change one component while leaving the synchronization
structure intact. That's the sign of a good design — the locking architecture is
independent of the business logic layered on top.
