import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  parseProcNetAddress,
  parseProcNetTcp,
  discoverLlmPorts,
  verifyLlmEndpoint,
  COMMON_LLM_PORTS,
} from "../LlmPortDiscovery.js";
import { detectLlmPortRename } from "../../../src/shared/llmPortRename.js";

const PROC_TCP = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:1F40 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1 0000000000000000 100 0 0 10 0
   1: 0100007F:1F41 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 2 1 0000000000000000 100 0 0 10 0
   2: 0100007F:0035 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 3 1 0000000000000000 100 0 0 10 0
   3: 0500000A:1F40 0600000A:C350 01 00000000:00000000 00:00000000 00000000  1000        0 4 1 0000000000000000 100 0 0 10 0
  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000000000000:22B8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5 1 0000000000000000 100 0 0 10 0
   1: 00000000000000000000000001000000:1F41 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 6 1 0000000000000000 100 0 0 10 0
`;

test("parseProcNetAddress: v4 / v6 loopback and any", () => {
  assert.deepEqual(parseProcNetAddress("0100007F:1F90"), { port: 8080, loopback: true, any: false });
  assert.deepEqual(parseProcNetAddress("00000000:1F40"), { port: 8000, loopback: false, any: true });
  assert.equal(parseProcNetAddress("00000000000000000000000001000000:1F41").loopback, true);
  assert.equal(parseProcNetAddress("0000000000000000FFFF00000100007F:1F41").loopback, true);
  assert.equal(parseProcNetAddress("garbage"), null);
});

test("parseProcNetTcp: LISTEN only, merges v4+v6, loopbackOnly per port", () => {
  const ports = parseProcNetTcp(PROC_TCP);
  assert.deepEqual(ports, [
    { port: 53, loopbackOnly: true },
    { port: 8000, loopbackOnly: false },
    { port: 8001, loopbackOnly: true },
    { port: 8888, loopbackOnly: false },
  ]);
});

/** Fake fetch: map of "port:path" → { status, body } */
function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, init) => {
    const u = new URL(url);
    calls.push({ url, auth: init?.headers?.Authorization ?? null });
    const r = routes[`${u.port}${u.pathname}`];
    if (!r) throw new Error("ECONNREFUSED");
    return {
      status: r.status ?? 200,
      ok: (r.status ?? 200) < 300,
      json: async () => r.body,
    };
  };
  impl.calls = calls;
  return impl;
}

test("discoverLlmPorts: verifies sockets, skips configured/ignored/<1024, finds model ids", async () => {
  const fetchImpl = fakeFetch({
    "8001/v1/models": { body: { data: [{ id: "Qwen/Qwen3-32B", owned_by: "vllm" }] } },
    "8002/v1/models": { status: 404 },
    "8002/slots": { body: [{ id: 0 }] },
    "8003/v1/models": { status: 401 },
    "5555/v1/models": { body: "<html>" }, // the dashboard's own SPA fallback
  });
  const res = await discoverLlmPorts(
    { id: "s", isLocal: true },
    {
      excludePorts: [8000],
      readListeners: async () => [
        { port: 22, loopbackOnly: false },
        { port: 443, loopbackOnly: false },
        { port: 5432, loopbackOnly: false },
        { port: 5555, loopbackOnly: true },
        { port: 8000, loopbackOnly: false },
        { port: 8001, loopbackOnly: false },
        { port: 8002, loopbackOnly: true },
        { port: 8003, loopbackOnly: false },
        { port: 9999, loopbackOnly: false },
      ],
      fetchImpl,
    }
  );
  assert.equal(res.method, "sockets");
  assert.deepEqual(res.candidates, [
    { port: 8001, modelId: "Qwen/Qwen3-32B", backend: "vllm", auth: false },
    { port: 8002, modelId: null, backend: "llama.cpp", auth: false },
    { port: 8003, modelId: null, backend: null, auth: true },
  ]);
  const probed = new Set(fetchImpl.calls.map((c) => new URL(c.url).port));
  for (const p of ["22", "443", "5432", "8000"]) assert.ok(!probed.has(p), `should not probe ${p}`);
});

test("discoverLlmPorts: remote loopback-only listeners are not candidates", async () => {
  const fetchImpl = fakeFetch({
    "8001/v1/models": { body: { data: [{ id: "m" }] } },
    "8002/v1/models": { body: { data: [{ id: "n" }] } },
  });
  const res = await discoverLlmPorts(
    { id: "r", isLocal: false, lanIp: "10.0.0.9" },
    {
      readListeners: async () => [
        { port: 8001, loopbackOnly: true },
        { port: 8002, loopbackOnly: false },
      ],
      fetchImpl,
    }
  );
  assert.deepEqual(res.candidates.map((c) => c.port), [8002]);
  assert.ok(fetchImpl.calls.every((c) => c.url.startsWith("http://10.0.0.9:")));
});

test("discoverLlmPorts: falls back to common ports when sockets unreadable; sends api key", async () => {
  const fetchImpl = fakeFetch({ "30000/v1/models": { body: { data: [{ id: "sg" }] } } });
  const res = await discoverLlmPorts(
    { id: "r", lanIp: "10.0.0.9" },
    {
      apiKey: "sk-old",
      readListeners: async () => {
        throw new Error("ssh down");
      },
      fetchImpl,
    }
  );
  assert.equal(res.method, "common-ports");
  assert.deepEqual(res.candidates.map((c) => c.port), [30000]);
  assert.ok(COMMON_LLM_PORTS.includes(30000));
  assert.ok(fetchImpl.calls.every((c) => c.auth === "Bearer sk-old"));
});

test("verifyLlmEndpoint: non-LLM JSON is rejected", async () => {
  const fetchImpl = fakeFetch({ "9000/v1/models": { body: { hello: "world" } } });
  const v = await verifyLlmEndpoint("http://127.0.0.1:9000", { fetchImpl });
  assert.equal(v.llm, false);
});

test("detectLlmPortRename: one-for-one only", () => {
  assert.deepEqual(detectLlmPortRename([8000], [8001]), { from: 8000, to: 8001 });
  assert.deepEqual(detectLlmPortRename([8000, 9000], [8001, 9000]), { from: 8000, to: 8001 });
  assert.equal(detectLlmPortRename([8000], [8000, 8001]), null);
  assert.equal(detectLlmPortRename([8000, 9000], [8001, 9001]), null);
  assert.equal(detectLlmPortRename([8000], [8000]), null);
  assert.equal(detectLlmPortRename(undefined, [8000]), null);
});

test("discoverLlmPorts: well-known LLM ports are verified first on busy hosts", async () => {
  const noise = Array.from({ length: 150 }, (_, i) => ({ port: 2000 + i, loopbackOnly: false }));
  const fetchImpl = fakeFetch({ "30000/v1/models": { body: { data: [{ id: "sg" }] } } });
  const res = await discoverLlmPorts(
    { id: "s", isLocal: true },
    { readListeners: async () => [...noise, { port: 30000, loopbackOnly: false }], fetchImpl }
  );
  assert.deepEqual(res.candidates.map((c) => c.port), [30000]);
});
