import { execFile } from "node:child_process";
import { chmod, mkdir, readdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { doctorVerdicts, runDoctor, type DoctorResult } from "../src/actions/doctor.js";
import { makeTempDir, removeTempDir } from "./helpers.js";

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const TSX = join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const CLI = join(REPO_ROOT, "src", "bin", "loopsync.ts");
const SRC = join(REPO_ROOT, "src");

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => removeTempDir(dir)));
});

interface Setup {
  dir: string;
  bin: string;
  home: string;
  userHome: string;
  env: NodeJS.ProcessEnv;
}

async function setup(): Promise<Setup> {
  const dir = await makeTempDir("loopsync-doctor-");
  tempDirs.push(dir);
  const bin = join(dir, "bin");
  const home = join(dir, "loopsync-home");
  const userHome = join(dir, "user-home");
  await mkdir(bin, { recursive: true });
  await mkdir(home, { recursive: true });
  await mkdir(userHome, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: userHome,
    LOOPSYNC_HOME: home,
    LOOPSYNC_CLAUDE_BIN: join(bin, "claude"),
    LOOPSYNC_CODEX_BIN: join(bin, "codex"),
    LOOPSYNC_PI_BIN: join(bin, "pi"),
  };
  return { dir, bin, home, userHome, env };
}

async function writeScript(path: string, body: string): Promise<void> {
  await writeFile(path, `#!/bin/sh\n${body}\n`, "utf8");
  await chmod(path, 0o755);
}

/**
 * Fake claude: records its env, runs `before`, prints one init line, then runs `after`
 * (default: wait to be stopped). Work that must happen runs in `before`, because doctor
 * stops the child as soon as it reads the init line.
 */
async function fakeClaude(s: Setup, initLine: string, after = "exec sleep 30", before = ""): Promise<void> {
  await writeScript(
    join(s.bin, "claude"),
    [
      `printf '%s\\n' "args=$*" "api=\${ANTHROPIC_API_KEY-unset}" "token=\${ANTHROPIC_AUTH_TOKEN-unset}" "base=\${ANTHROPIC_BASE_URL-unset}" > "${s.dir}/claude-env.txt"`,
      before,
      `echo 'not json'`,
      `printf '%s\\n' '${initLine}'`,
      after,
    ].join("\n")
  );
}

async function fakeCodex(s: Setup, output: string): Promise<void> {
  await writeScript(
    join(s.bin, "codex"),
    [
      `printf '%s\\n' "args=$*" "openai=\${OPENAI_API_KEY-unset}" "codex=\${CODEX_API_KEY-unset}" > "${s.dir}/codex-env.txt"`,
      `echo '${output}'`,
    ].join("\n")
  );
}

async function fakePi(s: Setup, withExtension: boolean): Promise<void> {
  await writeScript(join(s.bin, "pi"), "exit 0");
  if (withExtension) {
    const extensions = join(s.home, "pi-agent", "extensions");
    await mkdir(extensions, { recursive: true });
    await writeFile(join(extensions, "pi-opencode-go-cache.ts"), "export default {};\n", "utf8");
  }
}

function verdicts(result: DoctorResult): Record<string, string> {
  return Object.fromEntries(result.checks.map((check) => [check.id, check.verdict]));
}

function expectValidVerdicts(result: DoctorResult): void {
  for (const check of result.checks) {
    expect(doctorVerdicts).toContain(check.verdict);
    expect(check.detail.length).toBeGreaterThan(0);
  }
}

describe("doctor", () => {
  it("passes when apiKeySource is none and strips API keys from the claude env", async () => {
    const s = await setup();
    await fakeClaude(s, '{"type":"system","subtype":"init","apiKeySource":"none"}');
    await fakeCodex(s, "Logged in using ChatGPT");
    await fakePi(s, true);
    const result = await runDoctor({}, {
      ...s.env,
      ANTHROPIC_API_KEY: "sk-ant-secret",
      ANTHROPIC_AUTH_TOKEN: "tok-secret",
      ANTHROPIC_BASE_URL: "https://proxy.example.test",
      OPENAI_API_KEY: "sk-openai",
      CODEX_API_KEY: "sk-codex",
    });
    expect(verdicts(result)).toMatchObject({
      "claude-oauth": "pass",
      "codex-oauth": "pass",
      "pi-cache-extension": "pass",
      "role-orchestrator-binary": "pass",
      "role-orchestrator-oauth": "pass",
      "role-builder-binary": "pass",
      "role-builder-fallback-1-binary": "pass",
      "role-builder-oauth": "pass",
      "role-reviewer-oauth": "pass",
      "role-explore-oauth": "skipped",
      "reviewer-session": "pass",
      "claude-settings-unchanged": "skipped",
    });
    expect(result.ok).toBe(true);
    expectValidVerdicts(result);
    const claudeEnv = await readFile(join(s.dir, "claude-env.txt"), "utf8");
    expect(claudeEnv).toContain("args=-p ok --output-format stream-json --verbose --max-turns 1");
    expect(claudeEnv).not.toContain("--bare");
    expect(claudeEnv).toContain("api=unset");
    expect(claudeEnv).toContain("token=unset");
    expect(claudeEnv).toContain("base=https://proxy.example.test");
    const codexEnv = await readFile(join(s.dir, "codex-env.txt"), "utf8");
    expect(codexEnv).toContain("args=login status");
    expect(codexEnv).toContain("openai=unset");
    expect(codexEnv).toContain("codex=unset");
  }, 20_000);

  it("fails when apiKeySource is user and is blocked when the field is missing", async () => {
    const s = await setup();
    await fakeClaude(s, '{"type":"system","subtype":"init","apiKeySource":"user"}');
    const failed = await runDoctor({}, s.env);
    expect(verdicts(failed)["claude-oauth"]).toBe("fail");
    expect(failed.ok).toBe(false);
    expectValidVerdicts(failed);

    await fakeClaude(s, '{"type":"system","subtype":"init","model":"x"}');
    const blocked = await runDoctor({}, s.env);
    expect(verdicts(blocked)["claude-oauth"]).toBe("blocked");
    expectValidVerdicts(blocked);
  }, 20_000);

  it("stops a claude that ignores SIGINT with SIGTERM", async () => {
    const s = await setup();
    await fakeClaude(
      s,
      '{"type":"system","subtype":"init","apiKeySource":"none"}',
      "while true; do sleep 0.1; done",
      "trap '' INT"
    );
    const started = Date.now();
    const result = await runDoctor({}, s.env, { killGraceMs: 200 });
    expect(verdicts(result)["claude-oauth"]).toBe("pass");
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 20_000);

  it("reports an error when claude exits early or never prints the init line", async () => {
    const s = await setup();
    await writeScript(join(s.bin, "claude"), "echo hello\nexit 3");
    const exited = await runDoctor({}, s.env);
    expect(verdicts(exited)["claude-oauth"]).toBe("error");
    expect(exited.checks[0]?.detail).toContain("code 3");

    await writeScript(join(s.bin, "claude"), "exec sleep 30");
    const timedOut = await runDoctor({}, s.env, { timeoutMs: 200, killGraceMs: 200 });
    expect(verdicts(timedOut)["claude-oauth"]).toBe("error");
    expect(timedOut.checks[0]?.detail).toContain("200 ms");
  }, 20_000);

  it("escalates a codex probe that ignores SIGINT and SIGTERM to SIGKILL", async () => {
    const s = await setup();
    const pidFile = join(s.dir, "codex.pid");
    await writeScript(
      join(s.bin, "codex"),
      [`trap '' INT TERM`, `echo $$ > "${pidFile}"`, "while true; do sleep 0.1; done"].join("\n")
    );
    const started = Date.now();
    const result = await runDoctor({}, s.env, { timeoutMs: 300, killGraceMs: 100, termGraceMs: 100 });
    expect(verdicts(result)["codex-oauth"]).toBe("error");
    expect(result.checks.find((check) => check.id === "codex-oauth")?.detail).toContain("300 ms");
    expect(Date.now() - started).toBeLessThan(5_000);
    const pid = Number((await readFile(pidFile, "utf8")).trim());
    expect(() => process.kill(pid, 0)).toThrow();
  }, 20_000);

  it("skips harness checks whose binary is missing and fails role binary checks", async () => {
    const s = await setup();
    // Only the empty fake-bin directory on PATH, so no real harness can satisfy the role checks.
    const result = await runDoctor({}, { ...s.env, PATH: s.bin });
    expect(verdicts(result)).toMatchObject({
      "claude-oauth": "skipped",
      "codex-oauth": "skipped",
      "pi-cache-extension": "skipped",
      "role-orchestrator-binary": "fail",
      "role-orchestrator-oauth": "skipped",
      "role-builder-binary": "fail",
      "role-builder-fallback-1-binary": "fail",
      "role-reviewer-binary": "fail",
      "role-explore-binary": "fail",
      "claude-settings-unchanged": "skipped",
    });
    expect(result.ok).toBe(false);
    expectValidVerdicts(result);
  });

  it("appends role preflight checks for the resolved roles", async () => {
    const s = await setup();
    await fakeClaude(s, '{"type":"system","subtype":"init","apiKeySource":"none"}');
    await fakeCodex(s, "Logged in using ChatGPT");
    await fakePi(s, true);
    const result = await runDoctor({}, s.env);
    expect(verdicts(result)).toMatchObject({
      "role-orchestrator-binary": "pass",
      "role-orchestrator-oauth": "pass",
      "role-orchestrator-model": "skipped",
      "role-builder-binary": "pass",
      "role-builder-fallback-1-binary": "pass",
      "role-builder-oauth": "pass",
      "role-reviewer-binary": "pass",
      "role-reviewer-fallback-1-binary": "pass",
      "role-reviewer-oauth": "pass",
      "role-explore-binary": "pass",
      "role-explore-oauth": "skipped",
      "role-deslop-binary": "pass",
      "reviewer-session": "pass",
    });
    expect(result.checks.find((check) => check.id === "role-builder-model")?.detail).toContain("models.json");
    // The default reviewer is a claude role now, so its binary and OAuth come from claude.
    expect(result.checks.find((check) => check.id === "role-reviewer-binary")?.detail).toContain("claude found at");
    expect(result.checks.find((check) => check.id === "role-reviewer-oauth")?.detail).toContain("claude uses OAuth");
    expect(result.ok).toBe(true);
  }, 20_000);

  it("reports roles-resolve and skips role checks when role resolution fails", async () => {
    const s = await setup();
    await writeFile(join(s.home, "profiles.json"), JSON.stringify({ active: "missing", profiles: {} }), "utf8");
    const result = await runDoctor({ offline: true }, s.env);
    const resolveCheck = result.checks.find((check) => check.id === "roles-resolve");
    expect(resolveCheck?.verdict).toBe("error");
    expect(resolveCheck?.detail).toContain("missing");
    expect(result.checks.filter((check) => check.id.startsWith("role-"))).toEqual([]);
    expect(result.ok).toBe(false);
    expectValidVerdicts(result);
  });

  it("reuses the doctor OAuth probes instead of probing again for the preflight", async () => {
    const s = await setup();
    const claudeRuns = join(s.dir, "claude-runs.txt");
    const codexRuns = join(s.dir, "codex-runs.txt");
    await writeScript(
      join(s.bin, "claude"),
      [
        `printf 'run\\n' >> "${claudeRuns}"`,
        `printf '%s\\n' '{"type":"system","subtype":"init","apiKeySource":"none"}'`,
        "exec sleep 30",
      ].join("\n")
    );
    await writeScript(
      join(s.bin, "codex"),
      [`printf 'run\\n' >> "${codexRuns}"`, "echo 'Logged in using ChatGPT'"].join("\n")
    );
    await fakePi(s, true);
    const result = await runDoctor({}, s.env);
    expect(verdicts(result)).toMatchObject({
      "role-builder-oauth": "pass",
      "role-reviewer-oauth": "pass",
    });
    expect((await readFile(claudeRuns, "utf8")).trim().split("\n")).toHaveLength(1);
    expect((await readFile(codexRuns, "utf8")).trim().split("\n")).toHaveLength(1);
  }, 20_000);

  it("finds bare binary names on PATH", async () => {
    const s = await setup();
    await fakeCodex(s, "Logged in using an API key - sk-***");
    const result = await runDoctor({}, { ...s.env, LOOPSYNC_CODEX_BIN: "codex" });
    expect(verdicts(result)["codex-oauth"]).toBe("fail");
  });

  it("skips spawn checks when offline but still checks the Pi extension", async () => {
    const s = await setup();
    await fakeClaude(s, '{"type":"system","subtype":"init","apiKeySource":"none"}');
    await fakeCodex(s, "Logged in using ChatGPT");
    await fakePi(s, false);
    const result = await runDoctor({ offline: true }, s.env);
    expect(result.offline).toBe(true);
    expect(verdicts(result)).toMatchObject({
      "claude-oauth": "skipped",
      "codex-oauth": "skipped",
      "pi-cache-extension": "fail",
    });
    await expect(stat(join(s.dir, "claude-env.txt"))).rejects.toThrow();
    await expect(stat(join(s.dir, "codex-env.txt"))).rejects.toThrow();
  });

  it("checks that ~/.claude/settings.json mtime is unchanged across the run", async () => {
    const s = await setup();
    const settings = join(s.userHome, ".claude", "settings.json");
    await mkdir(join(s.userHome, ".claude"), { recursive: true });
    await writeFile(settings, "{}\n", "utf8");
    const old = new Date("2026-01-01T00:00:00Z");
    await utimes(settings, old, old);
    await fakeClaude(s, '{"type":"system","subtype":"init","apiKeySource":"none"}');
    const before = (await stat(settings)).mtimeMs;
    const unchanged = await runDoctor({}, s.env);
    expect(verdicts(unchanged)["claude-settings-unchanged"]).toBe("pass");
    expect((await stat(settings)).mtimeMs).toBe(before);

    await fakeClaude(
      s,
      '{"type":"system","subtype":"init","apiKeySource":"none"}',
      "exec sleep 30",
      `touch "${settings}"`
    );
    const touched = await runDoctor({}, s.env);
    expect(verdicts(touched)["claude-settings-unchanged"]).toBe("fail");
    expect(touched.ok).toBe(false);
  }, 20_000);

  it("runs from the CLI with --json", async () => {
    const s = await setup();
    await fakeClaude(s, '{"type":"system","subtype":"init","apiKeySource":"none"}');
    await fakeCodex(s, "Logged in using ChatGPT");
    await fakePi(s, true);
    const env = { ...s.env, PATH: `${s.bin}:${process.env.PATH ?? ""}`, LOOPSYNC_WORKER: "1" };
    const cli = (args: string[]) =>
      execFileAsync(process.execPath, [TSX, CLI, "doctor", ...args, "--json"], { env, cwd: s.dir });
    const passed = JSON.parse((await cli([])).stdout) as DoctorResult;
    expect(verdicts(passed)).toMatchObject({
      "claude-oauth": "pass",
      "codex-oauth": "pass",
      "role-orchestrator-binary": "pass",
      "role-reviewer-binary": "pass",
      "reviewer-session": "pass",
    });
    expectValidVerdicts(passed);

    const offline = JSON.parse((await cli(["--offline"])).stdout) as DoctorResult;
    expect(verdicts(offline)["claude-oauth"]).toBe("skipped");

    await fakeClaude(s, '{"type":"system","subtype":"init","apiKeySource":"user"}');
    const failure = await cli([]).then(
      () => {
        throw new Error("doctor should exit non-zero on a fail verdict");
      },
      (error: { code?: number; stdout?: string }) => error
    );
    expect(failure.code).toBe(1);
    const failed = JSON.parse(failure.stdout ?? "") as DoctorResult;
    expect(verdicts(failed)["claude-oauth"]).toBe("fail");
    expectValidVerdicts(failed);
    expect(await readdir(s.userHome)).toEqual([]);
  }, 60_000);
});

describe("global user config is never written", () => {
  async function sourceFiles(dir: string): Promise<string[]> {
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    return entries.filter((entry) => entry.isFile() && entry.name.endsWith(".ts")).map((entry) => join(entry.parentPath, entry.name));
  }

  /** Drop comment lines so doc comments that name the forbidden paths do not count. */
  function code(text: string): string {
    return text
      .split("\n")
      .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
      .join("\n");
  }

  it("src/ never builds a path to a forbidden global config file", async () => {
    const forbidden = [
      /\.claude\.json/,
      /\.codex\/config\.toml/,
      /["']config\.toml["']/,
      /\.pi\/agent/,
      /["']\.pi["']/,
      /["']\.codex["']/,
    ];
    const settingsPath = /["']\.claude["']\s*,\s*["']settings\.json["']|\.claude\/settings\.json/;
    const writes = /\b(writeFile|writeFileSync|appendFile|rename|copyFile|mkdir|rm|unlink|utimes|chmod|createWriteStream)\b/;
    const offenders: string[] = [];
    for (const file of await sourceFiles(SRC)) {
      const source = code(await readFile(file, "utf8"));
      for (const pattern of forbidden) {
        if (pattern.test(source)) offenders.push(`${file}: ${pattern}`);
      }
      // Only doctor reads ~/.claude/settings.json (its mtime), and doctor has no write call.
      if (settingsPath.test(source.replace(/"[^"\n]*~\/\.claude\/settings\.json[^"\n]*"/g, '""'))) {
        if (!file.endsWith(join("actions", "doctor.ts"))) offenders.push(`${file}: ~/.claude/settings.json`);
        if (writes.test(source)) offenders.push(`${file}: writes next to ~/.claude/settings.json`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
