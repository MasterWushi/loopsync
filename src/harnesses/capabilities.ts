import type { HarnessCapabilities } from "./types.js";

/** Reasoning efforts `gpt-6.2-sol` accepts through Codex (it rejects `none`). */
export const CODEX_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"] as const;

/** Reasoning efforts the Claude Code CLI accepts through `--effort`. */
export const CLAUDE_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

/** Reasoning efforts Pi accepts through `--thinking`. */
export const PI_REASONING_EFFORTS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export const CLAUDE_CAPABILITIES: HarnessCapabilities = {
  supportsReasoningEffort: true,
  allowedReasoningEfforts: [...CLAUDE_REASONING_EFFORTS],
  supportsNativeReadOnlySandbox: false,
  supportsJsonSchema: true,
  authLane: "oauth_cli",
};

export const CODEX_CAPABILITIES: HarnessCapabilities = {
  supportsReasoningEffort: true,
  allowedReasoningEfforts: [...CODEX_REASONING_EFFORTS],
  supportsNativeReadOnlySandbox: true,
  supportsJsonSchema: true,
  authLane: "oauth_cli",
};

export const PI_CAPABILITIES: HarnessCapabilities = {
  supportsReasoningEffort: true,
  allowedReasoningEfforts: [...PI_REASONING_EFFORTS],
  supportsNativeReadOnlySandbox: false,
  supportsJsonSchema: false,
  authLane: "oauth_cli",
};

export const OPENCODE_CAPABILITIES: HarnessCapabilities = {
  supportsReasoningEffort: false,
  allowedReasoningEfforts: [],
  supportsNativeReadOnlySandbox: false,
  supportsJsonSchema: false,
  authLane: "oauth_cli",
};

export interface ReasoningEffortCheck {
  /** The effort to pass on, or undefined when it was absent or dropped. */
  reasoningEffort?: string;
  /** Set when a requested effort was dropped. */
  warning?: string;
}

/**
 * Keep `reasoningEffort` only when the harness accepts it. An unsupported value is dropped
 * with a warning instead of failing the launch.
 */
export function dropUnsupportedReasoningEffort(
  capabilities: HarnessCapabilities,
  reasoningEffort: string | undefined,
  harness = "harness"
): ReasoningEffortCheck {
  if (reasoningEffort === undefined || reasoningEffort === "") {
    return {};
  }
  if (
    capabilities.supportsReasoningEffort &&
    capabilities.allowedReasoningEfforts.includes(reasoningEffort)
  ) {
    return { reasoningEffort };
  }
  const allowed = capabilities.supportsReasoningEffort
    ? `allowed: ${capabilities.allowedReasoningEfforts.join(", ")}`
    : "it has no reasoning effort setting";
  return {
    warning: `Dropped reasoningEffort ${JSON.stringify(reasoningEffort)} for ${harness} (${allowed}).`,
  };
}
