import { defineAction } from "./define-action.js";
import { executeWave } from "../engine/graph.js";
import { waveInputSchema } from "../engine/types.js";

export { executeWave };
export { DEFAULT_WAVE_DEPS } from "../engine/util.js";
export { runWorkers } from "../engine/steps/build.js";
export { waveInputSchema };
export type {
  WaveInput,
  WaveDeps,
  WorkerEntry,
  WaveResult,
  WaveTaskOutcome,
  WavePlanEntry,
  WaveVerifySummary,
  WaveTaskStatus,
} from "../engine/types.js";

export const waveAction = defineAction({
  name: "wave",
  description:
    "Run one wave: fan out pending tasks to harness workers, integrate successful work, and verify the candidate.",
  inputSchema: waveInputSchema,
  handler: (input, ctx) => executeWave(waveInputSchema.parse(input), ctx),
});
