import { describe, expect, it, vi } from "vitest";

vi.mock("../../api/client", () => ({
  fetchLaunchers: () => new Promise(() => {}),
  runLauncher: vi.fn(),
  wakeSpark: vi.fn(),
}));

import { SparkCard } from "./SparkCard";
import { makeSpark } from "../../testing/fixtures";
import { render } from "../../testing/render";
import type { SparkSnapshot } from "../../api/types";

const row = (url: string, tps: number, prefill: number, run: number, req: number) => ({
  url, healthy: true, inflight: run, requests: req, cachedPrefixes: 0, scraped: true,
  generationTps: tps, prefillTps: prefill, requestsRunning: run, requestsWaiting: 0, kvCacheUsage: 0.5,
});

function withNet(s: SparkSnapshot, ip: string): SparkSnapshot {
  return { ...s, metrics: { ...s.metrics, network: { ...s.metrics.network, interfaces: [{ name: "e", ip, rxSpeed: 0, txSpeed: 0, operstate: "up" }] } } } as SparkSnapshot;
}

const routerLlm = {
  available: true, backend: "vllm", modelId: "inkling", generationTps: 210, prefillTps: 900, contextLength: 262144,
  requestsRunning: 21, requestsWaiting: 0,
  router: {
    prefixHits: 1, coldBalanced: 0, spillovers: 0, aggregated: true, complete: true,
    backends: [row("http://127.0.0.1:8001", 100, 300, 10, 90), row("http://10.42.0.2:8001", 110, 0, 11, 10)],
  },
};

const ember = withNet({ ...makeSpark("ember"), role: "head", metrics: { ...makeSpark("ember").metrics, llm: [routerLlm] } } as unknown as SparkSnapshot, "10.42.0.1");
const cinder = withNet({ ...makeSpark("cinder"), role: "worker", workerNode: true, workerHeadId: "ember", llmMonitoring: false } as unknown as SparkSnapshot, "10.42.0.2");
const fleet = [ember, cinder];

const decodeOf = (c: HTMLElement) => c.querySelector(".ov-tps .big-num")?.textContent;

describe("SparkCard · data-parallel", () => {
  it("the router's box shows its own replica, not the fleet total", () => {
    const { container } = render(<SparkCard spark={ember} headSpark={null} fleet={fleet} temperatureUnit="celsius" />);
    expect(decodeOf(container)).toContain("100.0");
    expect(container.textContent).toContain("10 running");
    expect(container.textContent).toContain("fleet 210.0 tok/s");
  });

  it("a replica box shows its own decode and a replica tag", () => {
    const { container } = render(<SparkCard spark={cinder} headSpark={ember} fleet={fleet} temperatureUnit="celsius" />);
    expect(decodeOf(container)).toContain("110.0");
    expect(container.textContent).toContain("11 running");
    expect(container.querySelector(".tag--role")?.textContent).toBe("replica");
    expect(container.textContent).not.toContain("Worker of");
  });

  it("tensor-parallel: the head shows the engine, the worker points at it", () => {
    const tpHead = { ...ember, metrics: { ...ember.metrics, llm: [{ ...routerLlm, router: null, generationTps: 56 }] } } as unknown as SparkSnapshot;
    const h = render(<SparkCard spark={tpHead} fleet={[tpHead, cinder]} temperatureUnit="celsius" />);
    expect(decodeOf(h.container)).toContain("56.0");
    const w = render(<SparkCard spark={cinder} headSpark={tpHead} fleet={[tpHead, cinder]} temperatureUnit="celsius" />);
    expect(w.container.textContent).toContain("Worker of");
    expect(w.container.querySelector(".tag--role")?.textContent).toBe("worker");
  });
});
