import { availableParallelism } from "node:os";
import { configDefaults, defineConfig } from "vitest/config";

function maxWorkers(): number {
  const raw = process.env.LOOPSYNC_TEST_MAX_WORKERS?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
  // Half the logical CPUs approximates physical cores on SMT machines and runs faster here.
  return Math.max(1, Math.floor(availableParallelism() / 2));
}

export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, ".claude/**", ".loopsync/**"],
    setupFiles: ["./test/setup/orphan-watchdog.ts", "./test/setup/loopsync-home.ts"],
    maxWorkers: maxWorkers(),
  },
});
