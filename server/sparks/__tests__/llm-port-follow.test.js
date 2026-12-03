import test from "node:test";
import assert from "node:assert/strict";
import {
  SparkMonitor,
  LLM_DOWN_GRACE_MS,
  LLM_FRESH_WINDOW_MS,
  LLM_BASELINE_INTERVAL_MS,
} from "../SparkMonitor.js";

// Never started (no timers / I/O). Probes and discovery are faked; a clock is injected.
function setup({ ports = [8000], autoFollow, candidates = [], keys, isLocal, lanePort = null } = {}) {
  let now = 1_000_000;
  const follows = [];
  const scans = [];
  let nextCandidates = candidates;
  const mon = new SparkMonitor(
    {
      id: "s",
      name: "s",
      kind: "spark",
      role: "standalone",
      lanIp: "10.0.0.1",
      llmPorts: ports,
      ...(autoFollow === undefined ? {} : { llmPortAutoFollow: autoFollow }),
      ...(keys ? { llmApiKeys: keys } : {}),
      ...(isLocal ? { isLocal: true } : {}),
    },
    {
      now: () => now,
      readLanePort: () => lanePort,
      onLlmPortFollow: (id, from, to) => follows.push({ id, from, to }),
      discoverLlmPorts: async (spark, opts) => {
        scans.push(opts);
        return { method: "sockets", candidates: nextCandidates };
      },
    }
  );
  mon.online = true;
  const down = new Set();
  for (const [port, probe] of mon.llmProbes) {
    probe.isUnreachable = () => down.has(port);
  }
  return {
    mon,
    follows,
    scans,
    setDown: (port, isDown) => (isDown ? down.add(port) : down.delete(port)),
    advance: (ms) => (now += ms),
    setCandidates: (c) => (nextCandidates = c),
    settle: async () => {
      if (mon._llmDiscoveryInflight) await mon._llmDiscoveryInflight;
    },
  };
}

const cand = (port, extra = {}) => ({ port, modelId: `m${port}`, backend: "vllm", auth: false, ...extra });

test("follows a model that reappears on one new port after the grace period", async () => {
  const t = setup({ candidates: [cand(8001)], keys: { 8000: "sk" } });
  t.setDown(8000, true);
  t.mon._afterLlmPoll();
  await t.settle();
  assert.equal(t.scans.length, 0, "no scan inside the grace window");
  t.advance(LLM_DOWN_GRACE_MS);
  t.mon._afterLlmPoll();
  await t.settle();
  assert.equal(t.scans.length, 1);
  assert.deepEqual(t.scans[0].excludePorts, [8000]);
  assert.equal(t.scans[0].apiKey, "sk");
  assert.deepEqual(t.follows, [{ id: "s", from: 8000, to: 8001 }]);
  const d = t.mon.snapshot().llmDiscovery;
  assert.equal(d.followed.to, 8001);
  assert.equal(d.followed.modelId, "m8001");
  assert.deepEqual(d.candidates, []);
});

test("does not hop to an LLM that was already running before the outage", async () => {
  const t = setup({ candidates: [cand(9000)] });
  // Healthy: baseline scan records :9000 as a long-running other server.
  t.mon._afterLlmPoll();
  await t.settle();
  assert.equal(t.scans.length, 1);
  t.advance(LLM_FRESH_WINDOW_MS + 60_000);
  t.setDown(8000, true);
  t.mon._afterLlmPoll();
  t.advance(LLM_DOWN_GRACE_MS);
  t.mon._afterLlmPoll();
  await t.settle();
  assert.equal(t.follows.length, 0);
  // Still offered as a manual switch.
  assert.deepEqual(t.mon.snapshot().llmDiscovery.candidates.map((c) => c.port), [9000]);
});

test("follows a new port even when an old unrelated LLM is also running", async () => {
  const t = setup({ candidates: [cand(9000)] });
  t.mon._afterLlmPoll();
  await t.settle();
  t.advance(LLM_FRESH_WINDOW_MS + 60_000);
  t.setCandidates([cand(9000), cand(8001)]);
  t.setDown(8000, true);
  t.mon._afterLlmPoll();
  t.advance(LLM_DOWN_GRACE_MS);
  t.mon._afterLlmPoll();
  await t.settle();
  assert.deepEqual(t.follows.map((f) => f.to), [8001]);
});

test("blue/green: a port first seen shortly before the outage still counts as new", async () => {
  const t = setup({ candidates: [] });
  t.mon._afterLlmPoll();
  await t.settle();
  t.advance(LLM_BASELINE_INTERVAL_MS);
  t.setCandidates([cand(8001)]);
  t.mon._afterLlmPoll(); // second baseline sees the new model come up
  await t.settle();
  t.advance(60_000);
  t.setDown(8000, true);
  t.mon._afterLlmPoll();
  t.advance(LLM_DOWN_GRACE_MS);
  t.mon._afterLlmPoll();
  await t.settle();
  assert.deepEqual(t.follows.map((f) => f.to), [8001]);
});

test("ambiguous, protected, or opted-out cases only suggest", async () => {
  for (const opts of [
    { candidates: [cand(8001), cand(8002)] },
    { candidates: [cand(8001, { auth: true })] },
    { candidates: [cand(8001)], autoFollow: false },
  ]) {
    const t = setup(opts);
    t.setDown(8000, true);
    t.mon._afterLlmPoll();
    t.advance(LLM_DOWN_GRACE_MS);
    t.mon._afterLlmPoll();
    await t.settle();
    assert.equal(t.follows.length, 0, JSON.stringify(opts));
    assert.ok(t.mon.snapshot().llmDiscovery.candidates.length > 0);
  }
});

test("data-parallel swap: the env-file lane port settles router vs replica", async () => {
  const both = [cand(8001), cand(8891)];
  const t = setup({ ports: [8889], candidates: both, isLocal: true, lanePort: 8891 });
  t.setDown(8889, true);
  t.mon._afterLlmPoll();
  t.advance(LLM_DOWN_GRACE_MS);
  t.mon._afterLlmPoll();
  await t.settle();
  assert.deepEqual(t.follows.map((f) => f.to), [8891]);

  // Remote Spark (env file is the dashboard host's) or a lane port that is not a candidate: no guess.
  for (const opts of [{ isLocal: false, lanePort: 8891 }, { isLocal: true, lanePort: 8000 }]) {
    const u = setup({ ports: [8889], candidates: both, ...opts });
    u.setDown(8889, true);
    u.mon._afterLlmPoll();
    u.advance(LLM_DOWN_GRACE_MS);
    u.mon._afterLlmPoll();
    await u.settle();
    assert.equal(u.follows.length, 0, JSON.stringify(opts));
  }
});

test("two configured ports down at once is ambiguous", async () => {
  const t = setup({ ports: [8000, 8100], candidates: [cand(8001)] });
  t.setDown(8000, true);
  t.setDown(8100, true);
  t.mon._afterLlmPoll();
  t.advance(LLM_DOWN_GRACE_MS);
  t.mon._afterLlmPoll();
  await t.settle();
  assert.equal(t.follows.length, 0);
});

test("offline Spark is never scanned; recovery clears outage suggestions", async () => {
  const t = setup({ candidates: [cand(8001), cand(8002)] });
  t.mon.online = false;
  t.setDown(8000, true);
  t.mon._afterLlmPoll();
  t.advance(LLM_DOWN_GRACE_MS);
  t.mon._afterLlmPoll();
  await t.settle();
  assert.equal(t.scans.length, 0);
  t.mon.online = true;
  t.mon._afterLlmPoll();
  await t.settle();
  assert.equal(t.mon.snapshot().llmDiscovery.candidates.length, 2);
  t.setDown(8000, false);
  t.mon._afterLlmPoll();
  assert.equal(t.mon.snapshot().llmDiscovery.candidates.length, 0);
});

test("snapshot exposes auto-follow flag (default on)", () => {
  assert.equal(setup().mon.snapshot().llmPortAutoFollow, true);
  assert.equal(setup({ autoFollow: false }).mon.snapshot().llmPortAutoFollow, false);
});
