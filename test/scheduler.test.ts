import { describe, expect, it } from "vitest";
import { effectiveWorkerCount, GB } from "../src/scheduler/ram.js";

const free = (gb: number) => () => gb * GB;

describe("RAM scheduler", () => {
  it("runs 4 pi workers at 4 GB free", () => {
    expect(effectiveWorkerCount("pi", 4, free(4))).toBe(4);
    expect(effectiveWorkerCount("pi", 8, free(4))).toBe(6);
  });

  it("runs 1 claude worker at 2 GB free", () => {
    expect(effectiveWorkerCount("claude", 4, free(2))).toBe(1);
  });

  it("uses the harness weights", () => {
    // (5.1 - 1.5) / weight
    expect(effectiveWorkerCount("claude", 10, free(5.1))).toBe(3);
    expect(effectiveWorkerCount("codex", 10, free(5.1))).toBe(6);
    expect(effectiveWorkerCount("opencode", 10, free(5.1))).toBe(6);
    expect(effectiveWorkerCount("pi", 10, free(5.1))).toBe(9);
  });

  it("never returns fewer than 1", () => {
    expect(effectiveWorkerCount("claude", 4, free(0))).toBe(1);
    expect(effectiveWorkerCount("pi", 4, free(1))).toBe(1);
    expect(effectiveWorkerCount("pi", 1, free(0.5))).toBe(1);
  });

  it("never returns more than maxWorkers", () => {
    expect(effectiveWorkerCount("pi", 2, free(64))).toBe(2);
    expect(effectiveWorkerCount("claude", 1, free(64))).toBe(1);
  });
});
