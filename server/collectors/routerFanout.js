/**
 * Data-parallel prefix-router support (e.g. inkling-2-mini on two Sparks).
 *
 * A DP router (inkling `router.py`) fronts one vLLM replica per box and answers
 * GET /router/stats with its backend list. It pins /metrics to the first healthy
 * backend so counters don't oscillate, which means probing the router alone sees
 * only ONE replica: Fleet decode and token totals come out at ~1/N of the truth.
 *
 * Here we read every backend's /metrics directly and concatenate the bodies.
 * LlmProbe's Prometheus helpers already sum across series, so counters and
 * histograms aggregate to fleet totals for free. Gauges that are fractions
 * (KV cache usage) are averaged by the probe instead.
 *
 * Replicas that miss a poll keep contributing their last counter values (never
 * their gauges), so a single dropped scrape cannot make the summed counters dip
 * and then jump, which would read as a restart plus a phantom burst of tokens.
 */

/** Re-check /router/stats this often; also the cadence for noticing the router going away. */
export const ROUTER_RECHECK_MS = 10_000;
/** Forget a replica whose scrape has failed this long (it has likely been removed or restarted). */
export const REPLICA_FORGET_MS = 5 * 60_000;

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "0.0.0.0"]);

/**
 * Parse a /router/stats payload. Returns null for anything that isn't router-shaped.
 * @param {unknown} data
 */
export function parseRouterStats(data) {
  if (!data || typeof data !== "object") return null;
  const raw = /** @type {any} */ (data).backends;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const backends = [];
  for (const b of raw) {
    if (!b || typeof b.url !== "string" || !/^https?:\/\//.test(b.url)) return null;
    backends.push({
      url: b.url.replace(/\/+$/, ""),
      healthy: b.healthy !== false,
      inflight: Number.isFinite(b.inflight) ? b.inflight : null,
      requests: Number.isFinite(b.requests) ? b.requests : null,
      cachedPrefixes: Number.isFinite(b.cached_prefixes) ? b.cached_prefixes : null,
    });
  }
  const num = (v) => (Number.isFinite(v) ? v : null);
  const d = /** @type {any} */ (data);
  return {
    backends,
    prefixHits: num(d.prefix_hits),
    coldBalanced: num(d.cold_balanced),
    spillovers: num(d.spillovers),
  };
}

/**
 * The router reports backend URLs from its own point of view. When the router
 * runs on another box, its loopback backend is that box, so swap in the host we
 * reached the router on.
 * @param {string} backendUrl
 * @param {string} routerBase e.g. http://100.1.2.3:8891
 */
export function resolveBackendUrl(backendUrl, routerBase) {
  try {
    const b = new URL(backendUrl);
    const r = new URL(routerBase);
    if (LOOPBACK.has(b.hostname) && !LOOPBACK.has(r.hostname)) b.hostname = r.hostname;
    return b.toString().replace(/\/+$/, "");
  } catch {
    return backendUrl;
  }
}

/** Keep only cumulative series (counters, histogram parts, info), dropping live gauges. */
export function countersOnly(txt) {
  return txt
    .split("\n")
    .filter((line) => {
      if (!line || line.startsWith("#")) return false;
      const name = line.split(/[{\s]/, 1)[0];
      return /(_total|_sum|_count|_bucket|_info)$/.test(name);
    })
    .join("\n");
}

function promValue(txt, name) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^${esc}(?:\\{[^}]*\\})?\\s+([\\d.eE+-]+)\\s*$`, "gm");
  let sum = 0;
  let n = 0;
  let m;
  while ((m = re.exec(txt)) !== null) {
    const v = parseFloat(m[1]);
    if (Number.isFinite(v)) {
      sum += v;
      n += 1;
    }
  }
  return n ? { sum, n } : null;
}

/**
 * Per-replica live figures from one backend's /metrics body.
 * @param {string} txt
 */
export function replicaFigures(txt) {
  const gen = promValue(txt, "vllm:generation_tokens_total");
  const iter = promValue(txt, "vllm:iteration_tokens_total_sum");
  const running = promValue(txt, "vllm:num_requests_running");
  const waiting = promValue(txt, "vllm:num_requests_waiting");
  const kv = promValue(txt, "vllm:kv_cache_usage_perc") ?? promValue(txt, "vllm:gpu_cache_usage_perc");
  return {
    generationTokens: gen ? gen.sum : null,
    /** Engine-step tokens (prefill + decode); the surplus over generation is prefill. */
    iterationTokens: iter ? iter.sum : null,
    requestsRunning: running ? running.sum : null,
    requestsWaiting: waiting ? waiting.sum : null,
    kvCacheUsage: kv ? kv.sum / kv.n : null,
  };
}

/**
 * Tracks replicas across polls: last good body, per-replica decode rate.
 */
export class RouterFanout {
  constructor() {
    /** @type {ReturnType<typeof parseRouterStats>} */
    this.stats = null;
    this.checkedAt = -Infinity;
    /** @type {Map<string, { txt: string, at: number, gen: number | null, iter: number | null, genAt: number, tps: number, prefillTps: number | null, figures: ReturnType<typeof replicaFigures> }>} */
    this.replicas = new Map();
    /** Whether the last metrics body covered every backend (false = some served from cache). */
    this.complete = false;
  }

  reset() {
    this.stats = null;
    this.checkedAt = -Infinity;
    this.replicas.clear();
    this.complete = false;
  }

  /** @param {string} base @param {(url: string, ms?: number) => Promise<Response>} fetchFn */
  async refresh(base, fetchFn, now = Date.now()) {
    if (now - this.checkedAt < ROUTER_RECHECK_MS) return this.stats;
    this.checkedAt = now;
    try {
      const res = await fetchFn(`${base}/router/stats`, 2500);
      if (!res.ok) {
        this.stats = null;
      } else {
        const ct = res.headers?.get?.("content-type") || "";
        this.stats = ct.includes("json") || ct === "" ? parseRouterStats(await res.json()) : null;
      }
    } catch {
      this.stats = null;
    }
    if (this.stats) {
      for (const b of this.stats.backends) b.url = resolveBackendUrl(b.url, base);
      const known = new Set(this.stats.backends.map((b) => b.url));
      for (const url of this.replicas.keys()) if (!known.has(url)) this.replicas.delete(url);
    } else {
      this.replicas.clear();
    }
    return this.stats;
  }

  /** True when a fan-out is worth doing (a router with 2+ backends). */
  get active() {
    return !!this.stats && this.stats.backends.length > 1;
  }

  /**
   * Scrape every backend and return one concatenated Prometheus body, or null
   * when no backend answered (caller falls back to the router's own /metrics).
   * @param {(url: string, ms?: number) => Promise<Response>} fetchFn
   */
  async scrape(fetchFn, now = Date.now()) {
    if (!this.active) return null;
    const backends = this.stats.backends;
    const bodies = await Promise.all(
      backends.map(async (b) => {
        try {
          const res = await fetchFn(`${b.url}/metrics`);
          return res.ok ? await res.text() : null;
        } catch {
          return null;
        }
      })
    );
    const parts = [];
    let fresh = 0;
    backends.forEach((b, i) => {
      const txt = bodies[i];
      const prev = this.replicas.get(b.url);
      if (txt && txt.includes("vllm:")) {
        fresh += 1;
        const figures = replicaFigures(txt);
        let tps = 0;
        let prefillTps = null;
        const dt = prev ? (now - prev.genAt) / 1000 : 0;
        if (prev && prev.gen != null && figures.generationTokens != null) {
          const d = figures.generationTokens - prev.gen;
          if (dt > 0 && dt < 30 && d >= 0) {
            tps = Math.round((d / dt) * 100) / 100;
            if (prev.iter != null && figures.iterationTokens != null) {
              const surplus = figures.iterationTokens - prev.iter - d;
              // A small surplus next to decode is speculative-decode bookkeeping, not prefill.
              const noise = d > 0 && surplus > 0 && surplus < d * 0.5;
              prefillTps = surplus > 0 && !noise ? Math.round(surplus / dt) : 0;
            }
          }
        }
        this.replicas.set(b.url, {
          txt,
          at: now,
          gen: figures.generationTokens,
          iter: figures.iterationTokens,
          genAt: now,
          tps,
          prefillTps,
          figures,
        });
        parts.push(txt);
      } else if (prev && now - prev.at < REPLICA_FORGET_MS) {
        parts.push(countersOnly(prev.txt));
      } else if (prev) {
        this.replicas.delete(b.url);
      }
    });
    this.complete = fresh === backends.length;
    if (fresh === 0) return null;
    return parts.join("\n");
  }

  /** Snapshot shape for the dashboard (null when not behind a router). */
  snapshot(now = Date.now()) {
    if (!this.stats) return null;
    return {
      prefixHits: this.stats.prefixHits,
      coldBalanced: this.stats.coldBalanced,
      spillovers: this.stats.spillovers,
      aggregated: this.active,
      complete: this.active ? this.complete : true,
      backends: this.stats.backends.map((b) => {
        const r = this.replicas.get(b.url);
        const live = !!r && now - r.at < ROUTER_RECHECK_MS * 2;
        return {
          url: b.url,
          healthy: b.healthy,
          inflight: b.inflight,
          requests: b.requests,
          cachedPrefixes: b.cachedPrefixes,
          scraped: live,
          generationTps: live ? r.tps : null,
          prefillTps: live ? r.prefillTps : null,
          requestsRunning: live ? r.figures.requestsRunning : null,
          requestsWaiting: live ? r.figures.requestsWaiting : null,
          kvCacheUsage: live ? r.figures.kvCacheUsage : null,
        };
      }),
    };
  }
}
