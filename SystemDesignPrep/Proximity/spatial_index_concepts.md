# Part 1 — Spatial Index Concepts (Pre-Interview Revision)

---

## The One Insight That Starts Everything

**A one-dimensional sort order cannot preserve two-dimensional closeness.**

### Why a Composite B-Tree Index on (lat, long) Fails

A B-tree index on `(latitude, longitude)` sorts primarily by latitude. Longitude only breaks ties within an *identical* latitude. Since latitude is a float, each row has a distinct value — longitude ordering "resets" at every row.

```
Query: "Find everything within 2km of me at (40.71, -74.00)"
       → lat BETWEEN 40.69 AND 40.73, long BETWEEN -74.02 AND -73.98

What the index gives you — a horizontal strip:

                  ─74.02          ─74.00          ─73.98
                    ↓               ↓               ↓
   lat 40.73  ┌────┬──── ──── ──── ──── ──── ──── ────┐  ← index can seek here
              │    │  Tokyo         Madrid        YOU  │
   lat 40.72  │    │       Sydney          Lagos       │  ← every longitude on Earth
              │    │  São Paulo     Mumbai     NYC     │     at this latitude band
   lat 40.71  │    │       ✦ (you)                     │
              │    │  Lisbon        Beijing     Berlin  │
   lat 40.69  └────┴──── ──── ──── ──── ──── ──── ────┘  ← index stops here
              ◄──── the whole planet at ~40.7° latitude ────►

   The index narrows latitude ✓ but longitudes are SCATTERED.
   You must check EVERY row in the strip for the longitude filter.
   That's the "full table scan within the strip" problem.
```

**Contrast with a 1-D query** (e.g., "users aged 20-30"):
```
   B-tree on age:
   ... [18][19][20][21][22][23]...[28][29][30][31][32] ...
                  ↑ seek here              ↑ stop here
                  └──── sequential read ───┘
   
   One seek, one short sequential read. Fast because "closeness in age"
   IS one-dimensional — the sort order matches what you care about.
```

Location breaks because the thing you care about (straight-line distance) is 2-D, but the index is 1-D. The fix: collapse 2-D into a 1-D key that keeps nearby points nearby.

---

## Geohash — Deep Mechanics

### How Interleaving Works (Step by Step)

Geohash builds a key one bit at a time, alternating longitude and latitude. Each bit halves the remaining area:

```
Start: the whole world
┌───────────────────────────────────┐
│                                   │
│           Whole Earth             │
│                                   │
└───────────────────────────────────┘

Bit 1 (longitude): East or West half?  → Say EAST (1)
┌─────────────────┬─────────────────┐
│                 │█████████████████│
│     WEST (0)    │   EAST (1) ✓   │
│                 │█████████████████│
└─────────────────┴─────────────────┘

Bit 2 (latitude): North or South half?  → Say NORTH (1)
┌─────────────────┬─────────────────┐
│                 │█████████████████│
│                 │  NORTH (1) ✓   │
│                 │█████████████████│
│                 ├─────────────────┤
│                 │                 │
│                 │   SOUTH (0)    │
│                 │                 │
└─────────────────┴─────────────────┘

Bit 3 (longitude): East or West of THAT box?  → Say WEST (0)
┌─────────────────┬────────┬────────┐
│                 │████████│        │
│                 │WEST ✓  │ EAST   │
│                 │████████│        │
│                 ├────────┴────────┤
│                 │                 │
└─────────────────┴─────────────────┘

Bit 4 (latitude): North or South?  → Say SOUTH (0)
┌─────────────────┬────────┬────────┐
│                 │        │        │
│                 │ NORTH  │        │
│                 ├────────┤        │
│                 │████████│        │
│                 │SOUTH ✓ │        │
│                 ├────────┴────────┤
│                 │                 │
└─────────────────┴─────────────────┘

Key so far: 1 1 0 0 → encoded as base32 after enough bits.
Each pair of bits = one quarter of the previous box.
More bits = smaller box = higher precision.
```

**Why interleaving (not concatenation):** If you concatenated (all lat bits, then all long bits), latitude would dominate the sort — same horizontal-strip problem. Interleaving forces **neither dimension to drift far without the other being pinned**, because they alternate bit-by-bit.

### Prefix = Zoom Level

```
Geohash: d r 5 r u j
         ├─┤         → length 1: ~5000km box (continent-scale)
         ├───┤       → length 2: ~1250km box
         ├─────┤     → length 3: ~156km box
         ├───────┤   → length 4: 39 × 19.5 km    (city-scale)
         ├─────────┤ → length 5: 4.9 × 4.9 km    (neighbourhood)
         ├───────────┤→ length 6: 1.2 km × 609 m  (a few blocks)
         
Two points sharing first 5 chars → in the same ~5km box.
Sharing first 6 chars → in the same ~1km box.
```

### The Boundary Problem

```
Shared prefix ⇒ close.  BUT  close ⇏ shared prefix.

Example: Two French towns 30km apart, opposite sides of an early split:

    La Roche-Chalais          Pomerol
    geohash: u000             geohash: ezzz
         ↓                         ↓
    ┌─────────┬─────────┐
    │         │         │
    │  "e..." │  "u..." │  ← the very first bit split the world,
    │    •←───│───→•    │     putting these towns in different halves
    │ Pomerol │ La Roche│
    │         │         │
    └─────────┴─────────┘
    
    30km apart, but NO shared prefix at all!
    A naive LIKE 'u000%' query would completely miss Pomerol.
```

### The 3×3 Fix

```
Query your cell + 8 neighbours = 9 cells:

    ┌────┬────┬────┐
    │ NW │  N │ NE │
    ├────┼────┼────┤
    │  W │ YOU│  E │   ← user stands here
    ├────┼────┼────┤
    │ SW │  S │ SE │
    └────┴────┴────┘
    
    9 geohash prefixes → 9 prefix scans (or one IN clause).
    No matter where in your cell you stand, any point within
    ~one cell's distance is guaranteed to be in one of the 9.
```

Then **post-filter** by exact Haversine distance:

```
    ┌────┬────┬────┐
    │    │    │    │
    ├────┼────┼────┤      The 9 cells form a square.
    │    │ ╭──╮   │      Your search radius is a circle.
    │    │ │YOU│   │      Corners of the square extend past the circle.
    ├────┼─╰──╯───┤      → Post-filter: compute exact distance,
    │    │    │    │        drop anyone beyond radius r.
    └────┴────┴────┘
    
    Index = candidate generation (cheap, coarse).
    Post-filter = exact answer (expensive, but on a small set).
```

### Cell Size Must Match Search Radius

```
   Cell TOO SMALL (500m cell, 2km radius):
   ┌──┬──┬──┬──┬──┬──┬──┐
   │  │  │  │  │  │  │  │  The 3×3 ring covers ~1.5km.
   ├──┼──┼──┼──┼──┤  │  │  The 2km circle spills WAY past it.
   │  │NW│ N│NE│  │  │  │  Points at 1.8km are MISSED.
   ├──┼──┼──┼──┤  │  │  │  You'd need a 7×7+ ring → many lookups.
   │  │ W│ME│ E│  │  │  │
   ├──┼──┼──┼──┤  │  │  │
   │  │SW│ S│SE│  │  │  │
   ├──┼──┼──┼──┼──┤  │  │
   │  │  │  │  │  │  │  │
   └──┴──┴──┴──┴──┴──┴──┘

   Cell TOO BIG (40km cell, 2km radius):
   ┌──────────────────────────────┐
   │                              │
   │                              │  One cell = 40km.
   │           tiny •  ← you     │  Your 2km circle is a speck.
   │           circle             │  Candidate set = EVERYTHING
   │                              │  in 9 huge cells. Wasteful.
   │                              │
   └──────────────────────────────┘

   SWEET SPOT: cell ≈ radius
   ┌────────┬────────┬────────┐
   │        │        │        │  Cell ≈ 5km, radius = 2km.
   ├────────┼────────┼────────┤  3×3 ring comfortably covers
   │        │(circle)│        │  the circle. Small candidate set.
   ├────────┼────────┼────────┤
   │        │        │        │
   └────────┴────────┴────────┘
```

**Radius → geohash length mapping:**

| Radius | Geohash length | Cell size |
|---|---|---|
| 0.5 km | 6 | 1.2 km × 609 m |
| 1–2 km | 5 | 4.9 km × 4.9 km |
| 5–20 km | 4 | 39 km × 19.5 km |

**Pick the smallest length whose cell ≥ the radius.** This is a read-time decision — store at finest precision (length 6), adjust query prefix length based on the user's radius.

### "Not Enough Results" Expansion

```
   Length 6 (fine):    too few results? Drop a char:
   ┌──┬──┬──┐         
   │  │  │  │         Length 5 (coarser):
   ├──┼──┼──┤         ┌────────┬────────┬────────┐
   │  │ME│  │    →    │        │        │        │   Area 4× bigger.
   ├──┼──┼──┤         ├────────┼────────┼────────┤   Re-query.
   │  │  │  │         │        │  ME    │        │   Still too few?
   └──┴──┴──┘         ├────────┼────────┼────────┤   Drop another char.
                      │        │        │        │
                      └────────┴────────┴────────┘
```

### Geohash as a DB Column (Not a Separate Structure)

```
   ┌─────────────────────────────────────────────┐
   │            Ordinary Database Table           │
   │  ┌──────────┬──────────────┐                │
   │  │ geohash  │ business_id  │  ← just columns│
   │  ├──────────┼──────────────┤                │
   │  │ dr5ruj   │ 12345        │  B-tree index  │
   │  │ dr5ruj   │ 12346        │  on geohash    │
   │  │ dr5ruk   │ 12400        │  column —      │
   │  │ dr5ruk   │ 12401        │  standard DB   │
   │  └──────────┴──────────────┘  machinery     │
   │                                              │
   │  Inherits: replication, sharding, recovery,  │
   │  B-tree indexing, transactions — ALL FREE.   │
   └─────────────────────────────────────────────┘
   
   vs. Quadtree:
   ┌─────────────────────────────────────────────┐
   │         Server's RAM (at startup)            │
   │                                              │
   │              [Root]                          │
   │            /   |   \                         │
   │         [NW] [NE] [SW] [SE]                  │
   │          / \                                 │
   │       [.] [.]  ← pointer tree, built from   │
   │                   raw DB rows, takes minutes │
   │                                              │
   │  NOT in the database. Rebuilt on restart.    │
   │  Must be replicated manually to each server. │
   └─────────────────────────────────────────────┘
```

---

## H3 (Uber's Hexagonal Cells)

### Why Hexagons: The Neighbour Distance Problem

```
   SQUARE GRID (geohash):
   
   ┌──────┬──────┬──────┐     4 EDGE neighbours: distance = d
   │      │  N   │      │     4 CORNER neighbours: distance = √2 × d ≈ 1.41d
   │  NW  │  d   │  NE  │
   │1.41d │  ↕   │ 1.41d│     "One ring out" is LOPSIDED:
   ├──────┼──────┼──────┤     corners are 41% farther than edges.
   │      │ YOU  │      │
   │  W   │      │  E   │
   │  d ←→│      │←→ d  │
   ├──────┼──────┼──────┤
   │      │  S   │      │
   │  SW  │  d   │  SE  │
   │1.41d │  ↕   │ 1.41d│
   └──────┴──────┴──────┘


   HEXAGON GRID (H3):
   
          __          __
         /  \        /  \
      __/ N  \______/ NE \__        6 neighbours, ALL edge-sharing.
     /  \    /      \    /  \       ALL the same distance d.
    / NW \__/  YOU   \__/ E  \      
    \    /  \        /  \    /      "One ring out" is UNIFORM:
     \__/    \______/    \__/       a clean, roughly-circular region.
     /  \    /      \    /  \
    / SW \__/   S    \__/ SE \      No √2 fudge factor. No lumpiness.
    \    /  \        /  \    /
     \__/    \______/    \__/
```

For Uber's dispatch and surge pricing: "which drivers are within N rings of this rider" and "heat-map demand in this cell + surrounding ring" run millions of times per second. Uniform ring distance makes those computations honest.

### Space-Filling Curve: Range Scan vs. Explicit Lookup

```
   GEOHASH / S2: cells laid on a space-filling curve
   
   Cells numbered by the curve:
   ┌────┬────┬────┬────┐
   │ 00 │ 01 │ 14 │ 15 │     Nearby cells have nearby IDs.
   ├────┼────┼────┼────┤     A neighbourhood = a contiguous
   │ 03 │ 02 │ 13 │ 12 │     range of IDs.
   ├────┼────┼────┼────┤     
   │ 04 │ 07 │ 08 │ 11 │     Query: WHERE id BETWEEN 07 AND 13
   ├────┼────┼────┼────┤     → one seek, one sequential read.
   │ 05 │ 06 │ 09 │ 10 │     Cheap B-tree range scan.
   └────┴────┴────┴────┘


   H3: cell IDs are NOT in spatial order
   
   ┌────────┬────────┬────────┐
   │ id=702 │ id=041 │ id=558 │  Nearby hexagons can have
   ├────────┼────────┼────────┤  WILDLY different IDs.
   │ id=339 │ id=YOU │ id=817 │  
   ├────────┼────────┼────────┤  BETWEEN won't sweep up a
   │ id=190 │ id=923 │ id=444 │  neighbourhood.
   └────────┴────────┴────────┘
   
   Instead: compute the 6 neighbour IDs with grid math,
   then: WHERE h3_cell IN (702, 041, 558, 339, 817, 190)
   → 6 exact key lookups (not a range scan).
```

**Both finish identically:** ring of candidates → post-filter by exact distance.

---

## S2 (Google)

```
   S2 uses the Hilbert curve (a space-filling curve on a sphere):
   
   ┌─────────────────────────────┐
   │  ╭──╮  ╭──╮  ╭──╮  ╭──╮   │   The curve threads through
   │  │  │  │  │  │  │  │  │   │   2-D space such that nearby
   │  │  ╰──╯  ╰──╯  ╰──╯  │   │   points on the curve are
   │  │                     │   │   nearby on the map.
   │  ╰──╮  ╭──╮  ╭──╮  ╭──╯   │
   │     │  │  │  │  │  │      │   Advantages over geohash:
   │     ╰──╯  ╰──╯  ╰──╯      │   • Spherical (no distortion)
   └─────────────────────────────┘   • Variable cell sizes (Region Cover)
                                      • Geofencing (arbitrary perimeters)
   
   In interviews: rarely needed in detail. Google Maps and Tinder use it.
   Focus on geohash and quadtree — they're the two the interviewer expects.
```

---

## Quadtree — Adaptive Splitting

### How It Builds

```
   Start: whole map as one cell (200M businesses)
   ┌───────────────────────────────┐
   │  200M points (way too many)   │
   │  Split into 4!                │
   └───────────────────────────────┘
                ↓
   ┌───────────────┬───────────────┐
   │   NW: 30M     │   NE: 60M     │  Still too many — split again
   ├───────────────┼───────────────┤
   │   SW: 70M     │   SE: 40M     │
   └───────────────┴───────────────┘
                ↓ (many levels later)
   
   Manhattan:                    Rural Vermont:
   ┌──┬──┬──┬──┐                ┌───────────────────────┐
   │95│88│76│91│ ← tiny cells   │                       │
   ├──┼──┼──┼──┤   each ≤ 100   │     12 businesses     │ ← one huge cell
   │84│99│67│73│   businesses    │     (never split)     │
   ├──┼──┼──┼──┤   (deep tree)  │                       │
   │90│82│71│86│                 └───────────────────────┘
   ├──┼──┼──┼──┤
   │77│93│80│69│                 Stop splitting when cell ≤ ~100 points.
   └──┴──┴──┴──┘                 Dense areas = deep. Sparse = shallow.
```

### Memory: ~1.7 GB for 200M Businesses

```
   Leaf node ≈ 832 bytes:
     32 bytes (corner coordinates) + 800 bytes (up to 100 business IDs × 8 bytes)
   
   # leaves ≈ 200M ÷ 100 = 2M leaves
   Internal nodes ≈ 2M ÷ 3 ≈ 0.67M, each 64 bytes
   
   Total: (2M × 832) + (0.67M × 64) ≈ 1.66 + 0.04 ≈ ~1.7 GB
   
   → Fits on ONE server in RAM.
```

### Quadtree vs Geohash: When Each Wins

```
   MOVING POINTS (drivers updating every few seconds):
   
   Geohash:                           Quadtree:
   ┌─────────────────────┐            ┌─────────────────────────┐
   │ UPDATE drivers       │            │ 1. Traverse from root   │
   │ SET geohash = 'new'  │            │    to old leaf          │
   │ WHERE id = 123;      │            │ 2. Remove from old leaf │
   │                      │            │ 3. Insert into new leaf │
   │ ONE value update.    │            │ 4. Maybe SPLIT or MERGE │
   │ Standard B-tree op.  │            │ 5. LOCK during restructure│
   │ Microseconds.        │            │                         │
   │                      │            │ Multiple pointer ops.   │
   │ ✓ WINNER for churn   │            │ Locking under concurrency│
   └─────────────────────┘            │ ✗ Painful for churn     │
                                       └─────────────────────────┘
   
   
   "NEAREST K, NO RADIUS":
   
   Geohash:                           Quadtree:
   ┌─────────────────────┐            ┌─────────────────────────┐
   │ What cell size?      │            │ Descend to leaf.        │
   │ No radius → no idea. │            │ Leaf has ≤ 100 points.  │
   │                      │            │ Check neighbours if     │
   │ Guess, query, too    │            │ needed — tree tells you │
   │ few? Drop a char,    │            │ exactly how far to look.│
   │ re-query. Repeat.    │            │                         │
   │ Unpredictable.       │            │ Dense area → tiny leaf, │
   │                      │            │ fast. Sparse → huge     │
   │ ✗ Iterative, clunky  │            │ leaf, still fast.       │
   └─────────────────────┘            │ ✓ WINNER for nearest-K  │
                                       └─────────────────────────┘
```

**Summary rule:**
```
   ┌─────────────────────────────────────────────────────┐
   │  Encoded cells (geohash/S2/H3)                      │
   │  → Points that MOVE. Writes trivial. Accept          │
   │    fixed grid + boundary ring costs.                 │
   │                                                      │
   │  Custom trees (quadtree/R-tree)                      │
   │  → STATIC data, especially SHAPES. Build once,       │
   │    enjoy balanced reads. Hate churn.                  │
   └─────────────────────────────────────────────────────┘
```

---

## R-tree — Indexing Shapes

### The Problem: Points vs Shapes

```
   POINT data (Yelp, Uber):          SHAPE data (delivery zones, counties):
   
   A restaurant is a single •        A delivery zone is a polygon:
   Lives neatly in one geohash cell.    ╭──────────╮
                                        │          │
   • • •    •                           │  zone A  ╰──╮
     • •  •   •                         │             │
                                        ╰─────────────╯
                                     
                                     Can't fit this in one cell.
                                     Spans MANY geohash cells.
                                     
                                     Query: "Is this address INSIDE zone A?"
                                     Geohash/quadtree can't answer this.
```

### The Trick: Minimum Bounding Rectangle (MBR)

```
   Every shape gets wrapped in the smallest axis-aligned rectangle:
   
   County polygon:              Its MBR:
       ╭──╮                     ┌─────────────┐
      ╱    ╲                    │  ╭──╮       │
    ╱   county ╲          →    │ ╱    ╲      │
   │            │               │╱  county ╲  │
    ╲          ╱                │            │ │
     ╰────────╯                 │ ╲          ╱│
                                │  ╰────────╯ │
                                └─────────────┘
   
   A river (line):              Its MBR:
   ~~~~~~~~╲                    ┌──────────────┐
            ╲~~~~               │~~~~~~~~╲     │
                 ~~~~     →    │         ╲~~~~│
                                │              │
                                └──────────────┘
   
   A point (Starbucks):        Its MBR (degenerate, zero-size):
         •                →         [•]
   
   Now EVERYTHING is a rectangle. The DB only reasons about rectangles.
```

### Tree Structure: Boxes Inside Boxes

```
   Level 0 (root):
   ┌──────────────────────────────────────────────┐
   │                 Root MBR                      │
   │  ┌───────────────────┐  ┌──────────────────┐ │
   │  │  Region A MBR     │  │  Region B MBR    │ │
   │  │ ┌─────┐ ┌───────┐│  │ ┌──────┐┌──────┐│ │
   │  │ │zone1│ │zone2  ││  │ │zone3 ││zone4 ││ │
   │  │ │     │ │       ││  │ │      ││      ││ │
   │  │ └─────┘ └───────┘│  │ └──────┘└──────┘│ │
   │  └───────────────────┘  └──────────────────┘ │
   │                                               │
   └──────────────────────────────────────────────┘
   
   Query: "Which zone contains point P?"
   
   1. Does P fall inside Root MBR? Yes (always).
   2. Does P fall inside Region A MBR? No → SKIP entire branch.
      Does P fall inside Region B MBR? Yes → descend.
   3. Does P fall inside zone3 MBR? Yes → check exact polygon.
      Does P fall inside zone4 MBR? No → skip.
   
   Result: P is in zone3. Only checked 4 MBRs, not all zones.
```

### R-tree vs Quadtree (Why Both Exist)

```
   Quadtree:                           R-tree:
   ┌──────┬──────┐                     ┌──────────────────────┐
   │      │      │  Divides SPACE      │ ┌────┐  ┌─────────┐ │
   ├──────┼──────┤  into non-overlapping│ │obj1│  │  obj2   │ │
   │  •   │      │  cells. Points live  │ └────┘  └─────────┘ │
   │  •   │      │  in one cell each.   │     ┌──────────┐    │
   └──────┴──────┘                     │     │   obj3   │    │ Wraps each
                                       │     └──────────┘    │ OBJECT in
   Good for: points                    └──────────────────────┘ its own MBR.
   Bad for: a shape spanning           MBRs CAN overlap.
            many cells                 
                                       Good for: shapes, polygons, lines
                                       Bad for: high churn (rebalancing)
```

### The Overlap Tradeoff

```
   Ideal (no overlap):                Sloppy (overlap):
   ┌──────────┬──────────┐           ┌──────────┬──────────┐
   │  MBR A   │  MBR B   │           │  MBR A ──┼──MBR B   │
   │          │          │           │      ╔═══╗          │
   │          │          │           │      ║   ║  ← point │
   └──────────┴──────────┘           │      ║   ║   falls  │
                                     │      ╚═══╝   in BOTH│
   Point falls in one MBR →          └──────────┴──────────┘
   descend one branch. Fast.
                                     Must descend BOTH branches.
                                     Slower.
   
   Fix: R*-tree (smarter insertion heuristics to minimise overlap).
   Used by: PostGIS (Postgres GiST), SQLite, Oracle Spatial.
```

---

## The Complete Index Decision Table

```
┌─────────────────────────────┬───────────────┬──────────────────────────────┐
│ Query Type                  │ Best Index    │ Why                          │
├─────────────────────────────┼───────────────┼──────────────────────────────┤
│ Everything within radius R  │ Geohash       │ Radius → cell → 9-cell ring  │
│ Nearest K, no radius        │ Quadtree      │ Tree adapts to density       │
│ Shape contains/intersects?  │ R-tree        │ MBRs handle polygons         │
│ Millions of moving points   │ Geohash / H3  │ Single-value update          │
│ Ring-based analytics        │ H3            │ Uniform hexagonal neighbours │
└─────────────────────────────┴───────────────┴──────────────────────────────┘
```

---

## Cross-Cutting Concepts (Reusable Across All System Design)

### Buffer Pool

```
   ┌──────────────────────────────────────────┐
   │           Database Server                 │
   │                                           │
   │  ┌─────────────────────────────────────┐ │
   │  │       Buffer Pool (RAM)              │ │
   │  │                                      │ │
   │  │  ┌────────────┐  ┌───────────────┐  │ │
   │  │  │ geo-index   │  │ business rows │  │ │
   │  │  │ pages (4GB) │  │ (hot pages)   │  │ │  ← Queries served HERE
   │  │  └────────────┘  └───────────────┘  │ │     (from RAM)
   │  │                                      │ │
   │  └─────────────────────────────────────┘ │
   │              ↑ loaded once                │
   │  ┌─────────────────────────────────────┐ │
   │  │        Disk (durable copy)           │ │  ← Data STORED here
   │  │  Same data, but only touched on      │ │     (for durability)
   │  │  first load or if evicted from pool  │ │
   │  └─────────────────────────────────────┘ │
   └──────────────────────────────────────────┘
   
   If dataset fits in buffer pool → DB already serves from RAM.
   An external cache (Redis) just replaces one memory read with another.
   → Cache adds little when data is small.
```

### Stateless vs Stateful

```
   STATELESS (LBS, Business Service):
   ┌─────────┐   ┌─────────┐   ┌─────────┐
   │ LBS #1  │   │ LBS #2  │   │ LBS #3  │   Each box is identical.
   │ (empty) │   │ (empty) │   │ (empty) │   No memory between requests.
   └────┬────┘   └────┬────┘   └────┬────┘   LB routes freely.
        │              │              │        Box dies? No data lost.
        └──────────────┼──────────────┘        Clone to scale.
                       ↓
                   [Database]  ← all truth lives here
   
   
   STATEFUL (e.g., quadtree server, WebSocket server):
   ┌──────────────┐   ┌──────────────┐
   │ Server #1    │   │ Server #2    │   Each box holds UNIQUE state.
   │ ┌──────────┐ │   │ ┌──────────┐ │   Can't freely reroute.
   │ │ quadtree │ │   │ │ quadtree │ │   Clone = rebuild (minutes).
   │ │ (1.7 GB) │ │   │ │ (1.7 GB) │ │   Box dies = state lost.
   │ └──────────┘ │   │ └──────────┘ │
   └──────────────┘   └──────────────┘
```

### Write-Ahead Log (WAL) and Replication

```
   Client                Primary                    Replica
     │                      │                          │
     │── INSERT ──────────→│                          │
     │                      │── write to WAL ──→ disk │
     │                      │── apply to table        │
     │                      │                          │
     │←── 200 OK ──────────│                          │
     │                      │                          │
     │                      │── stream WAL entry ────→│
     │                      │                          │── replay entry
     │                      │                          │   (now visible
     │                      │                          │    to reads)
     │                      │                          │
     
   • WAL = sequential append-only log of every change.
   • Replication = streaming this log to replicas.
   • Built into the database engine. No external Kafka needed.
   • Lag is typically sub-second.
```

### Read-Modify-Write (The Contention Pattern)

```
   DANGEROUS (Option A — shared row):
   
   Owner A                  DB Row                    Owner B
     │                    [101, 203]                    │
     │── READ ──────────→ [101, 203]                    │
     │                                   ←── READ ─────│
     │                    [101, 203]                    │
     │── WRITE [101,203,500] ──→                       │
     │                    [101,203,500]                 │
     │                                   ── WRITE ────→│
     │                    [101,203,600]  ← 500 LOST!   │
     │                                                  │
   
   SAFE (Option B — independent rows):
   
   Owner A                  DB                        Owner B
     │                                                  │
     │── INSERT (9q8zn, 500) ──→  new row              │
     │                            ← INSERT (9q8zn, 600)│
     │                               new row            │
     │                                                  │
     Both rows exist. No conflict. No lock needed.
```

### Replicas vs Sharding

```
   REPLICAS (solve READ VOLUME):
   ┌─────────┐
   │ Primary │──WAL──→ ┌──────────┐  Each replica has the
   │ (write) │──WAL──→ │ Replica 1│  COMPLETE dataset.
   │         │──WAL──→ │ Replica 2│  Fan reads across them.
   └─────────┘         │ Replica 3│  
                       └──────────┘  Use when: data is small,
                                     reads are many.
   
   SHARDING (solve DATA SIZE):
   ┌──────────┐  ┌──────────┐  ┌──────────┐
   │ Shard A  │  │ Shard B  │  │ Shard C  │  Each shard has a
   │ data 0-F │  │ data G-P │  │ data Q-Z │  SUBSET of the data.
   └──────────┘  └──────────┘  └──────────┘  
                                              Use when: data too big
   Query spanning shards → SCATTER-GATHER     for one machine.
   (fan out, wait for slowest, merge).        Adds complexity.
   
   Don't shard when replicas suffice!
```

### The Candidate-Set Pattern

```
   ┌──────────────┐     ┌──────────────┐     ┌──────────────┐
   │  All 200M     │     │  ~500         │     │  Top 20       │
   │  businesses   │ ──→ │  candidates   │ ──→ │  results      │
   │  in the DB    │     │  (from 9-cell │     │  (sorted by   │
   │               │     │   index scan) │     │   distance)   │
   └──────────────┘     └──────────────┘     └──────────────┘
         ↑                      ↑                      ↑
    "check every row"     SPATIAL INDEX          POST-FILTER
    (too expensive)       (cheap, coarse)       (exact distance
                                                 on small set)
   
   The index's ONLY job: shrink "check every row" → "check a handful."
   The post-filter's job: exact computation on that handful.
   THIS PATTERN APPLIES TO EVERY SPATIAL INDEX — geohash, quadtree,
   R-tree, H3. The index generates candidates; you always finish
   with exact math.
```
