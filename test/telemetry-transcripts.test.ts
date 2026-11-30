import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { flushTelemetry, telemetryStreamPath } from "../src/telemetry/index.js";
import {
  claudeProjectsRoots,
  copyTranscripts,
  transcriptsDirectory,
} from "../src/telemetry/transcripts.js";
import type { TelemetryContext } from "../src/telemetry/writer.js";
import { makeTempDir, removeTempDir } from "./helpers.js";

const RUN_ID = "run-t";

describe("copyTranscripts", () => {
  let dir: string;
  let projects: string;
  let outside: string;
  let ctx: TelemetryContext;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-transcripts-");
    projects = join(dir, "claude", "projects");
    outside = join(dir, "elsewhere");
    await mkdir(join(projects, "p"), { recursive: true });
    await mkdir(outside, { recursive: true });
    ctx = { repoRoot: join(dir, "repo"), runId: RUN_ID, taskId: "T1", attempt: 1 };
  });

  afterEach(async () => {
    await flushTelemetry();
    await removeTempDir(dir);
  });

  async function events(): Promise<Record<string, unknown>[]> {
    await flushTelemetry();
    const text = await readFile(telemetryStreamPath(ctx.repoRoot, RUN_ID, "events"), "utf8").catch(
      () => ""
    );
    return text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  it("uses $CLAUDE_CONFIG_DIR/projects and ~/.claude/projects as roots", () => {
    expect(claudeProjectsRoots({ CLAUDE_CONFIG_DIR: "/cfg" })).toEqual([
      "/cfg/projects",
      join(homedir(), ".claude", "projects"),
    ]);
    expect(claudeProjectsRoots({})).toEqual([join(homedir(), ".claude", "projects")]);
  });

  it("copies a transcript inside the projects directory", async () => {
    const path = join(projects, "p", "s1.jsonl");
    await writeFile(path, '{"text":"hello"}\n');
    const copied = await copyTranscripts(
      ctx,
      [{ sessionId: "s1", path, source: "transcript_path" }],
      { allowedRoots: [projects] }
    );
    expect(copied).toEqual([join(transcriptsDirectory(ctx.repoRoot, RUN_ID), "T1-a1-s1.jsonl")]);
    expect(await readFile(copied[0] ?? "", "utf8")).toBe('{"text":"hello"}\n');
    expect((await events()).some((event) => event.kind === "transcript.rejected")).toBe(false);
  });

  it("redacts the telemetry token and the OTLP headers value from a copy", async () => {
    const token = "ab".repeat(32);
    const headers = `x-loopsync-token=${token}`;
    const path = join(projects, "p", "s2.jsonl");
    await writeFile(
      path,
      `{"out":"LOOPSYNC_TELEMETRY_TOKEN=${token}"}\n{"out":"OTEL_EXPORTER_OTLP_HEADERS=${headers}"}\n`
    );
    const copied = await copyTranscripts(
      ctx,
      [{ sessionId: "s2", path, source: "transcript_path" }],
      {
        allowedRoots: [projects],
        env: { LOOPSYNC_TELEMETRY_TOKEN: token, OTEL_EXPORTER_OTLP_HEADERS: headers },
      }
    );
    expect(copied).toHaveLength(1);
    const text = await readFile(copied[0] ?? "", "utf8");
    expect(text).not.toContain(token);
    expect(text).toContain("[REDACTED:telemetry-token]");
    expect(text).toContain("[REDACTED:otlp-headers]");
  });

  it("rejects a transcript outside the projects directory", async () => {
    const path = join(outside, "secret.jsonl");
    await writeFile(path, "private\n");
    const copied = await copyTranscripts(
      ctx,
      [{ sessionId: "s1", path, source: "transcript_path" }],
      { allowedRoots: [projects] }
    );
    expect(copied).toEqual([]);
    await expect(readdir(transcriptsDirectory(ctx.repoRoot, RUN_ID))).rejects.toThrow();
    expect((await events()).find((event) => event.kind === "transcript.rejected")).toMatchObject({
      taskId: "T1",
      attempt: 1,
      path,
      source: "transcript_path",
    });
  });

  it("rejects a symlink inside the projects directory that points outside", async () => {
    const target = join(outside, "secret.jsonl");
    await writeFile(target, "private\n");
    const link = join(projects, "p", "link.jsonl");
    await symlink(target, link);
    const copied = await copyTranscripts(
      ctx,
      [{ sessionId: "s1", path: link, source: "agent_transcript_path" }],
      { allowedRoots: [projects] }
    );
    expect(copied).toEqual([]);
    expect((await events()).find((event) => event.kind === "transcript.rejected")).toMatchObject({
      path: link,
      source: "agent_transcript_path",
    });
  });

  it("rejects a path that climbs out with ..", async () => {
    const path = join(outside, "secret.jsonl");
    await writeFile(path, "private\n");
    const copied = await copyTranscripts(
      ctx,
      [{ sessionId: "s1", path: join(projects, "..", "..", "elsewhere", "secret.jsonl"), source: "transcript_path" }],
      { allowedRoots: [projects] }
    );
    expect(copied).toEqual([]);
  });

  it("still writes transcript.missing for a file that does not exist", async () => {
    const path = join(projects, "p", "gone.jsonl");
    const copied = await copyTranscripts(
      ctx,
      [{ sessionId: "s1", path, source: "transcript_path" }],
      { allowedRoots: [projects] }
    );
    expect(copied).toEqual([]);
    expect((await events()).find((event) => event.kind === "transcript.missing")).toMatchObject({
      path,
      code: "ENOENT",
    });
  });
});
