import { mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { probeAction } from "../src/actions/probe.js";
import { verifyAction } from "../src/actions/verify.js";
import { loadProjectAdapter } from "../src/adapters/plugin-loader.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

const adapterModule = `
function result(id, command, exitCode, ctx) {
  return {
    id,
    command,
    exitCode,
    durationMs: 1,
    passed: exitCode === 0,
    truncated: false,
    originalLines: 0,
    originalChars: 0,
    headTailExcerpt: id + " excerpt",
    fullLogPath: ctx.artifactDir + "/" + id + ".log",
  };
}

export default {
  name: "fixture-adapter",
  async detect() { return 9; },
  async validate(ctx) { return [result("adapter-validate", "validate", 0, ctx)]; },
  async test(ctx, scope) { return [result("adapter-test", "test " + scope, 0, ctx)]; },
  async build(ctx) { return result("adapter-build", "build", 0, ctx); },
};
`;

describe("project adapter plugin loader", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-adapter-");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("loads a .mjs adapter default export", async () => {
    await writeFixture(dir, "adapter.mjs", adapterModule);
    const adapter = await loadProjectAdapter(dir, "adapter.mjs");
    expect(adapter.name).toBe("fixture-adapter");
    expect(await adapter.detect(dir)).toBe(9);
  });

  it("loads a .ts adapter through native type stripping", async () => {
    await writeFixture(
      dir,
      "typed-adapter.ts",
      [
        "interface AdapterName { name: string; }",
        'const named: AdapterName = { name: "ts-adapter" };',
        "export default {",
        "  ...named,",
        "  async detect(): Promise<number> { return 3; },",
        "  async validate(): Promise<never[]> { return []; },",
        "  async test(): Promise<never[]> { return []; },",
        "};",
        "",
      ].join("\n")
    );

    const adapter = await loadProjectAdapter(dir, "typed-adapter.ts");
    expect(adapter.name).toBe("ts-adapter");
  });

  it("names the Node version when a .ts adapter cannot be imported", async () => {
    await writeFixture(
      dir,
      "enum-adapter.ts",
      [
        "enum Mode { A }",
        "export default {",
        "  name: Mode.A,",
        "  async detect() { return 0; },",
        "  async validate() { return []; },",
        "  async test() { return []; },",
        "};",
        "",
      ].join("\n")
    );

    const versionPattern = new RegExp(`Node ${process.version.replaceAll(".", "\\.")}`);
    await expect(loadProjectAdapter(dir, "enum-adapter.ts")).rejects.toThrow(versionPattern);
  });

  it("rejects adapter paths that escape the repo root", async () => {
    const repo = join(dir, "repo");
    await mkdir(repo, { recursive: true });
    await writeFixture(dir, "outside.mjs", "export default {};\n");

    await expect(loadProjectAdapter(repo, "../outside.mjs")).rejects.toThrow(
      /escapes repository root/
    );
    await expect(loadProjectAdapter(repo, join(dir, "outside.mjs"))).rejects.toThrow(
      /escapes repository root/
    );
  });

  it("rejects symlinks that resolve outside the repo root", async () => {
    const repo = join(dir, "repo");
    await mkdir(repo, { recursive: true });
    await writeFixture(dir, "outside.mjs", "export default {};\n");
    await symlink(join(dir, "outside.mjs"), join(repo, "linked.mjs"));

    await expect(loadProjectAdapter(repo, "linked.mjs")).rejects.toThrow(
      /resolves outside repository root/
    );
  });

  it("rejects missing files, wrong extensions, and invalid adapter shapes", async () => {
    await expect(loadProjectAdapter(dir, "missing.mjs")).rejects.toThrow(/not found/);
    await writeFixture(dir, "adapter.txt", "export default {};\n");
    await expect(loadProjectAdapter(dir, "adapter.txt")).rejects.toThrow(/must be a .js, .mjs, or .ts/);

    await writeFixture(dir, "bad.mjs", 'export default { name: "", detect: 1 };\n');
    await expect(loadProjectAdapter(dir, "bad.mjs")).rejects.toThrow(
      /Invalid ProjectAdapter default export/
    );
  });
});

describe("project adapter verification", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-adapter-verify-");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("uses adapter results for verify and probe instead of config Tier 1", async () => {
    await writeFixture(dir, "adapter.mjs", adapterModule);
    await writeFixture(
      dir,
      "loopsync.json",
      JSON.stringify({
        project: { adapter: "adapter.mjs" },
        verification: {
          tier1: [{ id: "must-not-run", cmd: "exit 9", timeoutSec: 10, required: true }],
        },
      })
    );
    await initRepo(dir);
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "adapter fixture");

    const result = await verifyAction.handler({ skipDrift: true }, { repoRoot: dir });
    expect(result.passed).toBe(true);
    expect(result.tier1.map((check) => check.id)).toEqual([
      "adapter-validate",
      "adapter-test",
      "adapter-build",
    ]);
    expect(result.tier1.find((check) => check.id === "adapter-test")?.cmd).toBe("test affected");

    const probe = await probeAction.handler({}, { repoRoot: dir });
    expect(probe.ecosystem).toBe("custom");
    expect(probe.checks).toEqual([]);
    expect(probe.adapter).toEqual({
      name: "fixture-adapter",
      path: "adapter.mjs",
      score: 9,
    });
  });
});
