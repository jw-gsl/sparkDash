import { beforeEach, describe, expect, it } from "vitest";
import {
  _resetStore,
  getMetricHistorySamples,
  ingestSnapshots,
} from "./metricsStore";
import { makeSpark } from "../testing/fixtures";

describe("metricsStore timestamp contract", () => {
  beforeEach(_resetStore);

  it.each([1_000, 2_000, 5_000])("preserves a %sms source cadence", (interval) => {
    const spark = makeSpark();
    ingestSnapshots([spark], 10_000);
    spark.metrics.gpu!.usage = 50;
    ingestSnapshots([spark], 10_000 + interval);
    expect(getMetricHistorySamples(spark.id, "gpu.usage")).toEqual([
      { at: 10_000, value: 42 },
      { at: 10_000 + interval, value: 50 },
    ]);
  });

  it("replaces duplicate frames and retains real disconnect gaps", () => {
    const spark = makeSpark();
    ingestSnapshots([spark], 1_000);
    spark.metrics.gpu!.usage = 55;
    ingestSnapshots([spark], 1_000);
    spark.metrics.gpu!.usage = 60;
    ingestSnapshots([spark], 61_000);
    expect(getMetricHistorySamples(spark.id, "gpu.usage")).toEqual([
      { at: 1_000, value: 55 },
      { at: 61_000, value: 60 },
    ]);
  });

  it("ignores out-of-order frames instead of rewinding chart time", () => {
    const spark = makeSpark();
    ingestSnapshots([spark], 5_000);
    spark.metrics.gpu!.usage = 99;
    ingestSnapshots([spark], 4_000);
    expect(getMetricHistorySamples(spark.id, "gpu.usage")).toEqual([
      { at: 5_000, value: 42 },
    ]);
  });

  it("does not record unavailable GPU fields as fabricated zero readings", () => {
    const spark = makeSpark();
    spark.metrics.gpu!.metricAvailability = {
      temperature: false, usage: false, powerDraw: false, powerLimit: false, vramUsed: false, vramTotal: false,
    };
    spark.metrics.gpu!.usage = 0;
    spark.metrics.gpu!.temperature = 0;
    spark.metrics.gpu!.power = { draw: 0, limit: 0 };
    ingestSnapshots([spark], 10_000);
    expect(getMetricHistorySamples(spark.id, "gpu.usage")).toEqual([]);
    expect(getMetricHistorySamples(spark.id, "gpu.temp")).toEqual([]);
    expect(getMetricHistorySamples(spark.id, "gpu.powerPct")).toEqual([]);
  });
});

describe("metricsStore LLM port rename", () => {
  beforeEach(_resetStore);

  const llm = (tps: number) => ({ available: true, generationTps: tps, prefillTps: 0 }) as never;

  it("carries tok/s history to the new port when the model moves", () => {
    const spark = { ...makeSpark(), llmPorts: [8000], llmPort: 8000 };
    spark.metrics.llm = [llm(10)];
    ingestSnapshots([spark], 1_000);
    spark.metrics.llm = [llm(20)];
    ingestSnapshots([spark], 3_000);

    const moved = { ...spark, llmPorts: [8001], llmPort: 8001, metrics: { ...spark.metrics, llm: [llm(30)] } };
    ingestSnapshots([moved], 5_000);

    expect(getMetricHistorySamples(spark.id, "llm:8001.tps")).toEqual([
      { at: 1_000, value: 10 },
      { at: 3_000, value: 20 },
      { at: 5_000, value: 30 },
    ]);
    expect(getMetricHistorySamples(spark.id, "llm:8000.tps")).toEqual([]);
  });

  it("does not move history when a port is only added", () => {
    const spark = { ...makeSpark(), llmPorts: [8000], llmPort: 8000 };
    spark.metrics.llm = [llm(10)];
    ingestSnapshots([spark], 1_000);
    const added = { ...spark, llmPorts: [8000, 8001], metrics: { ...spark.metrics, llm: [llm(11), llm(5)] } };
    ingestSnapshots([added], 3_000);
    expect(getMetricHistorySamples(spark.id, "llm:8000.tps")).toHaveLength(2);
    expect(getMetricHistorySamples(spark.id, "llm:8001.tps")).toEqual([{ at: 3_000, value: 5 }]);
  });
});

describe("metricsStore auto-follow after lane discovery", () => {
  beforeEach(_resetStore);

  const llm = (tps: number) => ({ available: true, generationTps: tps, prefillTps: 0 }) as never;

  it("moves history on the server's follow event when the list was [old] → [old, new] → [new]", () => {
    const base = makeSpark();
    const frame = (ports: number[], tps: number[], followed: unknown = null) =>
      ({
        ...base,
        llmPorts: ports,
        llmPort: ports[0],
        llmDiscovery: followed ? { followed } : undefined,
        metrics: { ...base.metrics, llm: tps.map(llm) },
      }) as never;
    ingestSnapshots([frame([8888], [10])], 1_000);
    ingestSnapshots([frame([8888, 8889], [0, 20])], 3_000);
    ingestSnapshots([frame([8889], [30], { from: 8888, to: 8889, modelId: null, at: 4_000 })], 5_000);
    expect(getMetricHistorySamples(base.id, "llm:8889.tps").map((x) => x.value)).toEqual([10, 20, 30]);
    expect(getMetricHistorySamples(base.id, "llm:8888.tps")).toEqual([]);
  });
});
