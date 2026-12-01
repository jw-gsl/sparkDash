import { describe, expect, it } from "vitest";
import { reconcileOrder } from "./overviewLayoutStore";

describe("reconcileOrder", () => {
  it("uses defaults with nothing saved", () => {
    expect(reconcileOrder(["a", "b", "c"], null)).toEqual(["a", "b", "c"]);
  });
  it("keeps the saved order, drops unknown ids, slots new ones after their default predecessor", () => {
    expect(reconcileOrder(["a", "b", "c", "d"], ["c", "x", "a"])).toEqual(["c", "d", "a", "b"]);
    expect(reconcileOrder(["new", "a"], ["a"])).toEqual(["new", "a"]);
  });
});
