import { describe, expect, it } from "vitest";
import { findReplicaOf, replicaRows } from "./routerReplicas";
import { computeFleetTotals } from "../components/OverviewPage/fleetStats";
import type { LlmMetrics, SparkSnapshot } from "../api/types";

const router = {
  prefixHits: 1, coldBalanced: 0, spillovers: 0, aggregated: true, complete: true,
  backends: [
    { url: "http://127.0.0.1:8001", healthy: true, inflight: 2, requests: 75, cachedPrefixes: 1, scraped: true, generationTps: 100, requestsRunning: 2, requestsWaiting: 0, kvCacheUsage: 0.5 },
    { url: "http://10.42.0.2:8001", healthy: true, inflight: 1, requests: 25, cachedPrefixes: 1, scraped: true, generationTps: 110, requestsRunning: 1, requestsWaiting: 0, kvCacheUsage: 0.6 },
  ],
};

function spark(id: string, ip: string, llm: Partial<LlmMetrics>[] | null): SparkSnapshot {
  return {
    id, name: id, online: true, lanIp: "100.0.0." + id.length,
    metrics: { llm, network: { interfaces: [{ name: "e", ip, rxSpeed: 0, txSpeed: 0 }] }, gpu: null, unifiedMemory: null, storage: [] },
  } as unknown as SparkSnapshot;
}

const head = spark("ember", "10.42.0.1", [{ port: 8891, available: true, generationTps: 210, router } as Partial<LlmMetrics>]);
const worker = spark("cinder", "10.42.0.2", null);

describe("routerReplicas", () => {
  it("matches loopback to the owner and others by interface IP", () => {
    const rows = replicaRows(head.metrics.llm![0], head, [head, worker]);
    expect(rows.map((r) => r.spark?.id)).toEqual(["ember", "cinder"]);
    expect(rows[0].share).toBe(0.75);
  });

  it("finds the replica a worker is", () => {
    const hit = findReplicaOf(worker, [head, worker]);
    expect(hit?.owner.id).toBe("ember");
    expect(hit?.row.generationTps).toBe(110);
  });

  it("fleet decode counts a directly monitored replica once", () => {
    const direct = spark("cinder", "10.42.0.2", [{ port: 8001, available: true, generationTps: 110 } as Partial<LlmMetrics>]);
    const t = computeFleetTotals([head, direct]);
    expect(t.decodeTps).toBe(210);
    expect(t.replicas).toBe(2);
  });
});
