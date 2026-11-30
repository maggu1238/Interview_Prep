import { useState, useMemo, useCallback } from "react";

const SYSTEMS = {
  // === SOCIAL PLATFORM CHAIN ===
  feed: { name: "News Feed / Timeline", area: 4, chain: "social", status: "pending",
    desc: "Fan-out on write vs read, timeline assembly, ranking",
    patterns: ["fan-out", "caching", "cdn", "precompute"],
    connections: ["chat", "notifications", "ads", "instagram"] },
  instagram: { name: "Instagram", area: 4, chain: "social", status: "pending",
    desc: "Photo feed, stories, CDN-heavy media delivery",
    patterns: ["cdn", "blob-storage", "fan-out", "caching"],
    connections: ["feed", "notifications", "youtube"] },
  chat: { name: "WhatsApp / Chat", area: 5, chain: "social", status: "done",
    desc: "WebSocket + Redis Pub/Sub, Inbox table, guaranteed delivery, presigned URLs",
    patterns: ["websocket", "redis-pubsub", "cassandra", "guaranteed-delivery", "presigned-url"],
    connections: ["feed", "live_comments", "notifications", "nearby_friends"] },
  live_comments: { name: "FB Live Comments", area: 5, chain: "social", status: "pending",
    desc: "High fan-out broadcast, batching, channel-per-stream",
    patterns: ["websocket", "redis-pubsub", "fan-out", "batching"],
    connections: ["chat", "leaderboard", "youtube"] },
  notifications: { name: "Notification System", area: 3, chain: "social", status: "done",
    desc: "Priority lanes, vendor abstraction, rate limiting, templates",
    patterns: ["queue-priority", "rate-limiting", "template-engine", "vendor-abstraction"],
    connections: ["feed", "chat", "ticketmaster", "payments", "email"] },
  email: { name: "Distributed Email", area: 3, chain: "social", status: "pending",
    desc: "SMTP relay, deliverability, bounce handling, attachments",
    patterns: ["queue-priority", "blob-storage", "rate-limiting"],
    connections: ["notifications", "web_crawler"] },

  // === CONTENT / MEDIA CHAIN ===
  youtube: { name: "YouTube (Streaming)", area: 6, chain: "content", status: "pending",
    desc: "Video upload, transcoding, adaptive bitrate, CDN",
    patterns: ["blob-storage", "cdn", "job-scheduler", "presigned-url"],
    connections: ["youtube_topk", "instagram", "live_comments"] },
  youtube_topk: { name: "YouTube Top-K", area: 7, chain: "content", status: "done",
    desc: "Approximate counting (Count-Min Sketch), Flink streaming, scatter-gather",
    patterns: ["stream-processing", "approximate-ds", "precompute", "scatter-gather"],
    connections: ["youtube", "leaderboard", "ad_click", "metrics"] },
  leaderboard: { name: "Gaming Leaderboard", area: 7, chain: "content", status: "done",
    desc: "Redis ZSET, write-unrecoverable-first, real-time rank",
    patterns: ["redis-sorted-set", "write-durable-first", "precompute"],
    connections: ["youtube_topk", "leetcode", "ebay"] },
  leetcode: { name: "LeetCode", area: 7, chain: "content", status: "done",
    desc: "Per-contest leaderboard, exception tracking, penalty scoring",
    patterns: ["redis-sorted-set", "job-scheduler"],
    connections: ["leaderboard"] },

  // === SEARCH / DISCOVERY CHAIN ===
  search: { name: "FB Post Search", area: 16, chain: "search", status: "pending",
    desc: "Elasticsearch, inverted index, CDC sync, ranking",
    patterns: ["elasticsearch", "cdc", "inverted-index"],
    connections: ["feed", "web_crawler", "autocomplete"] },
  autocomplete: { name: "Search Autocomplete", area: 16, chain: "search", status: "pending",
    desc: "Trie, prefix matching, frequency ranking",
    patterns: ["trie", "precompute", "caching"],
    connections: ["search"] },
  web_crawler: { name: "Web Crawler", area: 2, chain: "search", status: "done",
    desc: "Politeness (Redis Lua), bloom filter dedup, frontier queue, priority topics",
    patterns: ["bloom-filter", "redis-lua", "cassandra", "queue-priority", "content-hash"],
    connections: ["search", "news_aggregator", "price_tracker"] },
  news_aggregator: { name: "Google News", area: 2, chain: "search", status: "pending",
    desc: "Aggressive freshness, cross-source near-dup clustering, ranking",
    patterns: ["bloom-filter", "elasticsearch", "cdc", "near-dup"],
    connections: ["web_crawler", "feed"] },
  price_tracker: { name: "CamelCamelCamel", area: 2, chain: "search", status: "pending",
    desc: "Change detection, price time-series, threshold alerting, bounded frontier",
    patterns: ["time-series", "cdc", "notifications-trigger"],
    connections: ["web_crawler", "metrics", "notifications"] },

  // === ANALYTICS / METRICS CHAIN ===
  ad_click: { name: "Ad Click Aggregation", area: 10, chain: "analytics", status: "done",
    desc: "Flink streaming windows, exactly-once, watermarks, late data",
    patterns: ["stream-processing", "kafka", "exactly-once", "watermark"],
    connections: ["metrics", "youtube_topk", "feed"] },
  metrics: { name: "Metrics / Datadog", area: 9, chain: "analytics", status: "done",
    desc: "Time-series DB, downsampling, alerting, push vs pull ingestion",
    patterns: ["time-series", "kafka", "downsampling", "alerting"],
    connections: ["ad_click", "price_tracker", "notifications"] },

  // === LOCATION / PROXIMITY CHAIN ===
  yelp: { name: "Yelp / Proximity", area: 18, chain: "location", status: "done",
    desc: "Geohash + 3×3, static points, buffer pool, business-logic filters for density",
    patterns: ["geohash", "postgres-replica", "buffer-pool", "caching"],
    connections: ["tinder", "uber", "nearby_friends", "google_maps"] },
  tinder: { name: "Tinder", area: 18, chain: "location", status: "done",
    desc: "Swipe consistency, bloom filter re-show prevention, feed generation, geohash for moving users",
    patterns: ["geohash", "bloom-filter", "redis-lua", "cassandra"],
    connections: ["yelp", "nearby_friends", "feed"] },
  nearby_friends: { name: "Nearby Friends", area: 18, chain: "location", status: "next",
    desc: "Moving points, frequent location updates, pub/sub for proximity events",
    patterns: ["geohash", "redis-pubsub", "websocket"],
    connections: ["yelp", "tinder", "uber", "chat"] },
  uber: { name: "Uber", area: 19, chain: "location", status: "next",
    desc: "Driver matching, ETA, surge pricing, trip state machine",
    patterns: ["geohash", "quadtree", "state-machine", "queue-priority"],
    connections: ["yelp", "nearby_friends", "google_maps", "payments"] },
  google_maps: { name: "Google Maps", area: 19, chain: "location", status: "pending",
    desc: "Graph routing, Dijkstra/A*, tile rendering, ETA prediction",
    patterns: ["graph-routing", "tile-rendering", "precompute"],
    connections: ["uber", "yelp", "strava"] },
  strava: { name: "Strava", area: 18, chain: "location", status: "pending",
    desc: "GPS trace storage, segment matching, activity feed, leaderboard",
    patterns: ["time-series", "geohash", "blob-storage"],
    connections: ["google_maps", "leaderboard", "feed"] },

  // === COMMERCE / BOOKING CHAIN ===
  hotel: { name: "Hotel Reservation", area: 13, chain: "commerce", status: "done",
    desc: "CHECK constraint (near-zero contention), shard by hotel_id, CDC cache sync",
    patterns: ["check-constraint", "occ", "cdc", "shard-by-entity"],
    connections: ["ticketmaster", "payments", "flash_sale"] },
  ticketmaster: { name: "Ticketmaster", area: 13, chain: "commerce", status: "done",
    desc: "Redis pessimistic lock, virtual queue (ZSET), SSE push, Stripe webhook",
    patterns: ["pessimistic-lock", "redis-sorted-set", "sse", "state-machine", "stripe-webhook"],
    connections: ["hotel", "flash_sale", "payments", "ebay"] },
  flash_sale: { name: "Flash Sale", area: 13, chain: "commerce", status: "pending",
    desc: "Extreme contention, demand shaping, SQS delayed expiry",
    patterns: ["pessimistic-lock", "queue-priority", "rate-limiting"],
    connections: ["ticketmaster", "hotel"] },

  // === PAYMENTS CHAIN ===
  payments: { name: "Payment System (Stripe)", area: 11, chain: "payments", status: "done",
    desc: "PSP architecture, HMAC auth, idempotency, reconciliation, card network interface",
    patterns: ["idempotency", "state-machine", "reconciliation", "cdc", "kafka", "exactly-once"],
    connections: ["wallet", "ticketmaster", "hotel", "uber", "ebay"] },
  wallet: { name: "Digital Wallet", area: 11, chain: "payments", status: "done",
    desc: "Event-sourced ledger, distributed transactions (2PC/TC/C), 1M TPS, shard by account",
    patterns: ["event-sourcing", "distributed-txn", "shard-by-entity", "exactly-once"],
    connections: ["payments", "robinhood"] },

  // === TRADING CHAIN ===
  ebay: { name: "eBay Auction", area: 12, chain: "trading", status: "done",
    desc: "OCC on maxBidPrice, SSE + Redis Pub/Sub for live bids, Kafka durability",
    patterns: ["occ", "sse", "redis-pubsub", "kafka", "write-durable-first"],
    connections: ["robinhood", "ticketmaster", "leaderboard", "payments"] },
  robinhood: { name: "Robinhood", area: 12, chain: "trading", status: "done",
    desc: "Broker → exchange, sync gateway (<200ms), order state machine, portfolio view",
    patterns: ["state-machine", "sync-dispatch", "kafka", "cdc"],
    connections: ["ebay", "stock_exchange", "wallet", "payments"] },
  stock_exchange: { name: "Stock Exchange", area: 12, chain: "trading", status: "open",
    desc: "Matching engine, single-server mmap, event sourcing, Raft failover, microsecond latency",
    patterns: ["event-sourcing", "single-server", "raft", "mmap"],
    connections: ["robinhood", "ebay"] },

  // === INFRA / OTHER ===
  rate_limiter: { name: "Rate Limiter", area: 1, chain: "infra", status: "pending",
    desc: "Token bucket, sliding window, distributed counting",
    patterns: ["redis-lua", "rate-limiting"],
    connections: ["notifications", "web_crawler"] },
  job_scheduler: { name: "Job Scheduler / Airflow", area: 21, chain: "infra", status: "pending",
    desc: "DAG execution, task queues, retries, cron + queue separation",
    patterns: ["job-scheduler", "queue-priority", "state-machine"],
    connections: ["web_crawler", "youtube", "metrics"] },
  google_docs: { name: "Google Docs", area: 8, chain: "infra", status: "pending",
    desc: "OT/CRDT, real-time collaboration, conflict resolution",
    patterns: ["crdt", "websocket", "event-sourcing"],
    connections: ["chat"] },
  chatgpt: { name: "ChatGPT / LLM Serving", area: 20, chain: "infra", status: "pending",
    desc: "Token streaming, GPU scheduling, RAG pipeline, vector DB",
    patterns: ["sse", "job-scheduler", "vector-db"],
    connections: ["search"] },
};

const CHAINS = {
  social:    { name: "Social Platform",   color: "#6366f1", bg: "#eef2ff", order: ["feed","instagram","chat","live_comments","notifications","email"] },
  content:   { name: "Content / Media",   color: "#ec4899", bg: "#fdf2f8", order: ["youtube","youtube_topk","leaderboard","leetcode"] },
  search:    { name: "Search / Discovery", color: "#14b8a6", bg: "#f0fdfa", order: ["search","autocomplete","web_crawler","news_aggregator","price_tracker"] },
  analytics: { name: "Analytics / Metrics", color: "#f59e0b", bg: "#fffbeb", order: ["ad_click","metrics"] },
  location:  { name: "Location / Geo",    color: "#22c55e", bg: "#f0fdf4", order: ["yelp","tinder","nearby_friends","uber","google_maps","strava"] },
  commerce:  { name: "Booking / Commerce", color: "#ef4444", bg: "#fef2f2", order: ["hotel","ticketmaster","flash_sale"] },
  payments:  { name: "Payments",           color: "#8b5cf6", bg: "#f5f3ff", order: ["payments","wallet"] },
  trading:   { name: "Trading / Exchange", color: "#f97316", bg: "#fff7ed", order: ["ebay","robinhood","stock_exchange"] },
  infra:     { name: "Infrastructure",     color: "#64748b", bg: "#f8fafc", order: ["rate_limiter","job_scheduler","google_docs","chatgpt"] },
};

const PATTERNS = {
  "geohash":          { name: "Geohash / Spatial Index", cat: "data-structure" },
  "bloom-filter":     { name: "Bloom Filter", cat: "data-structure" },
  "redis-sorted-set": { name: "Redis ZSET", cat: "data-structure" },
  "approximate-ds":   { name: "Count-Min Sketch / HLL", cat: "data-structure" },
  "trie":             { name: "Trie", cat: "data-structure" },
  "inverted-index":   { name: "Inverted Index", cat: "data-structure" },
  "kafka":            { name: "Kafka", cat: "messaging" },
  "redis-pubsub":     { name: "Redis Pub/Sub", cat: "messaging" },
  "queue-priority":   { name: "Priority Queues", cat: "messaging" },
  "stream-processing":{ name: "Flink / Stream Processing", cat: "messaging" },
  "websocket":        { name: "WebSocket", cat: "real-time" },
  "sse":              { name: "SSE (Server-Sent Events)", cat: "real-time" },
  "occ":              { name: "Optimistic Concurrency", cat: "contention" },
  "pessimistic-lock": { name: "Pessimistic Lock (Redis)", cat: "contention" },
  "check-constraint": { name: "CHECK Constraint", cat: "contention" },
  "distributed-txn":  { name: "2PC / TC/C / Saga", cat: "contention" },
  "cdc":              { name: "Change Data Capture", cat: "pattern" },
  "idempotency":      { name: "Idempotency Keys", cat: "pattern" },
  "exactly-once":     { name: "Exactly-Once Semantics", cat: "pattern" },
  "state-machine":    { name: "State Machine", cat: "pattern" },
  "event-sourcing":   { name: "Event Sourcing", cat: "pattern" },
  "write-durable-first":{ name: "Write Unrecoverable First", cat: "pattern" },
  "reconciliation":   { name: "Reconciliation", cat: "pattern" },
  "fan-out":          { name: "Fan-Out (Write/Read)", cat: "pattern" },
  "precompute":       { name: "Precompute / Materialize", cat: "pattern" },
  "shard-by-entity":  { name: "Shard by Entity Key", cat: "scaling" },
  "scatter-gather":   { name: "Scatter-Gather", cat: "scaling" },
  "caching":          { name: "Cache (Redis / CDN)", cat: "scaling" },
  "cdn":              { name: "CDN Edge Caching", cat: "scaling" },
  "postgres-replica": { name: "Postgres Read Replicas", cat: "scaling" },
  "buffer-pool":      { name: "Buffer Pool (RAM ≈ Disk)", cat: "scaling" },
  "downsampling":     { name: "Downsampling / Rollup", cat: "scaling" },
  "cassandra":        { name: "Cassandra / DynamoDB", cat: "storage" },
  "elasticsearch":    { name: "Elasticsearch", cat: "storage" },
  "time-series":      { name: "Time-Series DB", cat: "storage" },
  "blob-storage":     { name: "S3 / Blob Storage", cat: "storage" },
  "redis-lua":        { name: "Redis Lua Atomicity", cat: "tool" },
  "presigned-url":    { name: "Presigned URLs", cat: "tool" },
  "content-hash":     { name: "Content-Hash Addressing", cat: "tool" },
  "rate-limiting":    { name: "Rate Limiting", cat: "tool" },
  "stripe-webhook":   { name: "Stripe Webhook Pattern", cat: "tool" },
  "guaranteed-delivery":{ name: "Guaranteed Delivery", cat: "pattern" },
  "batching":         { name: "Batching / Buffering", cat: "pattern" },
  "sync-dispatch":    { name: "Sync Dispatch (<200ms)", cat: "pattern" },
  "job-scheduler":    { name: "Job Scheduler / Cron", cat: "tool" },
};

const PRODUCT_SCENARIOS = [
  { name: "Ticket Purchase E2E",
    desc: "User searches → selects seat → virtual queue → payment → confirmation",
    path: ["yelp","ticketmaster","payments","wallet","notifications"],
    color: "#ef4444" },
  { name: "Social Platform Stack",
    desc: "Post created → fan-out to feed → notifications → ads shown → clicks aggregated → metrics",
    path: ["feed","notifications","ad_click","metrics"],
    color: "#6366f1" },
  { name: "Ride-Hailing E2E",
    desc: "Request ride → find nearby drivers → match → track trip → pay",
    path: ["uber","nearby_friends","yelp","payments","notifications"],
    color: "#22c55e" },
  { name: "Trading Pipeline",
    desc: "Place order → broker routes → exchange matches → settlement → portfolio update",
    path: ["robinhood","stock_exchange","payments","wallet"],
    color: "#f97316" },
  { name: "Content Platform",
    desc: "Upload video → transcode → stream → count views → leaderboard → ads",
    path: ["youtube","youtube_topk","leaderboard","ad_click","metrics"],
    color: "#ec4899" },
  { name: "Discovery Pipeline",
    desc: "Crawl web → index → search → autocomplete → feed ranking",
    path: ["web_crawler","news_aggregator","search","autocomplete","feed"],
    color: "#14b8a6" },
];

const STATUS_ICON = { done: "✓", open: "◐", next: "→", pending: "○" };
const STATUS_LABEL = { done: "Completed", open: "In Progress", next: "Up Next", pending: "Not Started" };

const PAT_CAT_COLORS = {
  "data-structure": "#7c3aed",
  "messaging":      "#0891b2",
  "real-time":      "#16a34a",
  "contention":     "#dc2626",
  "pattern":        "#2563eb",
  "scaling":        "#ca8a04",
  "storage":        "#9333ea",
  "tool":           "#64748b",
};

export default function MindMap() {
  const [selected, setSelected] = useState(null);
  const [view, setView] = useState("map"); // map | patterns | scenarios
  const [filterChain, setFilterChain] = useState(null);
  const [hoveredScenario, setHoveredScenario] = useState(null);

  const selectedSys = selected ? SYSTEMS[selected] : null;
  const selectedChain = selected ? CHAINS[SYSTEMS[selected].chain] : null;

  const connectedNodes = useMemo(() => {
    if (!selected) return new Set();
    return new Set(SYSTEMS[selected].connections || []);
  }, [selected]);

  const scenarioHighlight = useMemo(() => {
    if (hoveredScenario === null) return new Set();
    return new Set(PRODUCT_SCENARIOS[hoveredScenario].path);
  }, [hoveredScenario]);

  const patternSystems = useMemo(() => {
    const map = {};
    Object.entries(SYSTEMS).forEach(([id, sys]) => {
      (sys.patterns || []).forEach(p => {
        if (!map[p]) map[p] = [];
        map[p].push(id);
      });
    });
    return map;
  }, []);

  const handleSelect = useCallback((id) => {
    setSelected(prev => prev === id ? null : id);
  }, []);

  const chainsToShow = filterChain
    ? { [filterChain]: CHAINS[filterChain] }
    : CHAINS;

  return (
    <div style={{ fontFamily: "'Inter', system-ui, -apple-system, sans-serif", maxWidth: 1100, margin: "0 auto", padding: "24px 16px", color: "#1e293b", lineHeight: 1.5 }}>
      <header style={{ marginBottom: 28 }}>
        <h1 style={{ fontSize: 26, fontWeight: 700, margin: 0, letterSpacing: "-0.02em" }}>
          System Design Mind Map
        </h1>
        <p style={{ color: "#64748b", fontSize: 14, margin: "6px 0 0" }}>
          Click any system to see its connections, patterns, and product chains. Traverse from any starting point.
        </p>
      </header>

      {/* Tab bar */}
      <div style={{ display: "flex", gap: 2, marginBottom: 20, borderBottom: "2px solid #e2e8f0", paddingBottom: 0 }}>
        {[["map","System Map"], ["scenarios","Product Chains"], ["patterns","Pattern Bridges"]].map(([k,label]) => (
          <button key={k} onClick={() => { setView(k); setSelected(null); setFilterChain(null); }}
            style={{ padding: "8px 18px", fontSize: 13, fontWeight: view === k ? 600 : 400, color: view === k ? "#1e293b" : "#94a3b8", background: "none", border: "none", borderBottom: view === k ? "2px solid #1e293b" : "2px solid transparent", cursor: "pointer", marginBottom: -2, transition: "all 0.15s" }}>
            {label}
          </button>
        ))}
      </div>

      {/* ===================== MAP VIEW ===================== */}
      {view === "map" && (
        <div>
          {/* Chain filter pills */}
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 16 }}>
            <button onClick={() => setFilterChain(null)}
              style={{ padding: "4px 12px", fontSize: 12, borderRadius: 99, border: !filterChain ? "2px solid #1e293b" : "1px solid #cbd5e1", background: !filterChain ? "#1e293b" : "#fff", color: !filterChain ? "#fff" : "#64748b", cursor: "pointer", fontWeight: 500 }}>
              All
            </button>
            {Object.entries(CHAINS).map(([k, ch]) => (
              <button key={k} onClick={() => setFilterChain(filterChain === k ? null : k)}
                style={{ padding: "4px 12px", fontSize: 12, borderRadius: 99, border: filterChain === k ? `2px solid ${ch.color}` : "1px solid #cbd5e1", background: filterChain === k ? ch.bg : "#fff", color: filterChain === k ? ch.color : "#64748b", cursor: "pointer", fontWeight: 500 }}>
                {ch.name}
              </button>
            ))}
          </div>

          {/* System cards by chain */}
          {Object.entries(chainsToShow).map(([chainKey, chain]) => (
            <div key={chainKey} style={{ marginBottom: 20 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
                <div style={{ width: 12, height: 12, borderRadius: 3, background: chain.color }} />
                <span style={{ fontSize: 13, fontWeight: 600, color: chain.color }}>{chain.name}</span>
                <div style={{ flex: 1, height: 1, background: "#e2e8f0" }} />
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                {chain.order.map(sysId => {
                  const sys = SYSTEMS[sysId];
                  const isSelected = selected === sysId;
                  const isConnected = connectedNodes.has(sysId);
                  const inScenario = scenarioHighlight.has(sysId);
                  const dimmed = (selected && !isSelected && !isConnected) || (hoveredScenario !== null && !inScenario);
                  return (
                    <button key={sysId} onClick={() => handleSelect(sysId)}
                      style={{
                        padding: "10px 14px", borderRadius: 8, border: isSelected ? `2px solid ${chain.color}` : isConnected ? `2px dashed ${chain.color}` : "1px solid #e2e8f0",
                        background: isSelected ? chain.bg : inScenario ? PRODUCT_SCENARIOS[hoveredScenario]?.color + "12" : "#fff",
                        cursor: "pointer", textAlign: "left", minWidth: 150, maxWidth: 220, transition: "all 0.15s",
                        opacity: dimmed ? 0.3 : 1, boxShadow: isSelected ? `0 2px 8px ${chain.color}22` : "none",
                      }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 2 }}>
                        <span style={{ fontSize: 13, fontWeight: 600, color: "#1e293b" }}>{sys.name}</span>
                        <span style={{ fontSize: 14, marginLeft: 6 }} title={STATUS_LABEL[sys.status]}>{STATUS_ICON[sys.status]}</span>
                      </div>
                      <div style={{ fontSize: 11, color: "#64748b" }}>Area {sys.area}</div>
                    </button>
                  );
                })}
              </div>
            </div>
          ))}

          {/* Detail panel */}
          {selectedSys && (
            <div style={{ marginTop: 20, padding: 20, borderRadius: 10, border: `2px solid ${selectedChain.color}`, background: selectedChain.bg }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 12 }}>
                <div>
                  <h2 style={{ fontSize: 18, fontWeight: 700, margin: 0, color: selectedChain.color }}>{selectedSys.name}</h2>
                  <span style={{ fontSize: 12, color: "#64748b" }}>Area {selectedSys.area} · {selectedChain.name} · {STATUS_LABEL[selectedSys.status]}</span>
                </div>
                <button onClick={() => setSelected(null)} style={{ background: "none", border: "none", fontSize: 20, cursor: "pointer", color: "#94a3b8" }}>×</button>
              </div>
              <p style={{ fontSize: 13, color: "#475569", margin: "0 0 14px" }}>{selectedSys.desc}</p>

              <div style={{ marginBottom: 14 }}>
                <div style={{ fontSize: 11, fontWeight: 600, color: "#64748b", marginBottom: 6, textTransform: "uppercase", letterSpacing: "0.05em" }}>Connects To</div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {(selectedSys.connections || []).map(cId => {
                    const c = SYSTEMS[cId];
                    if (!c) return null;
                    const cChain = CHAINS[c.chain];
                    return (
                      <button key={cId} onClick={() => handleSelect(cId)}
                        style={{ padding: "4px 10px", fontSize: 12, borderRadius: 6, border: `1px solid ${cChain.color}44`, background: cChain.bg, color: cChain.color, cursor: "pointer", fontWeight: 500 }}>
                        {c.name} {STATUS_ICON[c.status]}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <div style={{ fontSize: 11, fontWeight: 600, color: "#64748b", marginBottom: 6, textTransform: "uppercase", letterSpacing: "0.05em" }}>Building Blocks Used</div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
                  {(selectedSys.patterns || []).map(pId => {
                    const p = PATTERNS[pId];
                    if (!p) return null;
                    return (
                      <span key={pId} style={{ padding: "3px 8px", fontSize: 11, borderRadius: 4, background: PAT_CAT_COLORS[p.cat] + "15", color: PAT_CAT_COLORS[p.cat], fontWeight: 500, border: `1px solid ${PAT_CAT_COLORS[p.cat]}30` }}>
                        {p.name}
                      </span>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ===================== SCENARIOS VIEW ===================== */}
      {view === "scenarios" && (
        <div>
          <p style={{ fontSize: 13, color: "#64748b", marginBottom: 16 }}>
            These are real product flows where multiple systems compose end-to-end. Hover to highlight the chain on the map below.
          </p>
          <div style={{ display: "flex", flexDirection: "column", gap: 12, marginBottom: 24 }}>
            {PRODUCT_SCENARIOS.map((sc, i) => (
              <div key={i}
                onMouseEnter={() => setHoveredScenario(i)}
                onMouseLeave={() => setHoveredScenario(null)}
                style={{ padding: 16, borderRadius: 10, border: hoveredScenario === i ? `2px solid ${sc.color}` : "1px solid #e2e8f0", background: hoveredScenario === i ? sc.color + "08" : "#fff", cursor: "default", transition: "all 0.15s" }}>
                <div style={{ fontSize: 14, fontWeight: 600, color: sc.color, marginBottom: 4 }}>{sc.name}</div>
                <div style={{ fontSize: 12, color: "#64748b", marginBottom: 10 }}>{sc.desc}</div>
                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
                  {sc.path.map((sysId, j) => {
                    const sys = SYSTEMS[sysId];
                    if (!sys) return null;
                    const ch = CHAINS[sys.chain];
                    return (
                      <span key={sysId} style={{ display: "flex", alignItems: "center", gap: 4 }}>
                        <button onClick={() => { setView("map"); handleSelect(sysId); }}
                          style={{ padding: "3px 10px", fontSize: 11, borderRadius: 5, border: `1px solid ${ch.color}55`, background: ch.bg, color: ch.color, cursor: "pointer", fontWeight: 500 }}>
                          {sys.name} {STATUS_ICON[sys.status]}
                        </button>
                        {j < sc.path.length - 1 && <span style={{ color: "#cbd5e1", fontSize: 14 }}>→</span>}
                      </span>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ===================== PATTERNS VIEW ===================== */}
      {view === "patterns" && (
        <div>
          <p style={{ fontSize: 13, color: "#64748b", marginBottom: 16 }}>
            Building blocks that bridge across systems. Click a pattern to see which systems share it — that's your revision traversal path.
          </p>
          {Object.entries(
            Object.entries(PATTERNS).reduce((acc, [pId, p]) => {
              const cat = p.cat;
              if (!acc[cat]) acc[cat] = [];
              acc[cat].push({ id: pId, ...p });
              return acc;
            }, {})
          ).map(([cat, patterns]) => (
            <div key={cat} style={{ marginBottom: 20 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
                <div style={{ width: 10, height: 10, borderRadius: 2, background: PAT_CAT_COLORS[cat] }} />
                <span style={{ fontSize: 12, fontWeight: 600, color: PAT_CAT_COLORS[cat], textTransform: "capitalize" }}>{cat.replace("-", " ")}</span>
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {patterns.map(p => {
                  const systems = patternSystems[p.id] || [];
                  return (
                    <div key={p.id} style={{ padding: 12, borderRadius: 8, border: "1px solid #e2e8f0", background: "#fff" }}>
                      <div style={{ fontSize: 13, fontWeight: 600, color: PAT_CAT_COLORS[cat], marginBottom: 6 }}>
                        {p.name}
                        <span style={{ fontSize: 11, fontWeight: 400, color: "#94a3b8", marginLeft: 8 }}>
                          {systems.length} system{systems.length !== 1 ? "s" : ""}
                        </span>
                      </div>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                        {systems.map(sId => {
                          const s = SYSTEMS[sId];
                          const ch = CHAINS[s.chain];
                          return (
                            <button key={sId} onClick={() => { setView("map"); handleSelect(sId); }}
                              style={{ padding: "3px 8px", fontSize: 11, borderRadius: 5, border: `1px solid ${ch.color}44`, background: ch.bg, color: ch.color, cursor: "pointer", fontWeight: 500 }}>
                              {s.name} {STATUS_ICON[s.status]}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Legend */}
      <div style={{ marginTop: 28, padding: 14, borderRadius: 8, background: "#f8fafc", border: "1px solid #e2e8f0", display: "flex", flexWrap: "wrap", gap: 16, fontSize: 12, color: "#64748b" }}>
        {Object.entries(STATUS_ICON).map(([k, icon]) => (
          <span key={k}>{icon} {STATUS_LABEL[k]}</span>
        ))}
      </div>
    </div>
  );
}
