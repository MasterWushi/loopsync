import { describe, expect, it, vi } from "vitest";
import {
  AUTH_FAILURE_PATTERN,
  isAuthFailure,
  launchWithFallback,
  type LaunchCandidate,
} from "../src/engine/fallback.js";
import type { HarnessResult } from "../src/harnesses/types.js";

function makeResult(overrides: Partial<HarnessResult> = {}): HarnessResult {
  return {
    exitCode: 0,
    durationMs: 42,
    timedOut: false,
    logPath: "/tmp/harness.log",
    excerpt: "",
    ...overrides,
  };
}

const CLAUDE: LaunchCandidate = { harness: "claude", model: "deepseek-v4.1-flash" };
const PI: LaunchCandidate = {
  harness: "pi",
  model: "deepseek-v4.1-flash",
  provider: "opencode-go",
};

describe("isAuthFailure", () => {
  it("matches auth text case-insensitively in the excerpt", () => {
    expect(isAuthFailure(makeResult({ exitCode: 1, excerpt: "Not logged in. Run `/login`." }))).toBe(true);
    expect(isAuthFailure(makeResult({ exitCode: 1, excerpt: "AUTHENTICATION REQUIRED" }))).toBe(true);
    expect(isAuthFailure(makeResult({ exitCode: 1, excerpt: "invalid api key" }))).toBe(true);
  });

  it("matches auth text in stdout when the excerpt is empty", () => {
    expect(isAuthFailure(makeResult({ exitCode: 1, stdout: "Error: OAuth token has expired" }))).toBe(true);
  });

  it("is false on a successful exit even when auth text appears", () => {
    expect(isAuthFailure(makeResult({ exitCode: 0, excerpt: "not logged in" }))).toBe(false);
  });

  it("is false for ordinary task failures", () => {
    expect(isAuthFailure(makeResult({ exitCode: 2, excerpt: "TypeError: undefined is not a function" }))).toBe(false);
    expect(isAuthFailure(makeResult({ exitCode: 1, excerpt: "tests failed" }))).toBe(false);
  });

  it("is false when the run timed out, even with auth text", () => {
    expect(
      isAuthFailure(makeResult({ exitCode: 124, timedOut: true, excerpt: "not logged in" })),
    ).toBe(false);
  });

  it("exposes the pattern with the case-insensitive flag", () => {
    expect(AUTH_FAILURE_PATTERN.flags).toContain("i");
  });
});

describe("launchWithFallback", () => {
  it("returns the first candidate when it succeeds", async () => {
    const launch = vi.fn(async () => makeResult({ exitCode: 0 }));
    const outcome = await launchWithFallback([CLAUDE, PI], launch);

    expect(outcome.candidate).toBe(CLAUDE);
    expect(outcome.result.exitCode).toBe(0);
    expect(outcome.attempts).toEqual([{ candidate: CLAUDE, outcome: "ok" }]);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(launch).toHaveBeenCalledWith(CLAUDE);
  });

  it("moves to the next candidate when the first throws (launch error)", async () => {
    const launch = vi.fn(async (candidate: LaunchCandidate) => {
      if (candidate.harness === "claude") throw new Error("spawn claude ENOENT");
      return makeResult({ exitCode: 0 });
    });

    const outcome = await launchWithFallback([CLAUDE, PI], launch);

    expect(outcome.candidate).toBe(PI);
    expect(outcome.attempts).toHaveLength(2);
    expect(outcome.attempts[0]).toEqual({
      candidate: CLAUDE,
      outcome: "launch_error",
      reason: "spawn claude ENOENT",
    });
    expect(outcome.attempts[1]).toEqual({ candidate: PI, outcome: "ok" });
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it("moves to the next candidate after an auth failure", async () => {
    const launch = vi.fn(async (candidate: LaunchCandidate) => {
      if (candidate.harness === "claude") {
        return makeResult({ exitCode: 1, excerpt: "Please run `claude login` to continue." });
      }
      return makeResult({ exitCode: 0 });
    });

    const outcome = await launchWithFallback([CLAUDE, PI], launch);

    expect(outcome.candidate).toBe(PI);
    expect(outcome.attempts[0]?.outcome).toBe("auth_failure");
    expect(outcome.attempts[0]?.reason).toContain("claude login");
    expect(outcome.attempts[1]).toEqual({ candidate: PI, outcome: "ok" });
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it("returns a non-auth task failure without trying the next candidate", async () => {
    const launch = vi.fn(async () =>
      makeResult({ exitCode: 2, excerpt: "worker report missing" }),
    );

    const outcome = await launchWithFallback([CLAUDE, PI], launch);

    expect(outcome.candidate).toBe(CLAUDE);
    expect(outcome.result.exitCode).toBe(2);
    expect(outcome.attempts).toEqual([
      { candidate: CLAUDE, outcome: "task_failure", reason: "worker report missing" },
    ]);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it("throws with every attempt when all candidates fail to launch or authenticate", async () => {
    const launch = vi.fn(async (candidate: LaunchCandidate) => {
      if (candidate.harness === "claude") throw new Error("spawn claude ENOENT");
      if (candidate.harness === "pi") {
        return makeResult({ exitCode: 1, excerpt: "unauthorized" });
      }
      return makeResult({ exitCode: 1, excerpt: "credentials missing" });
    });

    const error = await launchWithFallback(
      [CLAUDE, PI, { harness: "opencode", model: "deepseek-v4.1-flash" }],
      launch,
    ).catch((caught: unknown) => caught as Error);

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/^All harness candidates failed to launch or authenticate/);
    expect(error.message).toContain("claude/deepseek-v4.1-flash");
    expect(error.message).toContain("spawn claude ENOENT");
    expect(error.message).toContain("pi/deepseek-v4.1-flash");
    expect(error.message).toContain("unauthorized");
    expect(error.message).toContain("opencode/deepseek-v4.1-flash");
    expect(error.message).toContain("credentials missing");
  });

  it("returns a timed-out run as a task failure instead of falling back", async () => {
    const launch = vi.fn(async () =>
      makeResult({ exitCode: 124, timedOut: true, excerpt: "not logged in" }),
    );

    const outcome = await launchWithFallback([CLAUDE, PI], launch);

    expect(outcome.candidate).toBe(CLAUDE);
    expect(outcome.attempts[0]?.outcome).toBe("task_failure");
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it("throws when the candidate list is empty", async () => {
    const launch = vi.fn(async () => makeResult());
    await expect(launchWithFallback([], launch)).rejects.toThrow(/at least one candidate/);
    expect(launch).not.toHaveBeenCalled();
  });
});
