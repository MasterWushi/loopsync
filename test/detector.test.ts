import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_LOOPSYNC_CONFIG,
  detectProject,
  findLoopsyncConfig,
  loadLoopsyncConfig,
} from "../src/adapters/detector.js";
import { makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

const pkgWithScripts = JSON.stringify({
  name: "fixture",
  scripts: {
    "format:check": "prettier --check .",
    lint: "eslint .",
    typecheck: "tsc --noEmit",
    test: "vitest run",
    build: "tsc",
  },
});

describe("detectProject", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-detect-");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("detects a pnpm Node project", async () => {
    await writeFixture(dir, "package.json", pkgWithScripts);
    await writeFixture(dir, "pnpm-lock.yaml", "");
    const detected = await detectProject(dir);
    expect(detected.ecosystem).toBe("node");
    expect(detected.packageManager).toBe("pnpm");
    expect(detected.checks.map((check) => check.id)).toEqual([
      "format",
      "lint",
      "typecheck",
      "test",
      "build",
    ]);
    expect(detected.checks.find((check) => check.id === "test")?.cmd).toBe("pnpm test");
  });

  it("detects a plain npm Node project", async () => {
    await writeFixture(dir, "package.json", pkgWithScripts);
    const detected = await detectProject(dir);
    expect(detected.packageManager).toBe("npm run");
    expect(detected.checks.find((check) => check.id === "test")?.cmd).toBe("npm run test");
  });

  it("detects bun from bun.lock", async () => {
    await writeFixture(dir, "package.json", pkgWithScripts);
    await writeFixture(dir, "bun.lock", "");
    const detected = await detectProject(dir);
    expect(detected.packageManager).toBe("bun");
    expect(detected.checks.find((check) => check.id === "lint")?.cmd).toBe("bun lint");
  });

  it("detects yarn from yarn.lock", async () => {
    await writeFixture(dir, "package.json", pkgWithScripts);
    await writeFixture(dir, "yarn.lock", "");
    const detected = await detectProject(dir);
    expect(detected.packageManager).toBe("yarn");
  });

  it("adds a vitest related quick command only for vitest projects", async () => {
    const vitestPkg = (test: string, dep: "devDependencies" | "dependencies" = "devDependencies") =>
      JSON.stringify({ name: "fixture", scripts: { test, lint: "eslint ." }, [dep]: { vitest: "^3" } });
    const quickOf = async () => {
      const detected = await detectProject(dir);
      expect(detected.checks.find((check) => check.id === "lint")?.quick).toBeUndefined();
      return detected.checks.find((check) => check.id === "test")?.quick;
    };

    await writeFixture(dir, "package.json", vitestPkg("vitest run"));
    expect(await quickOf()).toBe("npx vitest related --run {changedFiles}");
    await writeFixture(dir, "package.json", vitestPkg("vitest run --coverage", "dependencies"));
    expect(await quickOf()).toBe("npx vitest related --run {changedFiles}");

    await writeFixture(dir, "pnpm-lock.yaml", "");
    expect(await quickOf()).toBe("pnpm exec vitest related --run {changedFiles}");

    // vitest is installed, but the test script does not run it.
    await writeFixture(dir, "package.json", vitestPkg("jest"));
    expect(await quickOf()).toBeUndefined();
    // The test script runs vitest, but vitest is not a dependency.
    await writeFixture(dir, "package.json", pkgWithScripts);
    expect(await quickOf()).toBeUndefined();
  });

  it("uses the package manager's vitest runner for yarn and bun", async () => {
    const pkg = JSON.stringify({ scripts: { test: "vitest" }, devDependencies: { vitest: "3" } });
    await writeFixture(dir, "package.json", pkg);
    await writeFixture(dir, "yarn.lock", "");
    expect((await detectProject(dir)).checks[0]?.quick).toBe("yarn vitest related --run {changedFiles}");
    await writeFixture(dir, "bun.lockb", "");
    expect((await detectProject(dir)).checks[0]?.quick).toBe("bunx vitest related --run {changedFiles}");
  });

  it("detects Python with and without uv", async () => {
    await writeFixture(dir, "pyproject.toml", "[project]\nname = \"x\"\n");
    expect((await detectProject(dir)).ecosystem).toBe("python");
    await writeFixture(dir, "uv.lock", "");
    const withUv = await detectProject(dir);
    expect(withUv.packageManager).toBe("uv");
    expect(withUv.checks[0]?.cmd).toBe("uv run ruff check .");
  });

  it("detects Rust", async () => {
    await writeFixture(dir, "Cargo.toml", "[package]\nname = \"x\"\n");
    const detected = await detectProject(dir);
    expect(detected.ecosystem).toBe("rust");
    expect(detected.packageManager).toBe("cargo");
  });

  it("detects Go", async () => {
    await writeFixture(dir, "go.mod", "module example.com/x\n");
    const detected = await detectProject(dir);
    expect(detected.ecosystem).toBe("go");
    expect(detected.checks.map((check) => check.id)).toEqual(["lint", "test"]);
  });

  it("falls back to Make", async () => {
    await writeFixture(dir, "Makefile", "test:\n\techo ok\n");
    const detected = await detectProject(dir);
    expect(detected.ecosystem).toBe("make");
    expect(detected.checks).toEqual([
      { id: "test", cmd: "make test", timeoutSec: 300, required: true },
    ]);
  });

  it("lets loopsync.json override detection", async () => {
    await writeFixture(dir, "package.json", pkgWithScripts);
    await writeFixture(
      dir,
      "loopsync.json",
      JSON.stringify({
        verification: {
          tier1: [{ id: "custom", cmd: "echo custom", timeoutSec: 9, required: true }],
        },
      })
    );
    const detected = await detectProject(dir);
    expect(detected.ecosystem).toBe("custom");
    expect(detected.checks).toEqual([
      { id: "custom", cmd: "echo custom", timeoutSec: 9, required: true },
    ]);
    expect(detected.configPath).toBe(`${dir}/loopsync.json`);
  });

  it("lets loopsync.yaml override detection", async () => {
    await writeFixture(dir, "package.json", pkgWithScripts);
    await writeFixture(
      dir,
      "loopsync.yaml",
      [
        "version: 1",
        "verification:",
        "  tier1:",
        "    - id: yaml-lint",
        "      cmd: echo yaml",
        "      timeoutSec: 11",
        "      required: false",
      ].join("\n")
    );
    const detected = await detectProject(dir);
    expect(detected.ecosystem).toBe("custom");
    expect(detected.checks).toEqual([
      { id: "yaml-lint", cmd: "echo yaml", timeoutSec: 11, required: false },
    ]);
  });

  it("prefers loopsync.json when both config files exist", async () => {
    await writeFixture(
      dir,
      "loopsync.json",
      JSON.stringify({ verification: { tier1: [{ id: "json", cmd: "echo json" }] } })
    );
    await writeFixture(
      dir,
      "loopsync.yaml",
      "verification:\n  tier1:\n    - id: yaml\n      cmd: echo yaml\n"
    );
    const found = await findLoopsyncConfig(dir);
    expect(found?.format).toBe("json");
    const detected = await detectProject(dir);
    expect(detected.checks[0]?.id).toBe("json");
  });

  it("fills config defaults and normalizes check defaults", async () => {
    await writeFixture(
      dir,
      "loopsync.yaml",
      "guards:\n  lockfiles:\n    - custom.lock\nverification:\n  tier1:\n    - id: t\n      cmd: echo t\n"
    );
    const config = await loadLoopsyncConfig(dir);
    expect(config).not.toBeNull();
    expect(config?.project.defaultBranch).toBe("main");
    expect(config?.guards.lockfiles).toEqual(["custom.lock"]);
    expect(config?.guards.protectedPaths).toContain(".github/workflows/**");
    expect(config?.verification.tier1[0]).toEqual({
      id: "t",
      cmd: "echo t",
      timeoutSec: 180,
      required: true,
    });
    expect(config?.circuitBreakers.toolOutputMaxChars).toBe(4000);
  });

  it("parses an old config without verification.tier2", async () => {
    await writeFixture(
      dir,
      "loopsync.json",
      JSON.stringify({
        verification: { tier1: [{ id: "t", cmd: "echo t" }] },
      })
    );
    const config = await loadLoopsyncConfig(dir);
    expect(config?.verification.tier2).toEqual({
      enabled: false,
      readyTimeoutSec: 60,
      routes: ["/"],
      capture: ["aria-snapshot", "screenshot", "console-errors"],
      playwrightCmd: "playwright-cli",
      baselineDir: ".loopsync/baselines/tier2",
    });
  });

  it("fills every V2 section with disabled defaults for a V1 YAML config", async () => {
    await writeFixture(
      dir,
      "loopsync.yaml",
      ["version: 1", "verification:", "  tier1:", "    - id: t", "      cmd: echo t", ""].join("\n")
    );
    const config = await loadLoopsyncConfig(dir);
    expect(config?.wave.fanoutStaggerMs).toBe(5000);
    expect(config?.verification.tier2.enabled).toBe(false);
    expect(config?.review.mode).toBe("shadow");
    expect(config?.verification.extractor.enabled).toBe(false);
    expect(config?.harness.toolPruning).toMatchObject({
      enabled: false,
      threshold: 15,
      customTools: [],
    });
  });

  it("strips a retired verification block from old configs", async () => {
    const retiredKey = ["tier", "3"].join("");
    await writeFixture(
      dir,
      "loopsync.json",
      JSON.stringify({
        version: 1,
        verification: { [retiredKey]: { enabled: true, mode: "gated" } },
      })
    );
    const config = await loadLoopsyncConfig(dir);
    expect(config).not.toBeNull();
    expect(config?.review.mode).toBe("shadow");
    expect(config?.verification).not.toHaveProperty(retiredKey);
  });

  it("strips retired guard and budget keys from old configs", async () => {
    await writeFixture(
      dir,
      "loopsync.json",
      JSON.stringify({
        guards: {
          allowExternalPrCheckout: true,
          allowWorkerPush: true,
          maxDiffFiles: 7,
          maxDiffLines: 100,
          diffWarnRatio: 0.5,
        },
        circuitBreakers: { maxTurnsPerTask: 25 },
        roles: { builder: { model: "old-model", maxTurns: 40 } },
      })
    );
    const config = await loadLoopsyncConfig(dir);
    expect(config).not.toBeNull();
    expect(config?.roles?.builder).toEqual({ model: "old-model" });
    expect(config?.guards).not.toHaveProperty("allowExternalPrCheckout");
    expect(config?.guards).not.toHaveProperty("allowWorkerPush");
    expect(config?.guards).not.toHaveProperty("maxDiffFiles");
    expect(config?.guards).not.toHaveProperty("maxDiffLines");
    expect(config?.guards).not.toHaveProperty("diffWarnRatio");
    expect(config?.circuitBreakers).not.toHaveProperty("maxTurnsPerTask");
    expect(config?.circuitBreakers.maxTaskWallClockSec).toBe(900);
  });

  it("returns null when no config exists", async () => {
    expect(await loadLoopsyncConfig(dir)).toBeNull();
    expect(DEFAULT_LOOPSYNC_CONFIG.circuitBreakers.maxTaskWallClockSec).toBe(900);
  });

  it("rejects invalid config", async () => {
    await writeFixture(
      dir,
      "loopsync.json",
      JSON.stringify({ circuitBreakers: { maxTaskWallClockSec: -1 } })
    );
    await expect(loadLoopsyncConfig(dir)).rejects.toThrow(/Invalid loopsync config/);
  });

  it("defaults telemetry to enabled without content or export, and no model", () => {
    expect(DEFAULT_LOOPSYNC_CONFIG.telemetry).toEqual({ enabled: true, content: false });
    expect(DEFAULT_LOOPSYNC_CONFIG.harness.model).toBeUndefined();
  });

  it("accepts telemetry settings and harness.model", async () => {
    await writeFixture(
      dir,
      "loopsync.json",
      JSON.stringify({
        harness: { model: "claude-opus-5-5" },
        telemetry: {
          content: true,
          export: { endpoint: "https://otel.example.com/v1", headers: { "x-key": "v" } },
        },
      })
    );
    const config = await loadLoopsyncConfig(dir);
    expect(config?.harness.model).toBe("claude-opus-5-5");
    expect(config?.telemetry).toEqual({
      enabled: true,
      content: true,
      export: { endpoint: "https://otel.example.com/v1", headers: { "x-key": "v" } },
    });
  });

  it.each([
    { telemetry: { enabled: "yes" } },
    { telemetry: { content: 1 } },
    { telemetry: { export: { endpoint: "not a url" } } },
    { telemetry: { export: { headers: { "x-key": 5 } } } },
    { harness: { model: "" } },
    { harness: { model: 42 } },
  ])("rejects invalid telemetry or model config %j", async (raw) => {
    await writeFixture(dir, "loopsync.json", JSON.stringify(raw));
    await expect(loadLoopsyncConfig(dir)).rejects.toThrow(/Invalid loopsync config/);
  });
});
