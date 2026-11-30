import { readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";
import { defineAction } from "./define-action.js";
import {
  listRunIds,
  receiptSchema,
  readJsonFile,
  renderReceiptMarkdown,
  runDirectory,
  runsRoot,
  type VerificationReceipt,
} from "../state/store.js";

export const receiptInputSchema = z
  .object({
    runId: z.string().min(1).optional(),
    sha: z.string().min(1).optional(),
    wave: z.number().int().nonnegative().optional(),
    /** Return every matching receipt (newest first) in `receipts`, not just the newest. */
    all: z.boolean().default(false),
  })
  .strict();

export interface ReceiptEntry {
  runId: string;
  receiptPath: string;
  receipt: VerificationReceipt;
  markdown: string;
}

export interface ReceiptResult extends ReceiptEntry {
  /** Every matching receipt, newest first. Present only when `all` is true. */
  receipts?: ReceiptEntry[];
}

interface ReceiptCandidate {
  runId: string;
  path: string;
  mtimeMs: number;
  receipt: VerificationReceipt;
}

async function collectReceipts(repoRoot: string, runId?: string): Promise<ReceiptCandidate[]> {
  const runIds = runId ? [runId] : await listRunIds(repoRoot);
  const candidates: ReceiptCandidate[] = [];
  for (const candidateRunId of runIds) {
    const receiptsDir = join(runDirectory(repoRoot, candidateRunId), "receipts");
    let names: string[];
    try {
      names = await readdir(receiptsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      throw error;
    }
    for (const name of names.filter((entry) => entry.endsWith(".json")).sort()) {
      const path = join(receiptsDir, name);
      try {
        const [receipt, info] = await Promise.all([
          readJsonFile(path, receiptSchema),
          stat(path),
        ]);
        candidates.push({ runId: candidateRunId, path, mtimeMs: info.mtimeMs, receipt });
      } catch {
        // A corrupt receipt must not hide the rest; skip it.
      }
    }
  }
  return candidates;
}

function matchesFilters(
  candidate: ReceiptCandidate,
  filter: z.infer<typeof receiptInputSchema>
): boolean {
  if (filter.sha) {
    const prefix = filter.sha.toLowerCase();
    const fileSha = basename(candidate.path, ".json").toLowerCase();
    if (!candidate.receipt.sha.toLowerCase().startsWith(prefix) && !fileSha.startsWith(prefix)) {
      return false;
    }
  }
  if (filter.wave !== undefined && candidate.receipt.wave !== filter.wave) {
    return false;
  }
  return true;
}

function receiptTime(candidate: ReceiptCandidate): number {
  const created = Date.parse(candidate.receipt.createdAt);
  return Number.isFinite(created) ? created : candidate.mtimeMs;
}

function toEntry(candidate: ReceiptCandidate): ReceiptEntry {
  return {
    runId: candidate.runId,
    receiptPath: candidate.path,
    receipt: candidate.receipt,
    markdown: renderReceiptMarkdown(candidate.receipt),
  };
}

export const receiptAction = defineAction({
  name: "receipt",
  description:
    "Load a verification receipt by run, commit sha prefix, or wave, and render it as Markdown. " +
    "With all true, return every matching receipt newest first.",
  inputSchema: receiptInputSchema,
  async handler(input, ctx): Promise<ReceiptResult> {
    const candidates = await collectReceipts(ctx.repoRoot, input.runId);
    const matched = candidates
      .filter((candidate) => matchesFilters(candidate, input))
      .sort(
        (left, right) => receiptTime(right) - receiptTime(left) || right.mtimeMs - left.mtimeMs
      );
    const best = matched[0];
    if (!best) {
      const filters: string[] = [];
      if (input.sha) {
        filters.push(`sha ${input.sha}`);
      }
      if (input.wave !== undefined) {
        filters.push(`wave ${input.wave}`);
      }
      const scope = input.runId
        ? `run ${input.runId}`
        : `runs under ${runsRoot(ctx.repoRoot)}`;
      throw new Error(
        `No verification receipt found in ${scope}` +
          `${filters.length > 0 ? ` matching ${filters.join(" and ")}` : ""}.`
      );
    }
    return {
      ...toEntry(best),
      ...(input.all ? { receipts: matched.map(toEntry) } : {}),
    };
  },
});
