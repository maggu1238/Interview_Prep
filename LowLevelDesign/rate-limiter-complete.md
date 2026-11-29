# Rate Limiter — Complete Implementation

## Architecture Overview

```
RateLimiter (owns synchronization)
    │
    ├── ConcurrentHashMap version (per-bucket locking via compute())
    │   or
    ├── Striped locks version (manual per-stripe locking)
    │
    └── delegates to → RateLimitStrategy (owns algorithm logic)
                            │
                            ├── FixedWindowStrategy
                            ├── SlidingLogStrategy
                            ├── SlidingCounterStrategy
                            └── TokenBucketStrategy
```

Synchronization lives in one place (RateLimiter). Strategies contain zero
concurrency code — they're pure computation, called inside an already-atomic
context.

---

## The Strategy Interface

```java
interface RateLimitStrategy {

    /**
     * Create initial per-client state.
     * Called once per client on first request.
     * The returned Object is opaque to the RateLimiter —
     * only this strategy knows how to interpret it.
     */
    Object createState(long now);

    /**
     * Check whether this request is allowed, and update state accordingly.
     * Called inside an atomic per-client context — no synchronization needed.
     * Returns true if the request is permitted, false if rate-limited.
     */
    boolean allowAndUpdate(Object state, long now);
}
```

---

## RateLimiter — ConcurrentHashMap Version

```java
class RateLimiter {
    private final LongSupplier clock;
    private final RateLimitStrategy strategy;
    private final ConcurrentHashMap<Integer, Object> clients = new ConcurrentHashMap<>();

    public RateLimiter(LongSupplier clock, RateLimitStrategy strategy) {
        this.clock = clock;
        this.strategy = strategy;
    }

    public boolean allow(int clientId) {
        long now = clock.getAsLong();
        boolean[] allowed = {false};

        clients.compute(clientId, (key, state) -> {
            if (state == null) {
                state = strategy.createState(now);
            }
            allowed[0] = strategy.allowAndUpdate(state, now);
            return state;
        });

        return allowed[0];
    }
}
```

**Why `boolean[] allowed` instead of a simple boolean?**

The lambda inside `compute()` can only capture effectively final variables from the
enclosing scope. A plain `boolean allowed` can't be reassigned inside the lambda.
A `boolean[1]` is a reference — the reference is final, but the contents can be
modified. This is a standard Java workaround for mutating a value inside a lambda.

**Why this is thread-safe:**

`ConcurrentHashMap.compute()` locks the bucket for the given key and runs the lambda
atomically. Two threads calling `allow(7)` are serialized by the bucket lock. Two
threads calling `allow(7)` and `allow(13)` proceed in parallel if they hash to
different buckets.

---

## RateLimiter — Striped Locks Version (No ConcurrentHashMap)

```java
class RateLimiter {
    private final LongSupplier clock;
    private final RateLimitStrategy strategy;
    private final int stripeCount;
    private final Object[] locks;
    private final HashMap<Integer, Object>[] maps;

    @SuppressWarnings("unchecked")
    public RateLimiter(LongSupplier clock, RateLimitStrategy strategy) {
        this.clock = clock;
        this.strategy = strategy;
        this.stripeCount = 16;
        this.locks = new Object[stripeCount];
        this.maps = new HashMap[stripeCount];

        for (int i = 0; i < stripeCount; i++) {
            locks[i] = new Object();
            maps[i] = new HashMap<>();
        }
    }

    public boolean allow(int clientId) {
        long now = clock.getAsLong();
        int stripe = Math.abs(clientId % stripeCount);

        synchronized (locks[stripe]) {
            Object state = maps[stripe].get(clientId);

            if (state == null) {
                state = strategy.createState(now);
                maps[stripe].put(clientId, state);
            }

            return strategy.allowAndUpdate(state, now);
        }
    }
}
```

**Why synchronized and not ReentrantLock?**

No wait conditions. Nobody blocks waiting for a condition. Every operation is a
quick in-memory check-and-update. Pure mutual exclusion → synchronized is the
right tool.

**Why 16 stripes?**

Matches ConcurrentHashMap's default segment count. The probability of two random
clients colliding drops to 1/16. Increase for higher concurrency, decrease for
lower memory.

---

## Strategy 1: Fixed Window

Divide time into fixed intervals. Count requests per window. Reset when window changes.

```
Window 0: [0-999ms]    Window 1: [1000-1999ms]
limit = 5

Time 200: count=1 → ALLOW
Time 400: count=2 → ALLOW
Time 999: count=5 → REJECT (at limit)
Time 1000: new window → count=1 → ALLOW (reset)
```

**State:** `long[] {windowId, count}`

```java
class FixedWindowStrategy implements RateLimitStrategy {
    private final int limit;
    private final long windowMillis;

    public FixedWindowStrategy(int limit, long windowMillis) {
        this.limit = limit;
        this.windowMillis = windowMillis;
    }

    @Override
    public Object createState(long now) {
        return new long[]{now / windowMillis, 0};
    }

    @Override
    public boolean allowAndUpdate(Object rawState, long now) {
        long[] state = (long[]) rawState;
        long currentWindow = now / windowMillis;

        // window changed → reset counter
        if (state[0] != currentWindow) {
            state[0] = currentWindow;
            state[1] = 0;
        }

        // check and consume
        if (state[1] < limit) {
            state[1]++;
            return true;
        }
        return false;
    }
}
```

**Known limitation — boundary burst:**

```
Window 0: ...............✓✓✓✓✓  (times 995-999)
Window 1: ✓✓✓✓✓..............  (times 1000-1004)
          10 requests in 9ms — each window sees only 5
```

---

## Strategy 2: Sliding Window Log

Store every request timestamp. Discard those outside the window. Count what remains.

```
limit = 3, window = 1000ms

Time 200:  timestamps: [200]           → 1 < 3 → ALLOW
Time 400:  timestamps: [200, 400]      → 2 < 3 → ALLOW
Time 600:  timestamps: [200, 400, 600] → 3 < 3 → REJECT
Time 1250: discard ≤ 250 → [400, 600]  → 2 < 3 → ALLOW, add → [400, 600, 1250]
```

**State:** `LinkedList<Long>` (timestamps in order)

```java
class SlidingLogStrategy implements RateLimitStrategy {
    private final int limit;
    private final long windowMillis;

    public SlidingLogStrategy(int limit, long windowMillis) {
        this.limit = limit;
        this.windowMillis = windowMillis;
    }

    @Override
    public Object createState(long now) {
        return new LinkedList<Long>();
    }

    @Override
    @SuppressWarnings("unchecked")
    public boolean allowAndUpdate(Object rawState, long now) {
        LinkedList<Long> timestamps = (LinkedList<Long>) rawState;
        long cutoff = now - windowMillis;

        // discard everything outside the window
        while (!timestamps.isEmpty() && timestamps.peekFirst() <= cutoff) {
            timestamps.pollFirst();
        }

        // check and consume
        if (timestamps.size() < limit) {
            timestamps.addLast(now);
            return true;
        }
        return false;
    }
}
```

**Tradeoff:** No boundary burst problem — the window slides perfectly. But memory
is O(requests per window) per client, and the cleanup loop runs under the lock.
A client making 10,000 requests/second stores 10,000 timestamps per window.

---

## Strategy 3: Sliding Window Counter

Keep counts for current and previous windows. Interpolate based on position
within the current window. Fixes boundary burst with O(1) memory.

```
limit = 100, window = 1000ms

Previous window: count = 70
Current window:  count = 30

Time 1400 (40% into current window):
    prevWeight = 1 - 0.4 = 0.6
    estimated = (70 × 0.6) + 30 = 72
    72 < 100 → ALLOW
```

**State:** `long[] {prevWindow, prevCount, currWindow, currCount}`

```java
class SlidingCounterStrategy implements RateLimitStrategy {
    private final int limit;
    private final long windowMillis;

    public SlidingCounterStrategy(int limit, long windowMillis) {
        this.limit = limit;
        this.windowMillis = windowMillis;
    }

    @Override
    public Object createState(long now) {
        // {prevWindow, prevCount, currWindow, currCount}
        return new long[]{0, 0, now / windowMillis, 0};
    }

    @Override
    public boolean allowAndUpdate(Object rawState, long now) {
        long[] state = (long[]) rawState;
        long currentWindow = now / windowMillis;
        double positionInWindow = (now % windowMillis) / (double) windowMillis;

        // rotate windows if needed
        if (state[2] != currentWindow) {
            if (state[2] == currentWindow - 1) {
                // previous window becomes prev, current resets
                state[0] = state[2];
                state[1] = state[3];
            } else {
                // gap of 2+ windows — previous is empty
                state[0] = currentWindow - 1;
                state[1] = 0;
            }
            state[2] = currentWindow;
            state[3] = 0;
        }

        // interpolate: previous window fades as we move through current
        double prevWeight = 1.0 - positionInWindow;
        double estimated = (state[1] * prevWeight) + state[3];

        // check and consume
        if (estimated < limit) {
            state[3]++;
            return true;
        }
        return false;
    }
}
```

**Why this is better than fixed window:** The previous window's count fades
linearly. At 20% into the new window, it counts 80%. At 80%, only 20%. This
smooths boundary bursts without storing individual timestamps.

**Three rotation cases:**

```
Case 1: state[2] == currentWindow        → no rotation
Case 2: state[2] == currentWindow - 1    → current becomes previous
Case 3: state[2] < currentWindow - 1     → gap, previous is empty
```

---

## Strategy 4: Token Bucket

A bucket holds tokens. Each request consumes one. Tokens refill at a steady
rate. Allows controlled bursts up to bucket capacity.

```
maxTokens = 5, refill = 2/second

Time 0:    tokens = 5.0
Burst:     5 requests → tokens = 0.0
Time 500:  tokens = 0.0 + (500 × 0.002) = 1.0
Request:   tokens = 0.0 → ALLOW
Time 3000: tokens = 0.0 + (2500 × 0.002) = 5.0 (capped at max)
```

**State:** `double[] {tokens, lastRefillTime}`

```java
class TokenBucketStrategy implements RateLimitStrategy {
    private final int maxTokens;
    private final double refillRatePerMs;

    public TokenBucketStrategy(int maxTokens, double tokensPerSecond) {
        this.maxTokens = maxTokens;
        this.refillRatePerMs = tokensPerSecond / 1000.0;
    }

    @Override
    public Object createState(long now) {
        return new double[]{maxTokens, now};
    }

    @Override
    public boolean allowAndUpdate(Object rawState, long now) {
        double[] state = (double[]) rawState;

        // lazy refill — calculate tokens since last check
        double elapsed = now - state[1];
        state[0] = Math.min(maxTokens, state[0] + elapsed * refillRatePerMs);
        state[1] = now;

        // try to consume one token
        if (state[0] >= 1.0) {
            state[0] -= 1.0;
            return true;
        }
        return false;
    }
}
```

**Why lazy refill?** No background thread needed. Tokens are calculated on demand.
If a client is idle for 10 seconds, the next request computes 10 seconds of
refill in one multiplication. The `min(maxTokens, ...)` cap prevents unbounded
accumulation during long idle periods.

**Why `double`?** After 300ms with a refill rate of 2/second, tokens increase by
0.6. Integer math would round this to 0, starving slow-rate clients.

---

## Usage — Strategy Chosen at Initialization

```java
// Application startup — choose strategy based on config
public class Application {
    public static void main(String[] args) {
        LongSupplier clock = System::currentTimeMillis;
        String algorithm = config.get("rate.limit.algorithm");

        RateLimitStrategy strategy;
        switch (algorithm) {
            case "fixed_window":
                strategy = new FixedWindowStrategy(100, 1000);
                break;
            case "sliding_log":
                strategy = new SlidingLogStrategy(100, 1000);
                break;
            case "sliding_counter":
                strategy = new SlidingCounterStrategy(100, 1000);
                break;
            case "token_bucket":
                strategy = new TokenBucketStrategy(10, 5.0);
                break;
            default:
                throw new IllegalArgumentException("Unknown algorithm: " + algorithm);
        }

        // same RateLimiter, any strategy
        RateLimiter limiter = new RateLimiter(clock, strategy);

        // all strategies used identically
        if (limiter.allow(clientId)) {
            processRequest();
        } else {
            rejectRequest();
        }
    }
}
```

---

## Algorithm Comparison

### State per client

| Algorithm | State type | Memory per client |
|---|---|---|
| Fixed Window | long[2] | 16 bytes |
| Sliding Log | LinkedList<Long> | O(requests in window) |
| Sliding Counter | long[4] | 32 bytes |
| Token Bucket | double[2] | 16 bytes |

### Work under lock

| Algorithm | Operations | Lock duration |
|---|---|---|
| Fixed Window | Compare + increment | O(1) |
| Sliding Log | Discard loop + count + add | O(k) expired entries |
| Sliding Counter | Rotate + multiply + compare | O(1) |
| Token Bucket | Multiply + min + compare | O(1) |

### Accuracy vs features

| Algorithm | Boundary burst? | Burst friendly? | Best for |
|---|---|---|---|
| Fixed Window | Yes | No | Simple rate caps |
| Sliding Log | No (exact) | No | Strict compliance |
| Sliding Counter | Reduced | No | Balanced accuracy/cost |
| Token Bucket | N/A | Yes (configurable) | APIs allowing bursts |

---

## Design Principles Applied

### Strategy pattern — separation of concerns

```
RateLimiter:     "I handle per-client atomicity"
Strategy:        "I handle rate limiting math"
State (Object):  "I'm just data — no locks, no logic"
```

Each piece has exactly one responsibility. The strategy never touches a lock.
The RateLimiter never knows what algorithm is running. The state is opaque data
passed between them.

### The Object cast is safe because

The RateLimiter always pairs `createState()` and `allowAndUpdate()` from the
**same strategy instance**. A FixedWindowStrategy creates `long[]` and always
receives `long[]` back. The cast can only fail if you swap strategies after
creating state — which is why `setStrategy()` should clear the client map.

### Same synchronization pattern as earlier problems

| Problem | Lock granularity | How |
|---|---|---|
| KeyedTaskExecutor | Per-key (array) | Fixed integer keys → lock array |
| TTL Cache (striped) | Per-stripe | Hash key → stripe → lock |
| RateLimiter (CHM) | Per-bucket | ConcurrentHashMap.compute |
| RateLimiter (striped) | Per-stripe | Hash clientId → stripe → lock |

All four answer the same question: "how do I stop independent operations
from waiting for each other?" The answer is always: partition by key, lock
per partition.
