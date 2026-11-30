import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { receiptAction } from "../src/actions/receipt.js";
import { writeReceipt, type VerificationReceipt } from "../src/state/store.js";
import { makeTempDir, removeTempDir } from "./helpers.js";

function makeReceipt(
  sha: string,
  runId: string,
  createdAt: string,
  wave?: number
): VerificationReceipt {
  return {
    sha,
    runId,
    ...(wave !== undefined ? { wave } : {}),
    createdAt,
    passed: true,
    drift: { status: "skipped", conflictedFiles: [], reason: "test" },
    tier1: [],
  };
}

describe("receipt action", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-receipt-");
    await writeReceipt(
      dir,
      "run-a",
      makeReceipt("aaaa1111", "run-a", "2026-01-01T00:00:00.000Z", 0)
    );
    await writeReceipt(
      dir,
      "run-b",
      makeReceipt("bbbb2222", "run-b", "2026-01-02T00:00:00.000Z", 0)
    );
    await writeReceipt(
      dir,
      "run-b",
      makeReceipt("cccc3333", "run-b", "2026-01-03T00:00:00.000Z", 2)
    );
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("returns the latest receipt across all runs by default", async () => {
    const result = await receiptAction.handler({}, { repoRoot: dir });

    expect(result.runId).toBe("run-b");
    expect(result.receipt.sha).toBe("cccc3333");
    expect(result.receipt.runId).toBe("run-b");
    expect(result.receiptPath).toContain("receipts/cccc3333.json");
    expect(result.markdown).toContain("| Commit |");
    expect(result.markdown).toContain("cccc3333");
  });

  it("returns every matching receipt newest first when all is true", async () => {
    const result = await receiptAction.handler({ all: true }, { repoRoot: dir });

    expect(result.receipt.sha).toBe("cccc3333");
    expect(result.receipts?.map((entry) => entry.receipt.sha)).toEqual([
      "cccc3333",
      "bbbb2222",
      "aaaa1111",
    ]);
    expect(result.receipts?.[0]?.markdown).toContain("cccc3333");

    const runFiltered = await receiptAction.handler(
      { runId: "run-b", all: true },
      { repoRoot: dir }
    );
    expect(runFiltered.receipts?.map((entry) => entry.receipt.sha)).toEqual([
      "cccc3333",
      "bbbb2222",
    ]);
  });

  it("omits the receipts list unless all is requested", async () => {
    const result = await receiptAction.handler({ runId: "run-b" }, { repoRoot: dir });

    expect(result.receipts).toBeUndefined();
  });

  it("selects a receipt by sha prefix inside one run", async () => {
    const result = await receiptAction.handler(
      { runId: "run-a", sha: "aaaa" },
      { repoRoot: dir }
    );

    expect(result.runId).toBe("run-a");
    expect(result.receipt.sha).toBe("aaaa1111");
  });

  it("filters receipts by wave", async () => {
    const waveZero = await receiptAction.handler(
      { runId: "run-b", wave: 0 },
      { repoRoot: dir }
    );
    expect(waveZero.receipt.sha).toBe("bbbb2222");

    const waveTwo = await receiptAction.handler(
      { runId: "run-b", wave: 2 },
      { repoRoot: dir }
    );
    expect(waveTwo.receipt.sha).toBe("cccc3333");
    expect(waveTwo.receipt.wave).toBe(2);
  });

  it("fails clearly when no receipt matches", async () => {
    await expect(
      receiptAction.handler({ runId: "run-a", sha: "ffff" }, { repoRoot: dir })
    ).rejects.toThrow(/No verification receipt found in run run-a matching sha ffff/);
    await expect(
      receiptAction.handler({ runId: "run-b", wave: 9 }, { repoRoot: dir })
    ).rejects.toThrow(/No verification receipt found in run run-b matching wave 9/);
  });

  it("fails clearly when no receipts exist", async () => {
    const empty = await makeTempDir("loopsync-receipt-empty-");
    try {
      await expect(receiptAction.handler({}, { repoRoot: empty })).rejects.toThrow(
        /No verification receipt found/
      );
    } finally {
      await removeTempDir(empty);
    }
  });
});
