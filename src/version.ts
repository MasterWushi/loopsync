import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The package root. Both `src/version.ts` (tsx, vitest) and `dist/version.js`
 * (build) are exactly one directory below it.
 */
export function packageRoot(): string {
  return dirname(dirname(fileURLToPath(import.meta.url)));
}

function readPackageVersion(): string {
  try {
    const raw = readFileSync(join(packageRoot(), "package.json"), "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // A broken install must still start; the update system reports the mismatch.
  }
  return "0.0.0";
}

/** Version of the running code, read from the package root `package.json` at runtime. */
export const VERSION = readPackageVersion();
