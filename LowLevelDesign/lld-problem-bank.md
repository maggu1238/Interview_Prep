# LLD Problem Bank — Senior Backend Engineer

Compact checklist format. Each problem: **Requirements to fulfil** (what you must deliver in 45–60 min), then **Follow-ups** (what the interviewer will escalate to).

**Default deliverables assumed for every problem** unless stated otherwise: entity/class model with responsibilities, key interfaces, one or two justified design patterns, thread-safety story, error/edge-case handling, and a stated tradeoff you consciously made.

---

## 1. Event Ticket Booking System

**Requirements to fulfil**

- Model `Event`, `Venue`, `Seat`/`SeatSection`, `Show` (event + venue + time), `Booking`, `Payment`, `User`.
- Seat search: available seats for a show, filtered by section/price tier.
- **Seat hold** with TTL (e.g. 10 min) → confirm on payment success → auto-release on expiry.
- Booking state machine: `INITIATED → HELD → PAYMENT_PENDING → CONFIRMED / EXPIRED / CANCELLED / REFUNDED`. Only legal transitions allowed.
- No double-booking under concurrency. State the locking strategy explicitly (row-level `SELECT … FOR UPDATE` vs optimistic version column vs distributed lock) and why.
- Idempotent booking + payment APIs via client-supplied idempotency key.
- DB schema: tables, PKs/FKs, the unique constraint that actually prevents double-booking (`UNIQUE(show_id, seat_id)` on active holds), indexes for seat-availability queries.
- REST API surface: `GET /shows/{id}/seats`, `POST /bookings` (hold), `POST /bookings/{id}/confirm`, `DELETE /bookings/{id}`, with request/response shapes and status codes (incl. `409 Conflict`).
- Pricing as a strategy (base / dynamic / promo), decoupled from booking.
- Hold-expiry mechanism: sweeper job vs lazy expiry-on-read vs delay queue — pick and defend.

**Follow-ups**

- 50k users hitting a 100-seat show at t=0. What breaks first?
- Payment gateway returns success after your hold expired. Reconcile.
- Add "best available N contiguous seats" allocation.
- Partial refunds and cancellation windows.
- Multi-region / seat inventory sharding.

---

## 2. Elevator System

**Requirements to fulfil**

- Objects: `Building`, `Floor`, `Elevator`, `ElevatorController`/`Dispatcher`, `Request` (external hall call with direction vs internal cabin call), `Door`, `DisplayPanel`.
- Elevator state: `currentFloor`, `direction (UP/DOWN/IDLE)`, `doorState`, `pending stop set`, `load`, `operational status (IN_SERVICE / MAINTENANCE / OUT_OF_ORDER)`.
- State machine for the elevator and legal transitions (can't move with doors open).
- Request intake: dedupe (two people press UP on floor 5), and separate queues for up-stops and down-stops.
- **Scheduling algorithm** — this is the graded part. Implement a cost/scoring function per elevator for a given request: distance, current direction vs request direction, existing stop count, capacity. SCAN/LOOK elevator algorithm as the baseline.
- Assignment must be pluggable: `ElevatorSelectionStrategy` interface (nearest-car, fixed-sectoring, cost-based) — Strategy pattern.
- Objective function stated: minimise average wait time vs minimise worst-case wait — they differ, say which you're optimising.
- Thread safety: controller receives concurrent requests; each elevator runs its own loop/thread. Show how the shared stop set is guarded.
- Observer/pub-sub for floor arrival → display panels, door controller.

**Follow-ups**

- Elevator goes out of service mid-trip — reassign its passengers.
- Starvation: top-floor request never served during morning rush. Fix it (aging / deadline).
- Express elevators, restricted floors, VIP/priority calls.
- Destination-dispatch (passenger enters target floor in lobby) — how does the model change?
- Peak-traffic modes (morning up-peak, evening down-peak) and how you'd detect and switch.

---

## 3. Playlist Mixer — DJ Service + Recommendation Service

*Production-ready classes with correct syntax expected. Code quality is the primary signal.*

**Requirements to fulfil**

- Two upstream sources behind one interface: `SongSource { List<Song> next(int n) }` — `DJService`, `RecommendationService`. Sources are independent and may be slow, empty, or fail.
- Mix in a **configurable proportion** (e.g. 70:30, 50:50, or N:M) — not just alternating. Support default equal proportion.
- Mixing must be pluggable: `MixingStrategy` (ratio-based, round-robin, weighted-random, interleave-by-block).
- **Filters** on user preferences, composable and pluggable: genre, explicit content, language, artist blocklist, already-played/recently-played. Chain of Responsibility or a `Predicate<Song>` composition.
- Deduplication across sources — the same song may come from both.
- Handle source exhaustion: if DJ runs dry, does the remaining quota fall to recommendations or does the playlist end? Make it a policy, not an if-statement.
- Lazy/streaming generation (`Iterator`/generator) rather than materialising 10k songs — playlists are infinite-ish.
- Null/empty/failed-source handling; no unchecked exceptions leaking to the caller.
- Clean naming, immutability where sensible, constructor injection, no static singletons.

**Follow-ups**

- Sources are remote and take 200 ms — fetch in parallel, keep ordering deterministic.
- Proportion must hold over every sliding window of 10 songs, not just globally.
- Add a new source (Editorial Picks) without touching existing classes — prove OCP.
- User skips 3 songs from one source in a row — adapt the ratio live.
- Write the unit tests you'd need; how do you make the mixer deterministic under test?

---

## 4. Top-100 Users by Event Count in the Last Hour

*Stream `(userId, eventType, timestamp)`. HLD discussion first, then code the core methods.*

**Requirements to fulfil**

- **HLD half:** batch vs streaming and why streaming; Flink vs Spark Streaming (true streaming + event-time windows + watermarks vs micro-batch); sliding vs tumbling window; partitioning by `userId`; state backend and checkpointing; volume math (events/sec × cardinality × retention → memory).
- **LLD half — code these:** `void recordEvent(String userId, String eventType, long timestamp)` and `List<User> getTopK(int k)`.
- Sliding 1-hour window with bucketing (e.g. 60 one-minute buckets, ring buffer) — evict expired buckets on write or on read.
- Per-user count maintained incrementally; do **not** rescan all events on `getTopK`.
- Top-K structure: min-heap of size K, or bucketed count structure. State the complexity of both operations.
- Thread safety: concurrent `recordEvent` from many threads while `getTopK` reads. `ConcurrentHashMap` + striped locks / atomic counters; snapshot semantics for the read.
- Out-of-order and late events (timestamp is event-time, not arrival time) — accept within a bound, drop or side-output beyond it.
- Clock: don't use `System.currentTimeMillis()` directly — inject a `Clock` for testability.

**Follow-ups**

- Exact top-100 vs approximate — Count-Min Sketch / Space-Saving, and the accuracy tradeoff.
- 100M distinct users — memory blows up. What now?
- Window changes to last 24 h at 1-second granularity.
- Distributed: per-shard local top-K merged at a coordinator — why is that not exactly correct, and when is it good enough?
- Node crashes — how much state do you lose, and how do you recover?

---

## 5. Food Ordering System

*Classes, data entities, and lifecycle.*

**Requirements to fulfil**

- Entities: `User`, `Restaurant`, `MenuItem` (+ variants/add-ons), `Cart`, `Order`, `OrderItem`, `Payment`, `DeliveryPartner`, `Address`.
- Full order **lifecycle** state machine: `CART → PLACED → ACCEPTED_BY_RESTAURANT → PREPARING → READY_FOR_PICKUP → PICKED_UP → OUT_FOR_DELIVERY → DELIVERED`, plus `REJECTED`, `CANCELLED`, `REFUNDED`. Define who can trigger each transition and which are terminal.
- Encode transitions as data/state objects (State pattern or a transition table), not nested if-else.
- Cancellation policy varies by state (free before ACCEPTED, partial after PREPARING) — Strategy.
- Restaurant availability: open/closed hours, item out-of-stock, serviceable radius.
- Cart pricing: item total + add-ons + taxes + delivery fee + packaging + discounts, with a defined order of application.
- Order placement idempotency and inventory decrement.
- Notifications on each transition — Observer / event bus, so adding SMS doesn't touch `Order`.
- Search/listing: restaurants by cuisine, rating, distance, ETA.

**Follow-ups**

- Restaurant accepts, then cancels after payment captured.
- Multi-restaurant single order.
- Scheduled/pre-orders.
- Concurrent stock decrement for a limited-quantity item.
- Where does ETA calculation live, and how do you make it swappable?

---

## 6. Premium Cab Hailing Service (Uber)

*Hard. Running, multithreaded solution expected. Allocation logic is the focus.*

**Requirements to fulfil**

- Entities: `Rider`, `Driver`, `Cab` (with `CabTier`: POOL/PREMIUM/XL), `Location`, `Trip`, `TripRequest`, `MatchingService`, `PricingService`.
- Driver state machine: `OFFLINE → AVAILABLE → ASSIGNED → EN_ROUTE_TO_PICKUP → TRIP_IN_PROGRESS → AVAILABLE`. A driver must never be assigned to two trips.
- Trip state machine with cancellation from either side at defined states.
- **Allocation logic:** find nearby available drivers (grid/geohash bucket or quadtree — don't linearly scan all drivers), filter by tier eligibility + rating + vehicle class, rank by ETA/distance/driver acceptance rate.
- **Premium tier semantics:** premium riders get priority in the matching queue; premium-eligible drivers only. Define what happens when no premium driver is free — wait, upgrade a regular driver, or fail.
- **Concurrency — the graded part:** two riders matched to the same driver simultaneously must not both succeed. Use per-driver lock / CAS on driver state / atomic compare-and-set from AVAILABLE→ASSIGNED. Show the code.
- Driver offer + timeout: driver has N seconds to accept; on timeout or reject, offer to next candidate. Needs a scheduled timeout and safe re-queue (no double-offer, no lost request).
- Location updates: high-frequency writes to driver positions concurrent with matching reads.
- Surge/dynamic pricing as a Strategy.
- Deadlock avoidance if you lock both rider and driver — state your lock ordering.

**Follow-ups**

- Driver accepts at the exact moment the request times out.
- Rider cancels while driver is en route — cancellation fee and driver re-availability.
- Batched matching (collect requests for 2 s, solve assignment globally) vs greedy per-request.
- Starvation of low-rated drivers.
- Scale to one city with 50k drivers — what's the shard key?

---

## 7. Basic File System (`mkdir`, `ls`)

*Design-focused, not implementation. Class diagram expected.*

**Requirements to fulfil**

- Entities and relationships: abstract `FileSystemNode` with `Directory` and `File` subclasses — **Composite pattern**. Directory holds children; File holds content. Parent back-reference for path resolution.
- Metadata on the node: name, created/modified time, size, permissions, owner.
- `mkdir(path)`: path parsing/normalisation, walk from root, create missing intermediates (`-p` semantics — decide and state), error if a path component exists as a File, error if directory already exists.
- `ls(path)`: if path is a directory return sorted child names; if a File return the file name. Define the return type (`List<String>` vs `List<NodeMetadata>`).
- Path resolution as its own collaborator, not baked into `Directory`.
- Handle: root `/`, trailing slashes, `.` and `..`, empty path, absolute vs relative + current working directory.
- Say what the child collection is (`HashMap<String, Node>` for O(1) lookup vs `TreeMap` for sorted `ls`) and the tradeoff.
- Draw the class diagram: inheritance, composition, multiplicities.

**Follow-ups**

- Add `addContentToFile`, `readContentFromFile`, `rm`, `mv`.
- Symlinks and hard links — how does the model change, and how do you avoid infinite loops?
- Concurrent `mkdir` on the same path from two threads.
- Permissions check on every operation, cleanly.
- Very large directory — `ls` pagination.

---

## 8. File System with Wildcard (`*`) Search

*Extension of #7. Graded on clean design, extensibility, efficient search.*

**Requirements to fulfil**

- Base Composite tree from #7.
- `search(pattern)` supporting `*` (any sequence within a segment), and decide/state whether you support `?`, `**` (cross-directory), and character classes.
- Pattern matching per path segment, not on the flattened path string — segment matcher as its own class.
- Pruning: a literal segment (`/home/user/*.log`) must let you jump directly via hashmap lookup instead of scanning every child. Only fan out on segments that actually contain a wildcard.
- Make the matcher pluggable: `PathMatcher` interface with `GlobMatcher`, later `RegexMatcher` — extensibility is explicitly graded.
- Recursive DFS with early termination; bound results / stream them rather than building a giant list.
- State worst-case complexity and where the pruning helps.
- Cache/index option (name → nodes inverted index) and its invalidation cost on `mv`/`rm`.

**Follow-ups**

- `**` recursive descent, and cycle safety with symlinks.
- Case-insensitive matching on some filesystems.
- Search by metadata predicate (size > X, modified after T) composed with the name pattern.
- Parallelise the search across subtrees.

---

## 9. Feature Flag System

*A feature can be enabled/disabled based on configurable rules.*

**Requirements to fulfil**

- Entities: `Feature`/`Flag`, `Rule`, `Condition`, `EvaluationContext` (userId, country, appVersion, plan, custom attributes), `Variant`, `FlagEvaluator`, `FlagStore`.
- `boolean isEnabled(String flagKey, EvaluationContext ctx)` — plus a multivariate `getVariant(...)` returning a typed value.
- Rule types to support: boolean on/off, allow/deny user lists, attribute match (`country IN [US, CA]`, `appVersion >= 4.2`), percentage rollout, date/time window.
- **Composable conditions** — AND/OR/NOT nesting. Composite + Specification pattern. Rules evaluated in priority order, first match wins; explicit default/fallback variant.
- Percentage rollout must be **sticky**: same user always gets the same answer. Hash `(flagKey + userId) % 100` — not random. Say why the flag key is in the hash.
- Extensibility: adding a new condition operator must not modify the evaluator — registry of operator handlers.
- Rules loaded from config (JSON/YAML) and hot-reloadable without restart; local cache with TTL/push invalidation, and safe fallback to last-known-good or hardcoded default when the config service is down.
- Thread safety: reads are hot and constant, writes are rare — immutable snapshot swapped via a volatile/`AtomicReference`, no locks on the read path.
- Evaluation must be fast (µs) and side-effect-free; separate the audit/telemetry emission from the decision.

**Follow-ups**

- Flag dependencies (B only if A is on) and cycle detection.
- A/B experiment with mutually exclusive buckets.
- Kill switch that must propagate in under 5 seconds.
- Debug endpoint: "why did user X get this value?" — evaluation trace.
- Type safety for multivariate flags without `Object` casts.

---

## 10. Splitwise

*ER diagram, entities, control flow, efficient debt settlement, per-user balance summary.*

**Requirements to fulfil**

- Entities: `User`, `Group`, `Expense`, `ExpenseSplit`, `Balance`, `Settlement`. Draw the **ER diagram** with cardinalities.
- Split types, pluggable: `EQUAL`, `EXACT`, `PERCENTAGE`, `SHARES`/weights — Strategy. Validation per type (exact splits must sum to total; percentages to 100).
- Adding an expense: single payer and multi-payer. Update pairwise balances.
- Balance representation: pairwise `(from, to, amount)` map vs net-per-user. Show you can derive one from the other.
- `getBalanceSummary(userId)`: who owes them, who they owe, net position — across groups and within a group.
- **Efficient debt simplification:** minimise the number of transactions. Compute each user's net balance, then greedily match max creditor with max debtor using two heaps. Say clearly that this is a heuristic (optimal min-transactions is NP-hard) and what the greedy guarantees.
- Money handling: no `float`. `BigDecimal`/long minor units, and a defined rounding rule for splitting ₹100 three ways (assign the leftover paisa deterministically).
- Settlement recording and its effect on balances; partial settlements.
- Concurrency: two expenses added to the same group simultaneously.

**Follow-ups**

- Multi-currency with FX rate at expense time.
- Delete or edit an expense after settlements have occurred.
- Recurring expenses.
- Audit trail / expense history and comments.
- 10k-member group — is pairwise balance storage still viable?

---

## 11. Audio Buffer Pipeline (X Frames Per Second)

*System handles audio buffers across multiple processing stages at a fixed frame rate. Real-time constraint is the point.*

**Requirements to fulfil**

- Entities: `AudioBuffer`/`Frame` (samples, sequence number, timestamp), `Stage`/`Processor` (uniform interface `process(Buffer) → Buffer`), `Pipeline`, `BufferPool`, `Clock`.
- **Hard real-time budget:** at X fps you have `1000/X` ms per frame. Total pipeline latency must fit the budget. State the budget and how you enforce/measure it.
- Stages composed in order and pluggable (decode → resample → noise-suppress → gain → encode) — Pipeline/Chain pattern, stages must be addable without modifying the pipeline.
- **Zero-allocation steady state:** pre-allocated `BufferPool` with acquire/release; no GC pressure in the audio path. This is the key insight — say it.
- Threading model: one thread per stage with bounded queues, vs a single thread running all stages. Discuss the latency-vs-throughput tradeoff and pick.
- Lock-free / wait-free handoff between stages — ring buffer / SPSC queue, not `synchronized`.
- **Backpressure and overrun/underrun:** producer faster than consumer → bounded queue full. Policy must be explicit: drop-oldest, drop-newest, or block. For real-time audio, dropping beats blocking — justify.
- Frame ordering and sequence-number continuity; detect and report gaps.
- A slow stage must not corrupt state — timeout/skip per stage, and a degraded mode (bypass optional stages under load).
- Metrics: per-stage latency percentiles, drop count, pool exhaustion count.

**Follow-ups**

- One stage occasionally takes 3× budget — how do you contain the blast radius?
- Variable frame sizes / sample-rate conversion between stages changes buffer size.
- Multiple concurrent audio streams sharing one pool.
- Priority: voice stream must preempt music stream.
- How do you unit-test a real-time pipeline deterministically?

---

## 12. Parcel Delivery System

*Explicitly asked for: DB schema, class structure, APIs/service design, and appropriate patterns (Strategy, Observer).*

**Requirements to fulfil**

- User registration and roles (`Customer`, `DeliveryPartner`, `Admin`).
- Entities: `User`, `Shipment`, `Parcel` (weight, dimensions, fragile flag), `Address`, `DeliveryPartner`, `Hub`, `TrackingEvent`, `Pricing`, `Payment`.
- Shipment creation: pickup + drop address, parcel details, service level (standard/express).
- **Lifecycle state machine:** `CREATED → PICKUP_SCHEDULED → PICKED_UP → IN_TRANSIT → AT_HUB → OUT_FOR_DELIVERY → DELIVERED`, plus `FAILED_DELIVERY`, `RTO`, `CANCELLED`, `LOST`. Legal transitions only; failed delivery retries with an attempt cap.
- **Tracking:** append-only `TrackingEvent` log per shipment (status, location, timestamp, actor) — status is derived from the latest event, not overwritten in place.
- Delivery partner assignment: availability, zone/pincode serviceability, current load capacity, proximity. `AssignmentStrategy` — Strategy pattern. Handle no-partner-available.
- **Pricing:** weight × distance, plus volumetric weight (`max(actual, L×W×H/divisor)`), service-level multiplier, fragile/insurance surcharge, zone-based slabs. `PricingStrategy` + `PricingRule` chain so a new surcharge is a new class.
- **Observer** for status change → customer SMS/email/push, merchant webhook.
- **DB schema:** `users`, `addresses`, `shipments`, `parcels`, `tracking_events`, `delivery_partners`, `partner_assignments`, `pricing_rules`. PKs/FKs, indexes on `tracking_number`, `(partner_id, status)`, `(shipment_id, created_at)`. Explain why the tracking-event table is append-only.
- **APIs:** `POST /shipments`, `GET /shipments/{trackingNumber}`, `POST /shipments/{id}/events`, `POST /shipments/{id}/cancel`, `GET /pricing/quote`, `POST /partners/{id}/assign`. Include idempotency on create, status codes, and pagination on list endpoints.
- Service layer boundaries: `ShipmentService`, `PricingService`, `AssignmentService`, `NotificationService` — no cross-calling into each other's repositories.

**Follow-ups**

- Partner goes offline holding 10 undelivered parcels.
- Reroute mid-transit to a new address.
- Multi-leg journeys through hubs — where does the routing model live?
- COD parcels and reconciliation.
- Webhook delivery to merchants with retry + exponential backoff + idempotency.

---

## 13. Windows Notification System

*Different applications generate and display notifications.*

**Requirements to fulfil**

- Entities: `Notification` (id, appId, title, body, icon, timestamp, priority, actions), `Application`/`Publisher`, `NotificationManager`, `NotificationChannel`, `Renderer`/`Display`, `ActionCenter` (history store), `UserPreferences`.
- Registration: apps register with the manager and get a handle; unregistered apps can't post.
- Post/update/dismiss API: `post(notification) → id`, `update(id, notification)` (replace-in-place, e.g. download progress), `cancel(id)`, `cancelAll(appId)`.
- **Priority and grouping:** priority levels (low/normal/high/critical), grouping by app or by tag so 20 emails collapse into one stack.
- **Display queue and slot management:** only N toasts visible at once, each with a dismissal timeout. Queue the rest. Critical/alarm bypasses the queue. This is a bounded-resource allocation problem — model it as one.
- **Do Not Disturb / Focus Assist:** suppress by app, by priority, by time window. Suppressed notifications still land in the Action Center.
- Per-app user preferences: enabled/disabled, sound on/off, show on lock screen, max per hour (rate limiting).
- Rate limiting / spam protection per app.
- Persistence: notifications survive in Action Center after the toast dismisses; retention/eviction policy.
- Observer for user interaction (clicked / action-button pressed / dismissed) routed back to the originating app.
- Thread safety: multiple apps posting concurrently from different processes; the render/UI thread is single-threaded — show the handoff to the UI thread.
- Extensibility: new notification types (toast, banner, badge, tile) via a `Renderer` abstraction — Factory or Strategy.

**Follow-ups**

- App crashes with an active persistent notification.
- User is in a fullscreen game — suppress and replay later.
- Multiple monitors / multi-user session.
- Notification actions that must launch the app.
- Ordering guarantee between two notifications posted 1 ms apart by different apps.

---

## 14. O(1) Key-Value Store with `getRandom()`

*Every operation must be O(1): `V get(K)`, `(K,V) getRandom()`, `void put(K,V)`, `V delete(K)`.*

**Requirements to fulfil**

- Core structure: `HashMap<K, Integer>` (key → index) + `ArrayList<Entry<K,V>>` (dense backing array). Random = `list.get(rand(size))`.
- `delete`: swap the target with the last element, update the swapped element's index in the map, remove the tail. **Must be O(1)** — no `list.remove(i)` shift. Walk through this explicitly; it's the whole question.
- `put`: update in place if the key exists (don't append a duplicate); append + record index otherwise.
- `getRandom` must be **uniformly** distributed — argue why the dense array gives that and why iterating a HashMap doesn't.
- Handle: missing key on `get`/`delete` (return null vs throw — state the contract), `getRandom` on an empty store, null keys/values.
- Space complexity and the memory overhead of storing keys twice.
- **Thread safety:** the three structures must move atomically. Discuss `synchronized` on the whole store vs `ReadWriteLock` (get-heavy) vs why a lock-free version is hard here — the map and list must stay consistent.
- Write the actual class with generics, clean method contracts, and the invariant documented (`map.get(k) == index of k in list`).

**Follow-ups**

- `getRandom` weighted by an insertion-count or score.
- TTL per key with expiry, keeping all ops O(1).
- Iterate a snapshot while writes continue.
- Multiple values per key.
- Shard it across threads — does `getRandom` stay uniform?

---

## 15. Uber Eats Pricing Engine

*Take into account prices, upgrades (add-ons/customisations), and taxes.*

**Requirements to fulfil**

- Entities: `MenuItem` (base price), `Customisation`/`Upgrade` (add-ons, size upgrades, each with own price and possibly own tax class), `CartLine` (item + chosen upgrades + quantity), `Cart`, `PriceBreakdown`.
- Upgrades can be nested/grouped (choose 1 of size, choose N of toppings) with min/max selection rules and per-option price deltas. Model the option group, don't flatten.
- **Line total** = (base + Σ upgrade deltas) × quantity. Then order-level charges.
- **Order of application matters and must be explicit:** subtotal → item-level discounts → promo/coupon → delivery fee → service fee → **tax** → tip. State whether tax applies pre- or post-discount and why that's a business rule, not a code detail.
- Tax as a pluggable `TaxStrategy`: rate varies by jurisdiction, by item category (prepared food vs packaged goods taxed differently), and applies to fees or not depending on region.
- Fees and discounts as a **composable chain of `PricingRule`/`Adjustment` objects**, each producing a labelled line in the breakdown — Decorator or a rule pipeline. Adding "small order fee" must be a new class, not an edit.
- **Full itemised breakdown** returned, not just a total — every charge labelled and traceable. This is what the interviewer wants to see.
- Money: `BigDecimal` or integer cents, explicit rounding mode, round once at the end (or state where you round and why). Percentage discounts on odd amounts must not lose cents.
- Deterministic and pure: same cart + same config → same price. No hidden clock/geo lookups inside the calculator.
- Validation: invalid upgrade combination, unavailable item, expired promo.

**Follow-ups**

- Stacking multiple promos, and promo exclusivity rules.
- Surge/busy-area delivery pricing.
- Subscription (Eats Pass) waiving delivery fee — where does that rule slot in?
- Currency and locale differences.
- Price shown at cart differs from price at charge time — how do you lock and reconcile?

---

## 16. Single Bathroom — Democrats and Republicans

*Concurrency problem. Capacity 3, no mixing, `f(name)` variable duration, waiting queue, most-eligible-person-gets-in-instantly.*

**Requirements to fulfil**

- Restate the invariants precisely: `occupancy ≤ 3`; all occupants same party; a person occupies for `f(name)` seconds.
- API: `void useBathroom(Person p)` — blocks until admitted, occupies, then leaves and signals waiters.
- Shared state: `currentParty` (null when empty), `occupancyCount`, guarded by a single `ReentrantLock` with `Condition`s (one per party, or one shared).
- **Admission predicate:** admit `p` iff `occupancy == 0` OR (`currentParty == p.party` AND `occupancy < 3`).
- **The graded part — the queue policy.** "Most eligible person gets in instantly" means you must scan past the head of the FIFO queue for someone of the current party. Maintain two queues (D and R) so selection is O(1) rather than scanning one mixed queue.
- **Starvation is the trap.** Pure "most eligible" lets a continuous stream of Democrats block Republicans forever. You must add a fairness mechanism: batch/turn-taking (once the other party is waiting, stop admitting new same-party arrivals and drain, then switch), or aging/deadline. State the tradeoff — throughput vs fairness — and pick one.
- Signalling correctness: on exit, when `occupancy` hits 0, wake the other party's waiters; when `occupancy < 3` and same party is waiting, wake one. Use `signalAll` where needed and re-check the predicate in a `while` loop — no `if`. Spurious wakeups.
- No busy-waiting, no `Thread.sleep` polling.
- No deadlock: single lock, no nested acquisition. State it.
- Show a working demo: N threads with random parties and random `f(name)`, plus an invariant checker asserting no mixed occupancy at any instant.

**Follow-ups**

- Prove no mixed state is possible — walk the interleavings.
- Add a third party / K parties.
- Bounded wait guarantee: nobody waits more than T.
- Capacity becomes configurable at runtime while occupied.
- Reimplement with `Semaphore` instead of `Condition` — what gets harder?

---

## 17. Multi-threaded Web Crawler (same hostname)

*`startUrl` + `HtmlParser.getUrls(url)`. Crawl all same-hostname links, no duplicates, return in any order.*

**Requirements to fulfil**

- Extract hostname correctly from `http://host/path` — write the parser; don't hand-wave. Compare hostnames exactly (case-insensitivity is a legitimate clarifying question).
- **Visited set:** `ConcurrentHashMap.newKeySet()` with `add()` as the atomic claim — if `add` returns false, another thread already owns it. Do **not** use `contains` then `add`; that's the race.
- Threading model — pick one and justify:
  - `ExecutorService` fixed pool + `AtomicInteger` pending counter, or a `Phaser`/`CountDownLatch` to know when the frontier is drained; or
  - `ForkJoinPool` with `RecursiveTask`; or
  - producer-consumer with a `BlockingQueue` and poison pills.
- **Termination detection is the hard part** — the crawl is done when all queued tasks finish *and* no new URLs are produced. A naive `awaitTermination` after `shutdown()` deadlocks because tasks submit more tasks. Address it explicitly.
- Bounded thread pool — do not spawn a thread per URL. Justify the pool size (I/O-bound → larger than core count).
- Result collection thread-safe: return the visited set, or a `ConcurrentLinkedQueue`.
- Handle: `getUrls` throwing or hanging, cycles (handled by the visited set), self-links, very deep chains (no unbounded recursion on the stack).
- No shared mutable state outside the concurrent collections; no `synchronized` blocks around the whole crawl.

**Follow-ups**

- Politeness: max R requests/second per host — rate limiter in the loop.
- Retries with exponential backoff on transient failure; give up after N.
- Depth limit and max-pages cap.
- Distributed across machines — how do you shard the frontier and share the visited set (Bloom filter / Redis)?
- URL normalisation: trailing slash, fragments, query-param order, `index.html`.

---

## 18. Hit Counter

**Requirements to fulfil**

- API: `void hit(int timestamp)`, `int getHits(int timestamp)` — hits in the past 300 seconds (5 min). Timestamps monotonically non-decreasing (confirm this assumption out loud).
- Bucketed ring buffer: two arrays of size 300 — `times[]` and `counts[]`, indexed `timestamp % 300`. On access, if `times[idx] != timestamp`, reset that slot. O(1) time, O(300) space. This is the expected answer.
- Also be able to describe the naive queue-of-timestamps version and say why the ring buffer beats it (bounded memory under high QPS).
- `getHits` sums the 300 slots whose stored timestamp is within the window — state that this is O(W), and how to make it O(1) with a running total maintained on write.
- Handle: out-of-order or repeated timestamps, gaps longer than the window (whole buffer stale), first call.
- **Thread safety:** concurrent `hit` from many threads. Per-slot lock or `AtomicIntegerArray` with a compare-and-set reset; discuss the race where two threads both see a stale slot and both try to reset it.
- Inject a `Clock` rather than reading the system clock inside, for testability.

**Follow-ups**

- Granularity changes to milliseconds over 5 minutes — 300k buckets. What now? (Hierarchical/coarser buckets, accept approximation.)
- Window becomes configurable at construction.
- Hits arrive out of order by up to 10 s.
- Distributed hit counter across 100 servers — merge semantics and clock skew.
- Per-key hit counters (per user, per API endpoint) — memory management and eviction.

---

## Appendix — Behavioural / Leadership (asked alongside #3)

Prepare STAR-format answers with concrete metrics:

- A time you **pushed back on a customer** — what they asked for, why you said no, how you framed the alternative, the outcome.
- A time you built for **long-term vision** and **sacrificed a short-term goal** — the tradeoff you named explicitly, who you had to convince, what you gave up, and how it paid off (or didn't).
- Have a third ready: a time the long-term bet was wrong and what you changed.

---

## How to Use This Bank

For each problem, run the same 6-step loop:

1. **Clarify** for 3–5 minutes — scope, scale, what's out of scope. Write the assumptions down.
2. **List functional requirements** and cut to what fits the time box; say what you're deferring.
3. **Name non-functional requirements** — concurrency, latency, consistency, extensibility.
4. **Model entities and responsibilities** before writing any method body.
5. **Code the core 2–3 methods** properly, including the concurrency-critical one.
6. **State one tradeoff you made and one thing you'd do differently at 10× scale.**

Recurring themes across this bank — practise these directly:

- **State machines** (1, 2, 5, 6, 12) — always encode transitions as data, never as nested if-else.
- **Strategy for pluggable policy** (2, 3, 5, 9, 10, 12, 15) — pricing, matching, splitting, mixing.
- **Bounded resource + concurrency** (1, 2, 6, 11, 13, 16) — locks, CAS, backpressure, starvation.
- **Composite** (7, 8, 9) — trees and nested rules.
- **Observer** (2, 5, 12, 13) — status change fan-out.
- **Idempotency** (1, 5, 6, 12) — client keys, safe retries.
- **O(1) data-structure design** (4, 14, 18) — hashmap + array/ring buffer combinations.
