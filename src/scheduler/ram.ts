import { freemem } from "node:os";
import type { HarnessName } from "../harnesses/types.js";

export const GB = 1024 ** 3;

/** Free host RAM kept in reserve before any worker slot is counted. */
export const RAM_RESERVE_BYTES = 1.5 * GB;

/** Estimated RAM per active worker slot, by harness. */
export const HARNESS_RAM_WEIGHT_BYTES: Record<HarnessName, number> = {
  pi: 0.4 * GB,
  codex: 0.6 * GB,
  claude: 1.2 * GB,
  opencode: 0.6 * GB,
};

/** Reads free host RAM in bytes. Tests inject a fixed value. */
export type FreeMemReader = () => number;

export const defaultFreeMem: FreeMemReader = () => freemem();

/**
 * Effective worker count:
 * clamp(floor((freeMem - 1.5 GB) / weight(harness)), 1, maxWorkers).
 */
export function effectiveWorkerCount(
  harness: HarnessName,
  maxWorkers: number,
  freeMem: FreeMemReader = defaultFreeMem
): number {
  const max = Math.max(1, Math.floor(maxWorkers));
  const free = freeMem();
  if (!Number.isFinite(free)) {
    return max;
  }
  // Small epsilon so exact multiples (4 GB free, 0.4 GB weight) are not lost to float error.
  const slots = Math.floor((free - RAM_RESERVE_BYTES) / HARNESS_RAM_WEIGHT_BYTES[harness] + 1e-9);
  return Math.min(max, Math.max(1, slots));
}
