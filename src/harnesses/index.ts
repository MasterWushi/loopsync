import { claudeHarness } from "./claude.js";
import { codexHarness } from "./codex.js";
import { opencodeHarness } from "./opencode.js";
import { piHarness } from "./pi.js";
import { harnessNames, type Harness, type HarnessName } from "./types.js";

export { harnessNames } from "./types.js";
export type { Harness, HarnessLaunchOptions, HarnessName, HarnessResult } from "./types.js";

const registry: Record<HarnessName, Harness> = {
  claude: claudeHarness,
  codex: codexHarness,
  pi: piHarness,
  opencode: opencodeHarness,
};

export function getHarness(name: string): Harness {
  const harness = (registry as Record<string, Harness | undefined>)[name];
  if (!harness) {
    throw new Error(`Unknown harness ${JSON.stringify(name)}. Expected one of: ${harnessNames.join(", ")}.`);
  }
  return harness;
}

export function listHarnesses(): HarnessName[] {
  return [...harnessNames];
}
