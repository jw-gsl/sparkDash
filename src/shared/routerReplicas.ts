import type { LlmMetrics, LlmRouterBackend, SparkSnapshot } from "../api/types";

/**
 * Data-parallel serving (one engine per Spark behind a prefix router, e.g.
 * inkling-2-mini): the head's LLM lane carries the router's backend list with
 * per-replica figures. These helpers tie each replica back to a Spark.
 */

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "0.0.0.0"]);

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return null;
  }
}

/** Every address a Spark is known by in its snapshot. */
export function sparkAddresses(spark: SparkSnapshot): Set<string> {
  const out = new Set<string>();
  if (spark.lanIp) out.add(spark.lanIp);
  for (const iface of spark.metrics?.network?.interfaces ?? []) if (iface.ip) out.add(iface.ip);
  return out;
}

export interface ReplicaRow extends LlmRouterBackend {
  host: string | null;
  /** The Spark serving this replica, when it can be matched. */
  spark: SparkSnapshot | null;
  /** Share of all requests the router has sent here (0–1), when known. */
  share: number | null;
}

/** The router's backends, each matched to a Spark. `owner` is the Spark whose lane reported them. */
export function replicaRows(llm: LlmMetrics | null | undefined, owner: SparkSnapshot, fleet: readonly SparkSnapshot[]): ReplicaRow[] {
  const backends = llm?.router?.backends ?? [];
  if (backends.length === 0) return [];
  const totalReq = backends.reduce((n, b) => n + (b.requests ?? 0), 0);
  return backends.map((b) => {
    const host = hostOf(b.url);
    let spark: SparkSnapshot | null = null;
    if (host && LOOPBACK.has(host)) spark = owner;
    else if (host) spark = fleet.find((s) => sparkAddresses(s).has(host)) ?? null;
    return { ...b, host, spark, share: totalReq > 0 && b.requests != null ? b.requests / totalReq : null };
  });
}

/** The lane (on any Spark) whose router lists `spark` as a replica, with that replica's row. */
export function findReplicaOf(
  spark: SparkSnapshot,
  fleet: readonly SparkSnapshot[]
): { owner: SparkSnapshot; llm: LlmMetrics; row: ReplicaRow; rows: ReplicaRow[] } | null {
  for (const owner of fleet) {
    if (owner.id === spark.id || !owner.online || !Array.isArray(owner.metrics?.llm)) continue;
    for (const llm of owner.metrics.llm) {
      if (!llm.available || !llm.router?.aggregated) continue;
      const rows = replicaRows(llm, owner, fleet);
      const row = rows.find((r) => r.spark?.id === spark.id);
      if (row) return { owner, llm, row, rows };
    }
  }
  return null;
}
