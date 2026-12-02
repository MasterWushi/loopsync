import { z } from "zod";
import type { LoopsyncConfig } from "../adapters/detector.js";
import type { RoleCapabilitiesResult } from "../config/builder-role.js";
import type { RoleConfig } from "../config/roles.js";
import { harnessNames, type HarnessName } from "../harnesses/index.js";
import type { FreeMemReader } from "../scheduler/ram.js";
import type { EngineReview, RunState, Task, TasksJson } from "../state/store.js";
import type { TelemetryContext } from "../telemetry/index.js";
import type { startTelemetryReceiver, TelemetryReceiver } from "../telemetry/receiver.js";
import type { LaunchCandidate } from "./fallback.js";

export const waveInputSchema = z
  .object({
    runId: z.string().min(1).optional(),
    harness: z.enum(harnessNames).optional(),
    /** Repeatable `--role` values: `<role>=<harness>:<model>[@<provider>]...`. */
    roles: z.array(z.string().min(1)).optional(),
    maxWorkers: z.coerce.number().int().positive().default(4),
    dryRun: z.boolean().default(false),
    /** Extra Markdown appended to the dynamic worker prompt suffix (for example a LOOPS.md body). */
    promptSuffix: z.string().optional(),
  })
  .strict();

export type WaveInput = z.infer<typeof waveInputSchema>;

export type WaveTaskStatus = "completed" | "failed" | "blocked" | "skipped";

/** Who ran an attempt. Recorded on every attempt event. */
export interface AttemptIdentity {
  harness: HarnessName;
  model: string;
  provider?: string;
}

export interface WaveTaskOutcome {
  taskId: string;
  status: WaveTaskStatus;
  reason?: string;
  commitSha?: string;
  failureHash?: string;
}

export interface WavePlanEntry {
  taskId: string;
  title: string;
  worktreePath: string;
  branch: string;
  argv: { cmd: string; args: string[]; env?: Record<string, string> };
}

export interface WaveVerifySummary {
  passed: boolean;
  sha: string;
  receiptPath: string;
}

export interface WaveResult {
  runId: string;
  wave: number | null;
  harness: HarnessName;
  dryRun: boolean;
  /** Workers run in parallel after the RAM scheduler clamps `maxWorkers`. */
  effectiveWorkers: number;
  candidate: { worktreePath: string; branch: string; baseSha: string };
  plan: WavePlanEntry[];
  tasks: WaveTaskOutcome[];
  integrated: string[];
  verify: WaveVerifySummary | null;
  /** Engine review verdict for this wave; absent when `review.mode` is `off`. */
  review?: EngineReview;
  currentWave: number;
  passed: boolean;
  action: "planned" | "none" | "advanced" | "failed" | "aborted";
  abortReason?: string;
  warnings: string[];
}

export interface WaveDeps {
  /** Delay between worker starts. Defaults to `wave.fanoutStaggerMs` from config. */
  staggerMs?: number;
  delay: (ms: number) => Promise<void>;
  /** Telemetry receiver factory; tests replace it to simulate a bind failure. */
  startTelemetryReceiver?: typeof startTelemetryReceiver;
  /** Free host RAM reader for the RAM scheduler. Defaults to `os.freemem`. */
  freeMem?: FreeMemReader;
}

/**
 * Every value `executeWave` uses after the prepare step. `prepareWave` builds it once the
 * run and candidate worktree are validated and the wave is ready to fan out.
 */
export interface PreparedWave {
  runId: string;
  repoRoot: string;
  tasksJson: TasksJson;
  state: RunState;
  candidatePath: string;
  inPlace: boolean;
  candidateBranch: string;
  preWaveSha: string;
  config: LoopsyncConfig;
  effectiveDeps: { staggerMs: number; delay: (ms: number) => Promise<void> };
  /** Builder role after harness capability clamping, including its warnings. */
  capped: RoleCapabilitiesResult;
  /** Ordered builder launch candidates: the capped builder role, then its fallbacks. */
  builderCandidates: LaunchCandidate[];
  /** Resolved reviewer role; the review step builds its own launch candidates from it. */
  reviewerRole: RoleConfig;
  builderIdentity: AttemptIdentity;
  builderHarness: HarnessName;
  model: string;
  provider?: string;
  runTelemetry: TelemetryContext;
  waveTelemetry: TelemetryContext;
  claudeTelemetryOn: boolean;
  telemetryContent: boolean;
  effectiveWorkers: number;
  baseResult: Pick<WaveResult, "runId" | "harness" | "dryRun" | "effectiveWorkers" | "candidate">;
  wave: number;
  runnable: Task[];
  startedAt: string;
  deadline: number;
  mcpConfigDir: string;
  timeoutSec: number;
  workerEntries: WorkerEntry[];
  direct: boolean;
}

/** `prepareWave` either finished the wave early or handed off everything the rest needs. */
export type PrepareWaveResult =
  | { kind: "done"; result: WaveResult }
  | { kind: "ready"; ctx: PreparedWave };

/** Claude worker telemetry for one wave; present only for harness claude with telemetry on. */
export interface ClaudeWorkerTelemetry {
  /** Null when the receiver could not bind: no OTLP env and no hooks settings. */
  receiver: TelemetryReceiver | null;
  runDir: string;
  content: boolean;
}

export interface WorkerEntry {
  task: Task;
  worktreePath: string;
  branch: string;
  prompt: string;
  logPath: string;
  /** Worker commits kept at `refs/loopsync/<runId>/<taskId>/a<attempt>` (set once saved). */
  savedRef?: string;
  /** True once the worker worktree was prepared and the harness was started. */
  launched?: boolean;
  /**
   * In-place single-task wave: the worker runs in the candidate itself (the user's linked
   * worktree) on its branch. loopsync never creates, removes, or deletes it.
   */
  direct?: boolean;
  /** `ls-remote` output for a direct worker's branch before launch; a change means a push. */
  remoteBaseline?: string;
}

export interface WorkerOutcome {
  task: Task;
  ok: boolean;
  commits: string[];
  commitSha?: string;
  changedPaths?: string[];
  reason?: string;
  failureHash?: string;
  excerpt?: string;
  /** Non-fatal notes, for example from tool pruning. */
  warnings?: string[];
  /** Post-exit worker guards that tripped. */
  guardTrips?: GuardTrip[];
  /** The failed attempt's dirty tree was committed so the next attempt can reuse it. */
  savedForRetry?: boolean;
}

export interface FailureRecord {
  taskId: string;
  failureHash: string;
}

/** Worker guards recorded as `guard.trip` events. */
export type WorkerGuard = "owned_path" | "protected_path" | "no_change" | "dirty" | "pushed";

export interface GuardTrip {
  guard: WorkerGuard;
  paths: string[];
}

/** What `applyFailures` decided for one failed task; becomes a `retry` or `circuit.abort` event. */
export interface FailureDecision {
  taskId: string;
  attempt: number;
  failureHash: string;
  decision: "retry" | "identical_failure_hash" | "max_retries";
}
