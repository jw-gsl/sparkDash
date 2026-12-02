/**
 * LlmPortDiscovery — find LLM servers listening on a Spark.
 *
 * Two steps:
 *  1. List TCP sockets in LISTEN state. Read /proc/net/tcp{,6} directly for
 *     the local Spark, or `cat` them over the existing SSH session for remote
 *     ones (no dependency on `ss`/`netstat` being installed). If that fails,
 *     fall back to a fixed list of common LLM ports.
 *  2. Verify each candidate over HTTP the same way LlmProbe will reach it:
 *     GET /v1/models (OpenAI-compatible: vLLM, SGLang, ds4, EXL3, gateways),
 *     then /slots (llama.cpp without /v1/models). Only verified ports are
 *     returned as LLM servers.
 *
 * Pure helpers are exported for tests; `discoverLlmPorts` takes injectable
 * `readListeners` / `fetchImpl` so the monitor tests can run offline.
 */
import fs from "fs";
import { sshExec } from "./ssh.js";
import { llmProbeHost } from "./llmHost.js";

/** Ports tried over HTTP when the socket table cannot be read. */
export const COMMON_LLM_PORTS = Object.freeze([
  8000, 8001, 8002, 8003, 8004, 8005, 8080, 8081, 8082, 8888, 8889, 8890, 30000,
  30001, 30002, 5000, 1234, 11434, 9000,
]);

/** Never worth an HTTP verify: SSH, DNS, databases, brokers, X11, etc. */
const IGNORE_PORTS = new Set([
  22, 53, 111, 631, 2049, 2375, 2376, 3306, 4369, 5353, 5432, 5672, 6000, 6379,
  9090, 9100, 9200, 9300, 11211, 15672, 27017,
]);

const VERIFY_TIMEOUT_MS = 2500;
/**
 * Cap on HTTP verifies per scan. Clustered Sparks (Ray / NCCL) can expose
 * dozens of high listeners, so the well-known LLM ports are checked first.
 */
const MAX_VERIFY = 96;
const VERIFY_CONCURRENCY = 8;

/**
 * Decode one /proc/net/tcp{,6} hex address ("0100007F:1F90").
 * @param {string} hexAddr
 * @returns {{ port: number, loopback: boolean, any: boolean } | null}
 */
export function parseProcNetAddress(hexAddr) {
  const [ipHex, portHex] = String(hexAddr || "").split(":");
  if (!ipHex || !portHex) return null;
  const port = parseInt(portHex, 16);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const ip = ipHex.toUpperCase();
  if (ip.length === 8) {
    // IPv4, little-endian per 32-bit word: 127.x.x.x has 0x7F as the LAST byte.
    return { port, loopback: ip.endsWith("7F"), any: ip === "00000000" };
  }
  if (ip.length === 32) {
    const any = /^0+$/.test(ip);
    const v6Loopback = ip === "00000000000000000000000001000000";
    // v4-mapped ::ffff:127.x.x.x → words 0000 0000 FFFF0000 xxxxxx7F
    const mappedLoopback = ip.startsWith("0000000000000000FFFF0000") && ip.endsWith("7F");
    return { port, loopback: v6Loopback || mappedLoopback, any };
  }
  return null;
}

/**
 * Parse the concatenated text of /proc/net/tcp and /proc/net/tcp6 into
 * listening ports. A port is `loopbackOnly` when every listener on it is
 * bound to loopback (so LAN probes from the dashboard cannot reach it).
 * @param {string} text
 * @returns {{ port: number, loopbackOnly: boolean }[]}
 */
export function parseProcNetTcp(text) {
  /** @type {Map<number, boolean>} port → loopbackOnly so far */
  const ports = new Map();
  for (const line of String(text || "").split("\n")) {
    const cols = line.trim().split(/\s+/);
    // sl local_address rem_address st ...
    if (cols.length < 4 || !/^\d+:$/.test(cols[0])) continue;
    if (cols[3].toUpperCase() !== "0A") continue; // TCP_LISTEN
    const addr = parseProcNetAddress(cols[1]);
    if (!addr) continue;
    const prev = ports.get(addr.port);
    const loopbackOnly = addr.loopback && (prev === undefined ? true : prev);
    ports.set(addr.port, loopbackOnly);
  }
  return [...ports.entries()]
    .map(([port, loopbackOnly]) => ({ port, loopbackOnly }))
    .sort((a, b) => a.port - b.port);
}

/**
 * Listening TCP sockets on the Spark (local fs read or one SSH round trip).
 * @param {object} spark
 * @returns {Promise<{ port: number, loopbackOnly: boolean }[]>}
 */
export async function readListeningPorts(spark) {
  let text;
  if (spark?.isLocal) {
    // The dashboard shares the host network namespace (network_mode: host),
    // so its own /proc/net view is the host's socket table.
    text = ["/proc/net/tcp", "/proc/net/tcp6"]
      .map((p) => {
        try {
          return fs.readFileSync(p, "utf8");
        } catch {
          return "";
        }
      })
      .join("\n");
  } else {
    text = await sshExec(spark, "cat /proc/net/tcp /proc/net/tcp6 2>/dev/null", {
      timeoutMs: 8000,
    });
  }
  const parsed = parseProcNetTcp(text);
  if (parsed.length === 0) throw new Error("no listening sockets visible");
  return parsed;
}

/**
 * Check whether an HTTP endpoint is an LLM server.
 * @param {string} baseUrl e.g. http://10.0.0.5:8001
 * @param {{ apiKey?: string|null, fetchImpl?: typeof fetch, timeoutMs?: number }} [opts]
 * @returns {Promise<{ llm: boolean, auth: boolean, modelId: string|null, backend: string|null }>}
 */
export async function verifyLlmEndpoint(baseUrl, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const timeoutMs = opts.timeoutMs || VERIFY_TIMEOUT_MS;
  const headers = {};
  if (opts.apiKey) headers.Authorization = `Bearer ${opts.apiKey}`;
  const get = (path) =>
    fetchImpl(`${baseUrl}${path}`, { signal: AbortSignal.timeout(timeoutMs), headers });

  const none = { llm: false, auth: false, modelId: null, backend: null };
  try {
    const res = await get("/v1/models");
    if (res.status === 401 || res.status === 403) {
      return { llm: true, auth: true, modelId: null, backend: null };
    }
    if (res.ok) {
      const body = await res.json().catch(() => null);
      if (body && Array.isArray(body.data)) {
        const first = body.data[0] || {};
        const modelId = typeof first.id === "string" && first.id ? first.id : null;
        const backend = typeof first.owned_by === "string" && first.owned_by ? first.owned_by : null;
        return { llm: true, auth: false, modelId, backend };
      }
    }
  } catch {
    /* fall through to /slots */
  }
  try {
    const res = await get("/slots");
    if (res.ok) {
      const body = await res.json().catch(() => null);
      if (Array.isArray(body)) return { llm: true, auth: false, modelId: null, backend: "llama.cpp" };
    }
  } catch {
    /* not an LLM */
  }
  return none;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * Discover LLM servers on a Spark.
 *
 * @param {object} spark registry spark (with secrets: llmApiKeys)
 * @param {{
 *   excludePorts?: number[],
 *   apiKey?: string|null,
 *   readListeners?: (spark: object) => Promise<{ port: number, loopbackOnly: boolean }[]>,
 *   fetchImpl?: typeof fetch,
 * }} [opts]
 * @returns {Promise<{
 *   method: "sockets" | "common-ports",
 *   candidates: { port: number, modelId: string|null, backend: string|null, auth: boolean }[],
 * }>}
 */
export async function discoverLlmPorts(spark, opts = {}) {
  const exclude = new Set((opts.excludePorts || []).map(Number));
  const readListeners = opts.readListeners || readListeningPorts;
  const isLocal = Boolean(spark?.isLocal);

  /** @type {"sockets" | "common-ports"} */
  let method = "sockets";
  /** @type {{ port: number, loopbackOnly: boolean }[]} */
  let listeners;
  try {
    listeners = await readListeners(spark);
  } catch {
    method = "common-ports";
    listeners = COMMON_LLM_PORTS.map((port) => ({ port, loopbackOnly: false }));
  }

  const common = new Set(COMMON_LLM_PORTS);
  const toCheck = listeners
    .filter(({ port }) => port >= 1024 && !IGNORE_PORTS.has(port) && !exclude.has(port))
    .sort((a, b) => Number(common.has(b.port)) - Number(common.has(a.port)) || a.port - b.port)
    .slice(0, MAX_VERIFY);

  const host = llmProbeHost(spark);
  if (!host) return { method, candidates: [] };
  const hostPart = host.includes(":") ? `[${host}]` : host;

  // A remote server bound only to its own loopback cannot be probed over the
  // LAN (LlmProbe would fail on it too), so it is not a usable candidate.
  const reachable = toCheck.filter(({ loopbackOnly }) => isLocal || !loopbackOnly);

  const results = await mapLimit(reachable, VERIFY_CONCURRENCY, async ({ port }) => {
    const keyForPort =
      spark?.llmApiKeys?.[String(port)] ?? spark?.llmApiKeys?.[port] ?? opts.apiKey ?? null;
    const v = await verifyLlmEndpoint(`http://${hostPart}:${port}`, {
      apiKey: keyForPort,
      fetchImpl: opts.fetchImpl,
    });
    return { port, modelId: v.modelId, backend: v.backend, auth: v.auth, llm: v.llm };
  });

  const candidates = results
    .filter((r) => r.llm)
    .map(({ llm: _llm, ...rest }) => rest);
  return { method, candidates };
}
