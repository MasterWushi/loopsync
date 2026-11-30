#!/usr/bin/env node
/**
 * Prepare a loopsync release locally. Never pushes.
 *
 * Usage: npm run release -- X.Y.Z
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

function fail(message) {
  console.error(`release: ${message}`);
  process.exit(1);
}

function capture(command, args) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) {
    fail(`could not run ${command}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim();
    fail(`${command} ${args.join(" ")} failed${detail ? `:\n${detail}` : "."}`);
  }
  return result.stdout ?? "";
}

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit" });
  if (result.error) {
    fail(`could not run ${command}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    fail(`${command} ${args.join(" ")} failed.`);
  }
}

function parseVersion(value) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value ?? "");
  return match ? match.slice(1).map(Number) : null;
}

function compareVersions(left, right) {
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

const requested = process.argv[2];
const next = parseVersion(requested);
if (!next) {
  fail("usage: npm run release -- X.Y.Z");
}

const branch = capture("git", ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
if (branch !== "main") {
  fail(`releases must run on main (current branch: ${branch || "detached HEAD"}).`);
}
const dirty = capture("git", ["status", "--porcelain"]).trim();
if (dirty) {
  fail("working tree is not clean; commit or stash your changes first.");
}

run("git", ["fetch", "origin"]);
const behindAhead = capture("git", ["rev-list", "--left-right", "--count", "origin/main...main"])
  .trim()
  .split(/\s+/)
  .map(Number);
if (behindAhead.length !== 2 || behindAhead.some((value) => !Number.isFinite(value))) {
  fail("could not compare main with origin/main.");
}
if (behindAhead[0] > 0) {
  fail(
    `main is behind or diverged from origin/main (behind ${behindAhead[0]}, ahead ${behindAhead[1]}); ` +
      "rebase or merge before releasing."
  );
}

const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const current = parseVersion(packageJson.version);
if (!current) {
  fail(`package.json has an invalid version: ${JSON.stringify(packageJson.version)}`);
}
if (compareVersions(next, current) <= 0) {
  fail(`new version ${next.join(".")} must be greater than package.json version ${current.join(".")}`);
}

console.log(`Releasing loopsync ${current.join(".")} -> ${next.join(".")}`);
run(npm, ["run", "typecheck"]);
run(npm, ["test"]);
run(npm, ["run", "build"]);

run(npm, ["version", next.join("."), "--no-git-tag-version"]);
run("git", ["add", "package.json", "package-lock.json"]);
run("git", ["commit", "-m", `chore: release v${next.join(".")}`]);
run("git", ["tag", "-a", `v${next.join(".")}`, "-m", `loopsync v${next.join(".")}`]);

console.log("");
console.log("Release prepared locally. Nothing was pushed.");
console.log(`Next: git push origin main v${next.join(".")}`);
