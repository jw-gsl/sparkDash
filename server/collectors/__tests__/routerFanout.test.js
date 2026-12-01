import { test } from "node:test";
import assert from "node:assert/strict";
import { RouterFanout, countersOnly, parseRouterStats, resolveBackendUrl } from "../routerFanout.js";
import { LlmProbe } from "../LlmProbe.js";

const body = (gen, running, kv) =>
  [
    `vllm:generation_tokens_total{engine="0",model_name="m"} ${gen}`,
    `vllm:prompt_tokens_total{engine="0",model_name="m"} ${gen * 10}`,
    `vllm:num_requests_running{engine="0",model_name="m"} ${running}`,
    `vllm:num_requests_waiting{engine="0",model_name="m"} 0`,
    `vllm:kv_cache_usage_perc{engine="0",model_name="m"} ${kv}`,
  ].join("\n");

const statsJson = {
  backends: [
    { url: "http://127.0.0.1:8001", healthy: true, inflight: 3, requests: 30, cached_prefixes: 5 },
    { url: "http://10.42.0.2:8001", healthy: true, inflight: 1, requests: 10, cached_prefixes: 2 },
  ],
  prefix_hits: 7,
  cold_balanced: 2,
  spillovers: 0,
};

function fakeFetch(map) {
  return async (url) => {
    const v = map[url];
    if (v instanceof Error) throw v;
    if (v == null) return { ok: false, status: 404, headers: new Map() };
    return typeof v === "string"
      ? { ok: true, status: 200, text: async () => v, headers: new Map() }
      : { ok: true, status: 200, json: async () => v, headers: new Map([["content-type", "application/json"]]) };
  };
}

test("parseRouterStats rejects non-router payloads", () => {
  assert.equal(parseRouterStats({ data: [] }), null);
  assert.equal(parseRouterStats({ backends: [{ url: "nope" }] }), null);
  assert.equal(parseRouterStats(statsJson).backends.length, 2);
});

test("loopback backends resolve to the router's host when the router is remote", () => {
  assert.equal(resolveBackendUrl("http://127.0.0.1:8001", "http://100.1.2.3:8891"), "http://100.1.2.3:8001");
  assert.equal(resolveBackendUrl("http://127.0.0.1:8001", "http://127.0.0.1:8891"), "http://127.0.0.1:8001");
  assert.equal(resolveBackendUrl("http://10.0.0.2:8001", "http://100.1.2.3:8891"), "http://10.0.0.2:8001");
});

test("countersOnly drops gauges", () => {
  const out = countersOnly(body(5, 2, 0.5));
  assert.match(out, /generation_tokens_total/);
  assert.doesNotMatch(out, /num_requests_running|kv_cache_usage_perc/);
});

test("scrape sums replicas, keeps counters of a replica that misses a poll", async () => {
  const f = new RouterFanout();
  const map = {
    "http://127.0.0.1:8891/router/stats": statsJson,
    "http://127.0.0.1:8001/metrics": body(100, 3, 0.4),
    "http://10.42.0.2:8001/metrics": body(50, 1, 0.6),
  };
  await f.refresh("http://127.0.0.1:8891", fakeFetch(map), 0);
  assert.ok(f.active);
  const probe = new LlmProbe({ isLocal: true }, 8891);
  let txt = await f.scrape(fakeFetch(map), 1000);
  assert.equal(probe._getVllmMetric(txt, "generation_tokens_total"), 150);
  assert.equal(probe._getVllmMetric(txt, "num_requests_running"), 4);
  assert.equal(probe._getPromMetricMean(txt, "vllm:kv_cache_usage_perc"), 0.5);

  map["http://127.0.0.1:8001/metrics"] = body(120, 3, 0.4);
  map["http://10.42.0.2:8001/metrics"] = new Error("timeout");
  txt = await f.scrape(fakeFetch(map), 3000);
  assert.equal(f.complete, false);
  // 120 live + 50 carried: no dip that would read as a restart.
  assert.equal(probe._getVllmMetric(txt, "generation_tokens_total"), 170);
  assert.equal(probe._getVllmMetric(txt, "num_requests_running"), 3);
  const snap = f.snapshot(3000);
  assert.equal(snap.backends[0].generationTps, 10);
  assert.equal(snap.aggregated, true);
});

test("no router: refresh yields null and scrape defers to the caller", async () => {
  const f = new RouterFanout();
  await f.refresh("http://x:8000", fakeFetch({}), 0);
  assert.equal(f.active, false);
  assert.equal(await f.scrape(fakeFetch({}), 0), null);
  assert.equal(f.snapshot(), null);
});
