import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const watchdogUrl = new URL("./setup/orphan-watchdog.ts", import.meta.url).href;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    // A zombie has exited; it only waits for its new parent (init or a subreaper) to reap it.
    if (process.platform === "linux") {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        if (stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z")) return false;
      } catch {
        return false;
      }
    }
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function killQuietly(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
}

describe.skipIf(process.platform === "win32")("orphan watchdog", () => {
  const dirs: string[] = [];
  const pids: number[] = [];
  const children: ChildProcess[] = [];

  afterEach(() => {
    for (const child of children.splice(0)) killQuietly(child.pid);
    for (const pid of pids.splice(0)) killQuietly(pid);
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("kills a forks worker whose parent dies", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loopsync-orphan-"));
    dirs.push(dir);
    const grandchild = join(dir, "grandchild.mjs");
    const intermediate = join(dir, "intermediate.mjs");
    // The grandchild is forked, so process.send exists, like a vitest forks worker.
    writeFileSync(
      grandchild,
      [
        // Importing the module starts the watchdog (Node strips the TypeScript types).
        `await import(${JSON.stringify(watchdogUrl)});`,
        `process.send({ pid: process.pid });`,
        `setInterval(() => {}, 1000);`,
      ].join("\n"),
    );
    writeFileSync(
      intermediate,
      [
        `import { fork } from "node:child_process";`,
        `const child = fork(${JSON.stringify(grandchild)}, [], { stdio: ["ignore", "inherit", "inherit", "ipc"] });`,
        `child.on("message", (m) => { process.stdout.write(JSON.stringify(m) + "\\n"); });`,
        `setInterval(() => {}, 1000);`,
      ].join("\n"),
    );

    const child = spawn(process.execPath, [intermediate], { stdio: ["ignore", "pipe", "inherit"] });
    children.push(child);

    const grandchildPid = await new Promise<number>((resolvePid, reject) => {
      const timer = setTimeout(() => reject(new Error("grandchild did not report its pid")), 10_000);
      let buffer = "";
      child.stdout!.on("data", (chunk: Buffer) => {
        buffer += chunk.toString();
        const line = buffer.split("\n").find((l) => l.includes('"pid"'));
        if (line) {
          clearTimeout(timer);
          resolvePid((JSON.parse(line) as { pid: number }).pid);
        }
      });
      child.on("exit", () => {
        clearTimeout(timer);
        reject(new Error("intermediate exited early"));
      });
    });
    pids.push(grandchildPid);
    expect(alive(grandchildPid)).toBe(true);

    child.kill("SIGKILL");

    const deadline = Date.now() + 5_000;
    while (alive(grandchildPid) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(alive(grandchildPid)).toBe(false);
  }, 20_000);
});
