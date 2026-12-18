// v4 L03: the load a bridge reports for "Any machine (auto)".
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { machineLoad, thisMachineLoad } from "../load.js";

describe("the machine's load (L03)", () => {
  it("is the one-minute load per core, from 0 to 1 and rounded to a percent", () => {
    expect(machineLoad(8, 2, 1_048_576 * 1500, 2)).toEqual({ cpuLoad: 0.25, freeMemoryMb: 1500, runningAgents: 2 });
    expect(machineLoad(4, 9, 0, 0)).toEqual({ cpuLoad: 1, freeMemoryMb: 0, runningAgents: 0 });
    expect(machineLoad(0, 1, 1_048_576, -1)).toEqual({ cpuLoad: 0, freeMemoryMb: 1, runningAgents: 0 });
    expect(machineLoad(4, NaN, 1_048_576, 0).cpuLoad).toBe(1);
  });

  it("reads this machine, and rides in the status header", () => {
    const load = thisMachineLoad(0);
    expect(load.cpuLoad).toBeGreaterThanOrEqual(0);
    expect(load.cpuLoad).toBeLessThanOrEqual(1);
    expect(load.freeMemoryMb).toBeGreaterThan(0);
    const src = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    expect(src).toContain("load: thisMachineLoad(activeTasks), // v4 L03: CPU load, free memory and the agents running now");
  });
});
