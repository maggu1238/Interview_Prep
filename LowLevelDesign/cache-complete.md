# Thread-Safe Cache — Complete Implementation

## Architecture Overview

```
Version 1: TTL Cache — Single Lock
    HashMap + TreeMap, one synchronized block

Version 2: TTL Cache — Striped Locks
    16 independent partitions, each with its own HashMap + TreeMap + lock

Version 3: TTL Cache — Bounded with Wait
    Capacity limit, threads wait for space, notifyAll on eviction

Version 4: LRU Cache — Single Lock
    HashMap + Doubly-Linked List, one synchronized block

Version 5: LRU Cache — Concurrent Approaches
    5a: ReadWriteLock (approximate LRU, parallel reads)
    5b: Buffered access recording (near-exact LRU, batched updates)
    5c: Per-segment striped LRU (per-stripe exact, global approximate)

Extensions:
    TTL + LRU Combined
    Compute-on-Miss
    Cache Statistics
```

---

## Version 1: TTL Cache — Single Lock

HashMap for O(1) lookup. TreeMap keyed by expiry time for efficient bulk
eviction via `headMap()`. One lock guards everything.

```java
class TTLCache {
    private final LongSupplier clock;
    private final Object lock = new Object();
    private final HashMap<Integer, long[]> data = new HashMap<>();
    // long[] = {value, expiryTime}
    private final TreeMap<Long, Set<Integer>> expiryMap = new TreeMap<>();

    public TTLCache(LongSupplier clock) {
        this.clock = clock;
    }

    public void put(int key, int value, long ttlMillis) {
        synchronized (lock) {
            long expiryTime = clock.getAsLong() + ttlMillis;

            // if key exists, remove from old expiry bucket
            if (data.containsKey(key)) {
                long oldExpiry = data.get(key)[1];
                removeFromExpiryMap(key, oldExpiry);
            }

            // insert/replace
            data.put(key, new long[]{value, expiryTime});
            expiryMap.computeIfAbsent(expiryTime, k -> new HashSet<>())
                     .add(key);
        }
    }

    public int get(int key) {
        synchronized (lock) {
            long[] entry = data.get(key);
            if (entry == null) return -1;

            if (clock.getAsLong() >= entry[1]) {
                removeEntry(key, entry[1]);
                return -1;
            }

            return (int) entry[0];
        }
    }

    public int size() {
        synchronized (lock) {
            evictExpired();
            return data.size();
        }
    }

    private void evictExpired() {
        long now = clock.getAsLong();
        // headMap(now, true) → all expiry times <= now
        // view-backed: clear() removes from the actual TreeMap
        NavigableMap<Long, Set<Integer>> expired = expiryMap.headMap(now, true);

        for (Set<Integer> bucket : expired.values()) {
            for (int key : bucket) {
                data.remove(key);
            }
        }
        expired.clear();
    }

    private void removeEntry(int key, long expiryTime) {
        data.remove(key);
        removeFromExpiryMap(key, expiryTime);
    }

    private void removeFromExpiryMap(int key, long expiryTime) {
        Set<Integer> bucket = expiryMap.get(expiryTime);
        if (bucket != null) {
            bucket.remove(key);
            if (bucket.isEmpty()) {
                expiryMap.remove(expiryTime);
            }
        }
    }
}
```

### Why synchronized?

No wait conditions. Every operation is a quick in-memory lookup or mutation.
Pure mutual exclusion → synchronized is the right tool.

### Why TreeMap + headMap?

Without it, `size()` scans every entry to find expired ones — O(n). With
`headMap(now, true)`, all expired entries are found in O(log n + k) where
k is the number of expired entries.

### Limitation

Two threads accessing different keys block each other:

```
Thread A: get(42) → lock → lookup → unlock
Thread B: get(77) → BLOCKS (same lock, independent key)
```

---

## Version 2: TTL Cache — Striped Locks

Partition by hash. Each stripe has its own lock, HashMap, and TreeMap.
Independent keys in different stripes never contend.

```java
class TTLCache {
    private final LongSupplier clock;
    private final int stripeCount;
    private final Object[] locks;
    private final HashMap<Integer, long[]>[] dataMaps;
    private final TreeMap<Long, Set<Integer>>[] expiryMaps;

    @SuppressWarnings("unchecked")
    public TTLCache(LongSupplier clock) {
        this.clock = clock;
        this.stripeCount = 16;
        this.locks = new Object[stripeCount];
        this.dataMaps = new HashMap[stripeCount];
        this.expiryMaps = new TreeMap[stripeCount];

        for (int i = 0; i < stripeCount; i++) {
            locks[i] = new Object();
            dataMaps[i] = new HashMap<>();
            expiryMaps[i] = new TreeMap<>();
        }
    }

    private int stripeFor(int key) {
        return Math.abs(key % stripeCount);
    }

    public void put(int key, int value, long ttlMillis) {
        int stripe = stripeFor(key);

        synchronized (locks[stripe]) {
            long expiryTime = clock.getAsLong() + ttlMillis;
            HashMap<Integer, long[]> data = dataMaps[stripe];
            TreeMap<Long, Set<Integer>> expiryMap = expiryMaps[stripe];

            // remove from old expiry bucket if replacing
            if (data.containsKey(key)) {
                long oldExpiry = data.get(key)[1];
                removeFromExpiryMap(expiryMap, key, oldExpiry);
            }

            data.put(key, new long[]{value, expiryTime});
            expiryMap.computeIfAbsent(expiryTime, k -> new HashSet<>())
                     .add(key);
        }
    }

    public int get(int key) {
        int stripe = stripeFor(key);

        synchronized (locks[stripe]) {
            HashMap<Integer, long[]> data = dataMaps[stripe];
            long[] entry = data.get(key);
            if (entry == null) return -1;

            if (clock.getAsLong() >= entry[1]) {
                removeEntry(stripe, key, entry[1]);
                return -1;
            }

            return (int) entry[0];
        }
    }

    public int size() {
        long now = clock.getAsLong();
        int total = 0;

        // lock each stripe independently — other stripes remain accessible
        for (int i = 0; i < stripeCount; i++) {
            synchronized (locks[i]) {
                NavigableMap<Long, Set<Integer>> expired =
                        expiryMaps[i].headMap(now, true);

                for (Set<Integer> bucket : expired.values()) {
                    for (int key : bucket) {
                        dataMaps[i].remove(key);
                    }
                }
                expired.clear();

                total += dataMaps[i].size();
            }
        }

        return total;
    }

    private void removeEntry(int stripe, int key, long expiryTime) {
        dataMaps[stripe].remove(key);
        removeFromExpiryMap(expiryMaps[stripe], key, expiryTime);
    }

    private void removeFromExpiryMap(TreeMap<Long, Set<Integer>> expiryMap,
                                      int key, long expiryTime) {
        Set<Integer> bucket = expiryMap.get(expiryTime);
        if (bucket != null) {
            bucket.remove(key);
            if (bucket.isEmpty()) {
                expiryMap.remove(expiryTime);
            }
        }
    }
}
```

### Contention comparison

```
Single lock:
    Thread A: get(42) → lock → unlock
    Thread B: get(77) → BLOCKS

Striped (16 stripes):
    Thread A: get(42) → stripe 10 → lock 10 → unlock 10
    Thread B: get(77) → stripe 13 → lock 13 → unlock 13
              ↑ fully parallel
```

### size() note

Locks each stripe one at a time. Not a perfect snapshot — entries could be added
to stripe 1 after it was counted. For a cache, approximate size is acceptable.

---

## Version 3: TTL Cache — Bounded with Wait

Capacity limit added. When full, threads can wait for space to open via
expired entry eviction. Drops back to single lock because capacity is global.

```java
class TTLCache {
    private final LongSupplier clock;
    private final int capacity;
    private final Object lock = new Object();
    private final HashMap<Integer, long[]> data = new HashMap<>();
    private final TreeMap<Long, Set<Integer>> expiryMap = new TreeMap<>();

    public TTLCache(LongSupplier clock, int capacity) {
        this.clock = clock;
        this.capacity = capacity;
    }

    public boolean put(int key, int value, long ttlMillis, long waitMillis)
            throws InterruptedException {

        synchronized (lock) {
            long expiryTime = clock.getAsLong() + ttlMillis;

            // replacing existing key — no capacity issue
            if (data.containsKey(key)) {
                removeEntry(key, data.get(key)[1]);
                data.put(key, new long[]{value, expiryTime});
                expiryMap.computeIfAbsent(expiryTime, k -> new HashSet<>())
                         .add(key);
                return true;
            }

            // Step 1: evict expired entries
            if (data.size() >= capacity) {
                evictExpired();
            }

            // Step 2: if still full, wait with timeout
            if (data.size() >= capacity && waitMillis > 0) {
                long deadline = clock.getAsLong() + waitMillis;

                while (data.size() >= capacity) {
                    long remaining = deadline - clock.getAsLong();
                    if (remaining <= 0) return false;
                    lock.wait(remaining);
                    evictExpired();
                }
            }

            // Step 3: still full after waiting → reject
            if (data.size() >= capacity) {
                return false;
            }

            // Step 4: insert
            data.put(key, new long[]{value, expiryTime});
            expiryMap.computeIfAbsent(expiryTime, k -> new HashSet<>())
                     .add(key);
            return true;
        }
    }

    public int get(int key) {
        synchronized (lock) {
            long[] entry = data.get(key);
            if (entry == null) return -1;

            if (clock.getAsLong() >= entry[1]) {
                removeEntry(key, entry[1]);
                lock.notifyAll();  // space freed — wake waiting producers
                return -1;
            }

            return (int) entry[0];
        }
    }

    public int size() {
        synchronized (lock) {
            evictExpired();
            lock.notifyAll();  // might have freed space
            return data.size();
        }
    }

    private void evictExpired() {
        long now = clock.getAsLong();
        NavigableMap<Long, Set<Integer>> expired = expiryMap.headMap(now, true);

        for (Set<Integer> bucket : expired.values()) {
            for (int key : bucket) {
                data.remove(key);
            }
        }
        expired.clear();
    }

    private void removeEntry(int key, long expiryTime) {
        data.remove(key);
        removeFromExpiryMap(key, expiryTime);
    }

    private void removeFromExpiryMap(int key, long expiryTime) {
        Set<Integer> bucket = expiryMap.get(expiryTime);
        if (bucket != null) {
            bucket.remove(key);
            if (bucket.isEmpty()) {
                expiryMap.remove(expiryTime);
            }
        }
    }
}
```

### Why still synchronized and not ReentrantLock?

Only one wait condition: "not full." All waiting threads wait for the same
thing — space to open. One wait set → synchronized + wait/notifyAll is sufficient.

### Why notifyAll on every removal

Any operation that removes an entry could free space a waiting producer needs:

| Method | Can free space? | Needs notifyAll? |
|---|---|---|
| get() finding expired | Yes | Yes |
| size() cleaning expired | Yes | Yes |
| put() replacing existing | No (net size unchanged) | No |

### Two threads waiting when full

Both park via `lock.wait()` — which releases the lock, so both can enter
the synchronized block. When space opens:

```
notifyAll → both wake → both reacquire lock (one at a time)
Thread 1: space available → inserts → exits
Thread 2: still full → back to while → waits again or times out
```

The while loop ensures only threads that actually find space proceed.

---

## Version 4: LRU Cache — Single Lock

No TreeMap. Doubly-linked list orders by access time.
HashMap for O(1) lookup, list for O(1) move-to-front and O(1) eviction.

### Node class

```java
class Node {
    int key;    // needed to remove from HashMap when evicting from tail
    int value;
    Node prev;
    Node next;

    Node(int key, int value) {
        this.key = key;
        this.value = value;
    }
}
```

### Full implementation

```java
class LRUCache {
    private final int capacity;
    private final Object lock = new Object();
    private final HashMap<Integer, Node> map = new HashMap<>();
    private final Node head;  // dummy sentinel — most recent side
    private final Node tail;  // dummy sentinel — least recent side

    public LRUCache(int capacity) {
        this.capacity = capacity;
        this.head = new Node(0, 0);
        this.tail = new Node(0, 0);
        head.next = tail;
        tail.prev = head;
    }

    public int get(int key) {
        synchronized (lock) {
            Node node = map.get(key);
            if (node == null) return -1;

            moveToFront(node);
            return node.value;
        }
    }

    public void put(int key, int value) {
        synchronized (lock) {
            Node existing = map.get(key);

            if (existing != null) {
                // update value and move to front
                existing.value = value;
                moveToFront(existing);
                return;
            }

            // evict if full
            if (map.size() >= capacity) {
                Node victim = tail.prev;   // least recently used
                remove(victim);
                map.remove(victim.key);    // why key is stored in node
            }

            // insert at front
            Node newNode = new Node(key, value);
            addAfterHead(newNode);
            map.put(key, newNode);
        }
    }

    // ── Linked list operations ──

    private void remove(Node node) {
        node.prev.next = node.next;
        node.next.prev = node.prev;
    }

    private void addAfterHead(Node node) {
        node.next = head.next;
        node.prev = head;
        head.next.prev = node;
        head.next = node;
    }

    private void moveToFront(Node node) {
        remove(node);
        addAfterHead(node);
    }
}
```

### Why sentinel nodes

Without sentinels, every insert/remove needs null checks:

```java
// without sentinels — error-prone
if (node == head) head = node.next;
if (node == tail) tail = node.prev;
if (node.prev != null) node.prev.next = node.next;
if (node.next != null) node.next.prev = node.prev;
```

With sentinels, every real node always has both prev and next:

```java
// with sentinels — always safe
node.prev.next = node.next;
node.next.prev = node.prev;
```

### Why key is stored in the Node

When evicting from the tail:

```java
Node victim = tail.prev;
remove(victim);
map.remove(victim.key);   // need the key to remove from HashMap
```

Without the key in the node, you'd scan the entire HashMap to find which
entry points to this node — O(n).

### Limitation

Every get() modifies the linked list (move-to-front). Two threads calling
get() on different keys both write to `head.next` — a write-write conflict
that requires exclusive access:

```
Thread A: get(42) → lock → lookup + move to front → unlock
Thread B: get(77) → BLOCKS (move-to-front touches head.next)
```

---

## Version 5a: LRU Cache — ReadWriteLock (Approximate LRU)

Skip move-to-front on reads. Reads become fully parallel. Eviction order
reflects insertion/update order, not access order.

```java
class LRUCache {
    private final int capacity;
    private final ReentrantReadWriteLock rwLock = new ReentrantReadWriteLock();
    private final Lock readLock = rwLock.readLock();
    private final Lock writeLock = rwLock.writeLock();
    private final HashMap<Integer, Node> map = new HashMap<>();
    private final Node head, tail;

    public LRUCache(int capacity) {
        this.capacity = capacity;
        this.head = new Node(0, 0);
        this.tail = new Node(0, 0);
        head.next = tail;
        tail.prev = head;
    }

    public int get(int key) {
        readLock.lock();
        try {
            Node node = map.get(key);
            if (node == null) return -1;
            return node.value;
            // NO move-to-front — reads don't modify the list
        } finally {
            readLock.unlock();
        }
    }

    public void put(int key, int value) {
        writeLock.lock();
        try {
            Node existing = map.get(key);

            if (existing != null) {
                existing.value = value;
                moveToFront(existing);
                return;
            }

            if (map.size() >= capacity) {
                Node victim = tail.prev;
                remove(victim);
                map.remove(victim.key);
            }

            Node newNode = new Node(key, value);
            addAfterHead(newNode);
            map.put(key, newNode);
        } finally {
            writeLock.unlock();
        }
    }

    private void remove(Node node) {
        node.prev.next = node.next;
        node.next.prev = node.prev;
    }

    private void addAfterHead(Node node) {
        node.next = head.next;
        node.prev = head;
        head.next.prev = node;
        head.next = node;
    }

    private void moveToFront(Node node) {
        remove(node);
        addAfterHead(node);
    }
}
```

### The eviction accuracy problem

```
Thread 1: get(D) at time 100   → D is accessed but stays at tail
Thread 2: put(E)               → evicts tail.prev = D
                                  ↑ WRONG — D was just accessed
```

### When this is acceptable

Read-heavy workloads where eviction accuracy doesn't matter much. Frequent
puts naturally refresh position via moveToFront in the put path. Many real
caches tolerate approximate LRU for the parallel-reads performance gain.

---

## Version 5b: LRU Cache — Buffered Access Recording (Caffeine-style)

Reads are nearly lock-free. Access events are buffered in a ConcurrentLinkedQueue
and batch-applied during periodic drains.

```java
class LRUCache {
    private final int capacity;
    private final Object lock = new Object();
    private final HashMap<Integer, Node> map = new HashMap<>();
    private final Node head, tail;

    // lock-free buffer — any thread can add without synchronization
    private final ConcurrentLinkedQueue<Node> accessBuffer =
            new ConcurrentLinkedQueue<>();
    private static final int DRAIN_THRESHOLD = 16;

    public LRUCache(int capacity) {
        this.capacity = capacity;
        this.head = new Node(0, 0);
        this.tail = new Node(0, 0);
        head.next = tail;
        tail.prev = head;
    }

    public int get(int key) {
        Node node;

        // short lock — just the HashMap lookup
        synchronized (lock) {
            node = map.get(key);
            if (node == null) return -1;
        }
        // lock released BEFORE recording access

        // lock-free add to buffer
        accessBuffer.add(node);

        // drain if buffer is getting large
        if (accessBuffer.size() >= DRAIN_THRESHOLD) {
            drainBuffer();
        }

        return node.value;
    }

    public void put(int key, int value) {
        synchronized (lock) {
            // MUST drain before eviction — ensures ordering is up-to-date
            drainBufferUnderLock();

            Node existing = map.get(key);

            if (existing != null) {
                existing.value = value;
                moveToFront(existing);
                return;
            }

            if (map.size() >= capacity) {
                Node victim = tail.prev;
                remove(victim);
                map.remove(victim.key);
            }

            Node newNode = new Node(key, value);
            addAfterHead(newNode);
            map.put(key, newNode);
        }
    }

    private void drainBuffer() {
        synchronized (lock) {
            drainBufferUnderLock();
        }
    }

    private void drainBufferUnderLock() {
        Node node;
        while ((node = accessBuffer.poll()) != null) {
            // only move if still in the map (might have been evicted)
            if (map.containsKey(node.key)) {
                moveToFront(node);
            }
        }
    }

    private void remove(Node node) {
        node.prev.next = node.next;
        node.next.prev = node.prev;
    }

    private void addAfterHead(Node node) {
        node.next = head.next;
        node.prev = head;
        head.next.prev = node;
        head.next = node;
    }

    private void moveToFront(Node node) {
        remove(node);
        addAfterHead(node);
    }
}
```

### Why put() drains first

Without draining before eviction, the eviction decision is based on stale ordering:

```
buffer: [D, D, D, A]  (D accessed 3 times recently)

Without drain:
    put(E) → evicts tail = D → WRONG (D is hot)

With drain:
    drain moves D to front, B falls to tail
    put(E) → evicts tail = B → CORRECT (B is cold)
```

### Why containsKey check during drain

Between buffering and draining, a node might have been evicted by a put().
Moving an evicted node back into the list corrupts the structures:

```java
while ((node = accessBuffer.poll()) != null) {
    if (map.containsKey(node.key)) {   // guard against evicted nodes
        moveToFront(node);
    }
}
```

### The tiny timing window (why "nearly exact" not "exact")

```
Thread 1: get(D) → lookup under lock → unlock → [hasn't buffered yet]
Thread 2: put(E) → drain (buffer empty) → evicts D from tail
          ↑ D was just accessed but the access wasn't buffered yet
```

This window is nanoseconds in practice. DRAIN_THRESHOLD controls accuracy
vs lock frequency: lower = more accurate, more lock acquisitions.

---

## Version 5c: LRU Cache — Per-Segment Striped

Each stripe has its own independent linked list and HashMap. Full parallelism
across stripes. Strict LRU within each stripe, approximate globally.

```java
class LRUCache {
    private final int stripeCount;
    private final int capacityPerStripe;
    private final Object[] locks;
    private final HashMap<Integer, Node>[] maps;
    private final Node[] heads;
    private final Node[] tails;

    @SuppressWarnings("unchecked")
    public LRUCache(int capacity) {
        this.stripeCount = 16;
        this.capacityPerStripe = Math.max(1, capacity / stripeCount);
        this.locks = new Object[stripeCount];
        this.maps = new HashMap[stripeCount];
        this.heads = new Node[stripeCount];
        this.tails = new Node[stripeCount];

        for (int i = 0; i < stripeCount; i++) {
            locks[i] = new Object();
            maps[i] = new HashMap<>();
            heads[i] = new Node(0, 0);
            tails[i] = new Node(0, 0);
            heads[i].next = tails[i];
            tails[i].prev = heads[i];
        }
    }

    private int stripeFor(int key) {
        return Math.abs(key % stripeCount);
    }

    public int get(int key) {
        int s = stripeFor(key);

        synchronized (locks[s]) {
            Node node = maps[s].get(key);
            if (node == null) return -1;

            moveToFront(s, node);
            return node.value;
        }
    }

    public void put(int key, int value) {
        int s = stripeFor(key);

        synchronized (locks[s]) {
            Node existing = maps[s].get(key);

            if (existing != null) {
                existing.value = value;
                moveToFront(s, existing);
                return;
            }

            if (maps[s].size() >= capacityPerStripe) {
                Node victim = tails[s].prev;
                remove(victim);
                maps[s].remove(victim.key);
            }

            Node newNode = new Node(key, value);
            addAfterHead(s, newNode);
            maps[s].put(key, newNode);
        }
    }

    private void remove(Node node) {
        node.prev.next = node.next;
        node.next.prev = node.prev;
    }

    private void addAfterHead(int s, Node node) {
        node.next = heads[s].next;
        node.prev = heads[s];
        heads[s].next.prev = node;
        heads[s].next = node;
    }

    private void moveToFront(int s, Node node) {
        remove(node);
        addAfterHead(s, node);
    }
}
```

### Why this works

get() on stripe 10 only touches stripe 10's list and map. It never touches
stripe 13. Full parallelism for keys in different stripes, strict LRU within
each stripe.

### The tradeoff

Capacity is split: `capacityPerStripe = totalCapacity / 16`. Stripe 10 might
be full and evicting while stripe 13 has empty slots. Global capacity utilization
is imperfect, but the concurrency gain is significant.

---

## Extension: TTL + LRU Combined

Entries expire by time AND evict by least recent use when full. Lazy expiry
approach — check TTL on access, scan from tail for bulk cleanup.

```java
class TTLLRUCache {
    private final int capacity;
    private final LongSupplier clock;
    private final Object lock = new Object();
    private final HashMap<Integer, Node> map = new HashMap<>();
    private final Node head, tail;

    static class Node {
        int key, value;
        long expiryTime;
        Node prev, next;

        Node(int key, int value, long expiryTime) {
            this.key = key;
            this.value = value;
            this.expiryTime = expiryTime;
        }
    }

    public TTLLRUCache(int capacity, LongSupplier clock) {
        this.capacity = capacity;
        this.clock = clock;
        this.head = new Node(0, 0, Long.MAX_VALUE);
        this.tail = new Node(0, 0, Long.MAX_VALUE);
        head.next = tail;
        tail.prev = head;
    }

    public int get(int key) {
        synchronized (lock) {
            Node node = map.get(key);
            if (node == null) return -1;

            // TTL check
            if (clock.getAsLong() >= node.expiryTime) {
                removeNode(node);
                map.remove(key);
                return -1;
            }

            // LRU update
            moveToFront(node);
            return node.value;
        }
    }

    public void put(int key, int value, long ttlMillis) {
        synchronized (lock) {
            long expiryTime = clock.getAsLong() + ttlMillis;

            // update existing
            Node existing = map.get(key);
            if (existing != null) {
                existing.value = value;
                existing.expiryTime = expiryTime;
                moveToFront(existing);
                return;
            }

            // make room if full — evict expired from tail first
            if (map.size() >= capacity) {
                evictExpiredFromTail();
            }

            // still full — evict LRU (tail)
            if (map.size() >= capacity) {
                Node victim = tail.prev;
                removeNode(victim);
                map.remove(victim.key);
            }

            // insert at front
            Node newNode = new Node(key, value, expiryTime);
            addAfterHead(newNode);
            map.put(key, newNode);
        }
    }

    private void evictExpiredFromTail() {
        long now = clock.getAsLong();
        // scan from tail — least recent entries are most likely expired
        Node current = tail.prev;
        while (current != head && map.size() >= capacity) {
            Node prev = current.prev;
            if (now >= current.expiryTime) {
                removeNode(current);
                map.remove(current.key);
            }
            current = prev;
        }
    }

    public int size() {
        synchronized (lock) {
            // clean all expired
            long now = clock.getAsLong();
            Node current = head.next;
            while (current != tail) {
                Node next = current.next;
                if (now >= current.expiryTime) {
                    removeNode(current);
                    map.remove(current.key);
                }
                current = next;
            }
            return map.size();
        }
    }

    private void removeNode(Node node) {
        node.prev.next = node.next;
        node.next.prev = node.prev;
    }

    private void addAfterHead(Node node) {
        node.next = head.next;
        node.prev = head;
        head.next.prev = node;
        head.next = node;
    }

    private void moveToFront(Node node) {
        removeNode(node);
        addAfterHead(node);
    }
}
```

### Eviction priority

```
put() when full:
    1. Evict expired entries from tail first (free, no live data lost)
    2. If still full, evict LRU tail (sacrifices live data)
```

Scanning from the tail is smart — least recently used entries are the most
likely to be expired, so you find victims quickly.

---

## Extension: Compute-on-Miss (Double-Checked Pattern)

If a key isn't cached, compute its value and cache it. The computation may
be slow, so it runs outside the lock.

```java
class ComputingLRUCache {
    private final int capacity;
    private final Object lock = new Object();
    private final HashMap<Integer, Node> map = new HashMap<>();
    private final Node head, tail;

    // per-key locks prevent duplicate computation for the same key
    private final ConcurrentHashMap<Integer, ReentrantLock> keyLocks =
            new ConcurrentHashMap<>();

    public ComputingLRUCache(int capacity) {
        this.capacity = capacity;
        this.head = new Node(0, 0);
        this.tail = new Node(0, 0);
        head.next = tail;
        tail.prev = head;
    }

    public int get(int key) {
        synchronized (lock) {
            Node node = map.get(key);
            if (node == null) return -1;

            moveToFront(node);
            return node.value;
        }
    }

    public int getOrCompute(int key, IntSupplier loader) {
        // Phase 1: check cache under lock
        synchronized (lock) {
            Node node = map.get(key);
            if (node != null) {
                moveToFront(node);
                return node.value;
            }
        }

        // Phase 2: per-key lock prevents duplicate computation
        ReentrantLock keyLock = keyLocks.computeIfAbsent(key, k -> new ReentrantLock());
        keyLock.lock();
        try {
            // Phase 3: recheck — another thread may have computed while we waited
            synchronized (lock) {
                Node existing = map.get(key);
                if (existing != null) {
                    moveToFront(existing);
                    return existing.value;
                }
            }

            // Phase 4: compute without any lock (slow operation)
            int value = loader.getAsInt();

            // Phase 5: insert under cache lock
            synchronized (lock) {
                // final recheck — belt and suspenders
                Node doubleCheck = map.get(key);
                if (doubleCheck != null) {
                    moveToFront(doubleCheck);
                    return doubleCheck.value;
                }

                if (map.size() >= capacity) {
                    Node victim = tail.prev;
                    removeNode(victim);
                    map.remove(victim.key);
                }

                Node newNode = new Node(key, value);
                addAfterHead(newNode);
                map.put(key, newNode);
            }

            return value;
        } finally {
            keyLock.unlock();
            keyLocks.remove(key);  // cleanup — don't leak locks
        }
    }

    public void put(int key, int value) {
        synchronized (lock) {
            Node existing = map.get(key);

            if (existing != null) {
                existing.value = value;
                moveToFront(existing);
                return;
            }

            if (map.size() >= capacity) {
                Node victim = tail.prev;
                removeNode(victim);
                map.remove(victim.key);
            }

            Node newNode = new Node(key, value);
            addAfterHead(newNode);
            map.put(key, newNode);
        }
    }

    private void removeNode(Node node) {
        node.prev.next = node.next;
        node.next.prev = node.prev;
    }

    private void addAfterHead(Node node) {
        node.next = head.next;
        node.prev = head;
        head.next.prev = node;
        head.next = node;
    }

    private void moveToFront(Node node) {
        removeNode(node);
        addAfterHead(node);
    }
}
```

### Why per-key locks

Without them, two threads missing on the same key both compute:

```
Thread A: cache miss on key 42 → computes expensive value
Thread B: cache miss on key 42 → computes same expensive value (wasted)
```

With per-key locks:

```
Thread A: cache miss → acquires keyLock[42] → computes → inserts
Thread B: cache miss → keyLock[42] BLOCKS → wakes → recheck → HIT
```

Different keys proceed in parallel:

```
Thread A: keyLock[42] → computes key 42
Thread B: keyLock[77] → computes key 77 (parallel)
```

### The five phases

| Phase | Lock held | Purpose |
|---|---|---|
| 1 — Check cache | Cache lock | Fast path — return if cached |
| 2 — Acquire key lock | Key lock | Prevent duplicate computation |
| 3 — Recheck cache | Cache lock | Another thread may have computed |
| 4 — Compute | None | Slow operation, no locks held |
| 5 — Insert | Cache lock | Store result, evict if needed |

This is the LazyValue double-checked pattern applied per key.

---

## Extension: Cache Statistics

Track hits, misses, and evictions using atomic counters outside the lock.

```java
class InstrumentedLRUCache {
    private final int capacity;
    private final Object lock = new Object();
    private final HashMap<Integer, Node> map = new HashMap<>();
    private final Node head, tail;

    // atomic counters — updated outside the lock
    private final AtomicLong hits = new AtomicLong();
    private final AtomicLong misses = new AtomicLong();
    private final AtomicLong evictions = new AtomicLong();

    public InstrumentedLRUCache(int capacity) {
        this.capacity = capacity;
        this.head = new Node(0, 0);
        this.tail = new Node(0, 0);
        head.next = tail;
        tail.prev = head;
    }

    public int get(int key) {
        int result;
        synchronized (lock) {
            Node node = map.get(key);
            if (node == null) {
                result = -1;
            } else {
                moveToFront(node);
                result = node.value;
            }
        }

        // outside lock — lock-free atomic operations
        if (result == -1) misses.incrementAndGet();
        else hits.incrementAndGet();

        return result;
    }

    public void put(int key, int value) {
        boolean evicted = false;

        synchronized (lock) {
            Node existing = map.get(key);

            if (existing != null) {
                existing.value = value;
                moveToFront(existing);
                return;
            }

            if (map.size() >= capacity) {
                Node victim = tail.prev;
                removeNode(victim);
                map.remove(victim.key);
                evicted = true;
            }

            Node newNode = new Node(key, value);
            addAfterHead(newNode);
            map.put(key, newNode);
        }

        // outside lock
        if (evicted) evictions.incrementAndGet();
    }

    public long getHits()      { return hits.get(); }
    public long getMisses()    { return misses.get(); }
    public long getEvictions() { return evictions.get(); }

    public double getHitRate() {
        long h = hits.get();
        long m = misses.get();
        long total = h + m;
        return total == 0 ? 0.0 : (double) h / total;
    }

    private void removeNode(Node node) {
        node.prev.next = node.next;
        node.next.prev = node.prev;
    }

    private void addAfterHead(Node node) {
        node.next = head.next;
        node.prev = head;
        head.next.prev = node;
        head.next = node;
    }

    private void moveToFront(Node node) {
        removeNode(node);
        addAfterHead(node);
    }
}
```

### Why atomic counters outside the lock

Stats don't affect cache correctness — they don't need to be consistent with
cache state. Moving them outside the lock shortens the critical section:

```
Under lock:     lookup + move-to-front
Outside lock:   hits.incrementAndGet()  (lock-free CAS)
```

---

## Concurrency Approach Comparison

| Version | get() blocks get()? | Strict LRU? | Complexity |
|---|---|---|---|
| V4: Single lock | Yes | Exact | Simple |
| V5a: ReadWriteLock | No | No (insertion order) | Medium |
| V5b: Buffered | Only during drain | Nearly exact (tiny window) | Higher |
| V5c: Per-segment | Only same stripe | Per-stripe exact | Medium |

## When to use which

| Version | Best workload |
|---|---|
| Single lock | Interview default, low concurrency |
| ReadWriteLock | Read-heavy, eviction accuracy unimportant |
| Buffered | Read-heavy, eviction accuracy matters (Caffeine/Guava) |
| Per-segment | High concurrency, tolerate per-stripe LRU |

## Patterns reused from earlier problems

| Pattern | First seen in | Applied in cache |
|---|---|---|
| synchronized for mutual exclusion | CountDownLatch | TTL/LRU single lock |
| Striping / fine-grained locks | KeyedTaskExecutor | TTL striped, LRU per-segment |
| wait/notifyAll for space | ClosableBoundedQueue | Bounded TTL cache |
| Double-checked locking | LazyValue | Compute-on-miss |
| Per-key locking | KeyedTaskExecutor | Compute-on-miss dedup |
| Atomic counters outside lock | VersionedValueStore | Cache statistics |
| ReadWriteLock | VersionedSignal discussion | Approximate LRU |
