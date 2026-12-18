/**
 * v4 L03: how busy this machine is, sent with every poll so the app can pick
 * the machine with the most free capacity ("Any machine (auto)").
 */
import os from "node:os";

/** CPU load from 0 (idle) to 1 (every core busy), from the one-minute load average; free memory in MB; the agents the bridge runs now. */
export function machineLoad(cpuCount: number, load1: number, freeBytes: number, runningAgents: number): { cpuLoad: number; freeMemoryMb: number; runningAgents: number } {
  const perCore = cpuCount > 0 ? load1 / cpuCount : 0;
  return {
    cpuLoad: Number.isFinite(perCore) ? Math.max(0, Math.min(1, Math.round(perCore * 100) / 100)) : 1,
    freeMemoryMb: Math.max(0, Math.round(freeBytes / 1_048_576)),
    runningAgents: Math.max(0, Math.floor(runningAgents)),
  };
}

/** The load of this machine now. */
export function thisMachineLoad(runningAgents: number): { cpuLoad: number; freeMemoryMb: number; runningAgents: number } {
  return machineLoad(os.cpus().length, os.loadavg()[0], os.freemem(), runningAgents);
}
