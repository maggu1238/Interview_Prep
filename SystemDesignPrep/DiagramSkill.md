---
name: system-design-hld-diagram
description: >
  Generate polished, interview-grade system design HLD diagrams as standalone
  dark-theme HTML/SVG files. Use this skill whenever the user asks for a
  system design diagram, HLD, architecture diagram, or says things like
  "draw the architecture", "generate the HLD", "make me a diagram",
  "update the diagram", "redraw with the changes", or any time a system
  design coaching or practice session reaches a diagram checkpoint. Also
  trigger when the user asks to fix, improve, or redo an existing system
  design diagram — including requests like "make it left-to-right",
  "use proper shapes", "add more detail", or "use standard notation".
  This skill uses standard system design visual conventions: cylinders for
  databases, diamonds for caches, rectangles for services, hexagons for
  load balancers, dashed rectangles for background jobs, and proper
  directional arrows with color-coded flow paths.
---

# System Design HLD Diagram Generator

Generate interview-grade, left-to-right system design architecture diagrams
as standalone dark-theme HTML files containing inline SVG. These diagrams
follow standard system design visual conventions and are designed to be
readable, information-dense, and presentation-ready.

---

## WHEN TO USE

- Any system design session reaching a diagram checkpoint (HLD, scalability, etc.)
- User asks for a new diagram, updated diagram, or improved diagram
- User asks to redraw an existing diagram with different layout or conventions
- End-of-session deliverable (the "final HLD" artifact)

---

## OUTPUT FORMAT

- **File type:** `.html` with inline `<svg>` — NOT `.svg` standalone (HTML wrapper
  enables dark background, responsive viewing, and title/subtitle)
- **Save to:** `/mnt/user-data/outputs/{system_name}_hld.html`
- **Always call `present_files`** after creating the file

---

## LAYOUT RULES

### Direction: Left-to-Right (LTR)

The diagram flows **left → right** through columns. This matches how
engineers sketch on whiteboards and how interviewers expect to see it.

Typical column order:
```
Col 1          Col 2          Col 3              Col 4            Col 5
Client  →  Gateway/LB  →  Services  →  Cache / Queue  →  Databases
                           (App Layer)   (Middleware)      (Storage)
```

If the system has background workers, place them **below** the main flow
(same horizontal span as the services and middleware they interact with).

### Spacing

- **Horizontal gap between columns:** 60–80px minimum
- **Vertical gap between components in same column:** 20–30px
- **SVG canvas:** size to content, typically 1600–1850px wide, 900–1200px tall
- **Bottom panel** (optimizations, decisions, evolution): full-width strip below the main diagram

### Arrows

- **One-directional only** — every arrow has exactly one arrowhead via `<marker>`
- **No crossing arrows** — route around components, use elbowed paths (L-shaped lines)
  when going around. Never draw a straight line through another component.
- **Color-coded by flow type** (see Colors section)
- **Labeled** with short italic text near the arrow explaining what flows through it
  (e.g., "W2: INSERT events", "R3: BF.EXISTS", "reconcile + rebuild")

---

## SHAPE CONVENTIONS

Use standard system design interview shapes. Each component type has a
distinct visual shape so the diagram is readable at a glance.

### 1. Services / Servers → **Rectangle** (rounded corners)
```svg
<rect x="X" y="Y" width="W" height="H" rx="6" fill="{bg}" stroke="{color}" stroke-width="2"/>
```
Add 3 short horizontal lines in the top-left corner as a "server rack" icon:
```svg
<line x1="X+10" y1="Y+15" x2="X+30" y2="Y+15" stroke="{color}" stroke-width="1.5" opacity="0.5"/>
<line x1="X+10" y1="Y+20" x2="X+30" y2="Y+20" stroke="{color}" stroke-width="1.5" opacity="0.5"/>
<line x1="X+10" y1="Y+25" x2="X+30" y2="Y+25" stroke="{color}" stroke-width="1.5" opacity="0.5"/>
```
**Used for:** API services, ingestion services, query services, workers (non-background)

### 2. Databases → **Cylinder**
```svg
<g transform="translate(X, Y)">
  <!-- body -->
  <rect x="0" y="15" width="W" height="H" fill="{bg}" stroke="{color}" stroke-width="2"/>
  <!-- top ellipse -->
  <ellipse cx="{W/2}" cy="15" rx="{W/2}" ry="15" fill="{bg}" stroke="{color}" stroke-width="2"/>
  <!-- bottom arc -->
  <path d="M 0,{H+15} A {W/2},15 0 0,0 {W},{H+15}" fill="none" stroke="{color}" stroke-width="2"/>
</g>
```
**Used for:** PostgreSQL, MySQL, DynamoDB, Cassandra, any persistent storage

### 3. Cache / In-Memory Store → **Diamond (Rhombus)**
```svg
<polygon points="{cx},{cy-H/2} {cx+W/2},{cy} {cx},{cy+H/2} {cx-W/2},{cy}"
         fill="{bg}" stroke="{color}" stroke-width="2"/>
```
Diamonds are wider than tall (W > H) for text readability.
**Used for:** Redis (sorted sets, counters, Bloom filters), Memcached, any cache layer.
If the Redis layer has multiple logical roles (sorted set, counters, Bloom),
draw **separate diamonds** for each with their own detail box.

### 4. Message Queue / Pub-Sub → **Parallelogram**
```svg
<polygon points="{x+20},{y} {x+W},{y} {x+W-20},{y+H} {x},{y+H}"
         fill="{bg}" stroke="{color}" stroke-width="2"/>
```
**Used for:** Kafka, RabbitMQ, SQS, Redis Pub/Sub (when used as a queue)

### 5. Load Balancer / API Gateway → **Hexagon**
```svg
<polygon points="{cx},{y} {cx+W/2},{y+H*0.3} {cx+W/2},{y+H*0.7} {cx},{y+H} {cx-W/2},{y+H*0.7} {cx-W/2},{y+H*0.3}"
         fill="{bg}" stroke="{color}" stroke-width="2"/>
```
**Used for:** API Gateway, Load Balancer, reverse proxy, CDN entry point

### 6. Background Jobs / Cron → **Dashed-border Rectangle**
```svg
<rect x="X" y="Y" width="W" height="H" rx="6"
      fill="{bg}" stroke="{color}" stroke-width="1.5" stroke-dasharray="6,3"/>
```
Add a gear icon (circle with inner dot):
```svg
<circle cx="X+20" cy="Y+18" r="8" fill="none" stroke="{color}" stroke-width="1.5"/>
<circle cx="X+20" cy="Y+18" r="3" fill="{color}"/>
```
**Used for:** Cron jobs, scheduled workers, reconciliation jobs, cleanup tasks

### 7. Client / User → **Rectangle with monitor shape**
```svg
<!-- screen -->
<rect x="X" y="Y" width="W" height="H" rx="6" fill="{bg}" stroke="{color}" stroke-width="2"/>
<!-- stand -->
<rect x="{cx-15}" y="{Y+H}" width="30" height="12" rx="2" fill="{color}" opacity="0.4"/>
<!-- base -->
<rect x="{cx-25}" y="{Y+H+12}" width="50" height="4" rx="2" fill="{color}" opacity="0.3"/>
```
**Used for:** Web app, mobile client, any user-facing entry point

### 8. Removed / Deprecated Component → **Dashed, Low-Opacity Rectangle**
```svg
<rect x="X" y="Y" width="W" height="H" rx="4"
      fill="#1a1012" stroke="#ef5350" stroke-width="1" stroke-dasharray="4,3" opacity="0.4"/>
```
With strikethrough text. **Used for:** showing what was removed in the design evolution.

---

## COLOR SCHEME

### Background & Base
```
Body background:    #0d1117
Component bg:       varies by type (see below)
Text primary:       #fff (titles), #c9d1d9 (content), #8b949e (secondary)
Text muted:         #6a737d
Borders/separators: #30363d
```

### Component Colors (stroke + accent)
| Component Type       | Stroke/Accent | Background Fill |
|---------------------|---------------|-----------------|
| Client              | #2196F3       | #131d2b         |
| Gateway / LB        | #FF9800       | #1f1a10         |
| Write Service       | #4CAF50       | #131f13         |
| Read Service        | #1976D2       | #0f1525         |
| Cache (Redis)       | #F9A825       | #1f1f10         |
| Bloom Filter        | #d81b60       | #1f1018         |
| Message Queue       | #00ACC1       | #0f1a1f         |
| Database            | #8E24AA       | #1a1020         |
| Background Job      | #ab47bc       | #150f20         |
| Removed component   | #ef5350       | #1a1012         |
| Performance metric  | #81c784       | —               |
| Warning / fallback  | #f0883e / #FF9800 | —           |

### Arrow Colors (flow paths)
| Flow Type    | Color   | Marker ID |
|-------------|---------|-----------|
| Write path  | #4CAF50 | aG        |
| Read path   | #42a5f5 | aB        |
| Background  | #ab47bc | aP        |
| Fallback    | #FF9800 | aO (dashed line, stroke-dasharray="5,3") |
| Neutral     | #666    | aGray     |

Always define arrow markers in `<defs>`:
```svg
<defs>
  <marker id="aG" markerWidth="10" markerHeight="7" refX="10" refY="3.5" orient="auto">
    <polygon points="0,0 10,3.5 0,7" fill="#4CAF50"/>
  </marker>
  <!-- repeat for aB, aP, aO, aGray with respective colors -->
</defs>
```

---

## REQUIRED SECTIONS IN EVERY DIAGRAM

### 1. Title Bar (top center)
```
System Name — Final Architecture (version)
subtitle: key metrics (DAU, QPS, latency target, freshness, memory footprint)
```

### 2. Legend (below title)
Show all flow types (colored lines) AND shape types (miniature shape + label).

### 3. Main Flow (left → right)
The core architecture with all components, arrows, and labels.

### 4. Detail Boxes
For each component that has important internals (data structures, specific
Redis keys, table schemas, indexes), place a **detail box** adjacent to the
shape — connected by a thin line. These are small rectangles with
`fill="#161b22" stroke="#30363d"`:
```svg
<rect x="X" y="Y" width="W" height="H" rx="4" fill="#161b22" stroke="#30363d" stroke-width="0.5"/>
```
Detail boxes contain:
- Specific key patterns (e.g., `topk_live:{window}`, `user_bf:{userId}`)
- Size/memory calculations
- Index definitions
- Algorithmic complexity notes
- Partitioning strategy

### 5. Bottom Panel (full-width strip)
Contains **all** of the following that apply to the system:

- **Tool-selection / decision rationale** — why a particular technology was
  chosen or rejected (e.g., "Why no Kafka" with the three-question ladder)
- **Numbered optimization list** — every optimization applied during the
  design, one line each, with the key number (e.g., "6.4× reduction")
- **Design evolution strip** — V1 → V2 → ... → final version, one line each,
  color-coded from red (naive) to green (final)

---

## TEXT CONVENTIONS

### Font Sizes
| Element | Size |
|---------|------|
| Main title | 16–17px, bold |
| Subtitle | 10px, fill #555 |
| Component title | 10–12px, bold, white |
| Component label (tag) | 8px, bold, uppercase, white on colored pill |
| Content text | 8–9px |
| Detail/muted text | 7–8px, fill #6a737d |
| Arrow labels | 7–8px, italic |
| Performance metrics | 8px, fill #81c784, bold |
| Warning text | 8px, fill #f0883e |

### Code in Diagrams
Use `<text>` with monospace-like appearance. Prefix Redis commands with the
command name (e.g., "ZINCRBY topk_live:7d 1 {pageId}"). Prefix SQL with
the operation (e.g., "INSERT → page_view_events").

---

## STEP-BY-STEP GENERATION PROCESS

When asked to generate a diagram:

1. **Inventory all components** from the design discussion:
   - Services (write path, read path, any others)
   - Databases (list each table/collection)
   - Caches (list each logical Redis structure)
   - Queues (if any)
   - Background jobs (list each)
   - Client entry points

2. **Map to shape types** using the conventions above.

3. **Assign to columns** (left → right). Components that interact should be
   in adjacent columns. If two services both talk to the same Redis, they
   go in the same column (stacked vertically).

4. **Route arrows** — write path in green, read path in blue, background in
   purple. Ensure no crossings. Use elbowed paths for non-adjacent columns.

5. **Add detail boxes** for every component that has specific keys, schemas,
   indexes, memory calculations, or algorithmic notes from the discussion.

6. **Add the bottom panel** with decisions, optimizations, and evolution.

7. **Size the SVG canvas** to fit all content with 20px padding on all sides.

8. **Write as HTML** with the dark body background, save, and present.

---

## CHECKLIST BEFORE PRESENTING

- [ ] All components from the discussion are represented
- [ ] Each component uses the correct shape (cylinder for DB, diamond for cache, etc.)
- [ ] Arrows are one-directional with markers
- [ ] No arrows cross other arrows or components
- [ ] Write/Read/Background paths are color-coded
- [ ] Every arrow has a label
- [ ] Detail boxes show key patterns, memory sizes, indexes
- [ ] Legend includes both flow types AND shape types
- [ ] Title bar has system name + key metrics
- [ ] Bottom panel has decisions + optimizations + evolution
- [ ] Performance metrics (latency, QPS, memory) appear in green (#81c784)
- [ ] Fallback/degraded paths shown as dashed orange lines
- [ ] File saved to `/mnt/user-data/outputs/` and `present_files` called
