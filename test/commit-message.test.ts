import { describe, expect, it } from "vitest";
import {
  buildWorkerCommitMessage,
  buildWorkerCommitSubject,
  MAX_SUBJECT_LENGTH,
} from "../src/git/commit-message.js";
import { taskSchema } from "../src/state/store.js";

const LONG_TITLE =
  "AC-1 + AC-2: in src/verify/tier1.ts runTier1Check, spawn the shell with detached: true on POSIX " +
  "and kill the whole process group with SIGTERM then SIGKILL on timeout";

describe("buildWorkerCommitSubject", () => {
  it("uses the task subject field when set", () => {
    expect(
      buildWorkerCommitSubject({
        id: "T1",
        title: LONG_TITLE,
        subject: "fix(verify): kill tier1 process group on timeout",
      })
    ).toBe("fix(verify): kill tier1 process group on timeout");
  });

  it("truncates a long subject field and strips newlines", () => {
    const subject = buildWorkerCommitSubject({
      id: "T1",
      title: "x",
      subject: `fix: ${"word ".repeat(30)}\nsecond line`,
    });
    expect(subject.length).toBeLessThanOrEqual(MAX_SUBJECT_LENGTH);
    expect(subject).not.toContain("\n");
    expect(subject.endsWith("word")).toBe(true);
  });

  it("truncates a long title at a word boundary", () => {
    const subject = buildWorkerCommitSubject({ id: "T1", title: LONG_TITLE });
    expect(subject.length).toBeLessThanOrEqual(MAX_SUBJECT_LENGTH);
    expect(subject.startsWith("feat: AC-1 + AC-2: in src/verify/tier1.ts")).toBe(true);
    const rest = subject.slice("feat: ".length);
    expect(LONG_TITLE.startsWith(rest)).toBe(true);
    expect(LONG_TITLE[rest.length]).toBe(" ");
  });

  it("keeps an existing Conventional prefix", () => {
    expect(buildWorkerCommitSubject({ id: "T1", title: "docs(spec): describe land" })).toBe(
      "docs(spec): describe land"
    );
    expect(buildWorkerCommitSubject({ id: "T1", title: "feat!: drop node 18" })).toBe(
      "feat!: drop node 18"
    );
    const long = `refactor(git): ${"tidy ".repeat(30)}`;
    const subject = buildWorkerCommitSubject({ id: "T1", title: long });
    expect(subject.startsWith("refactor(git): tidy")).toBe(true);
    expect(subject.length).toBeLessThanOrEqual(MAX_SUBJECT_LENGTH);
  });

  it("infers the type from the title", () => {
    const subject = (title: string) => buildWorkerCommitSubject({ id: "T1", title });
    expect(subject("Fix the flaky test")).toBe("fix: Fix the flaky test");
    expect(subject("Review fix for AC-1")).toBe("fix: Review fix for AC-1");
    expect(subject("bug in land")).toBe("fix: bug in land");
    expect(subject("Docs for AC-5")).toBe("docs: Docs for AC-5");
    expect(subject("Tests for land")).toBe("test: Tests for land");
    expect(subject("test land")).toBe("test: test land");
    expect(subject("Add a subject field")).toBe("feat: Add a subject field");
    expect(subject("Fixture cleanup")).toBe("feat: Fixture cleanup");
    expect(subject("line one\nline two")).toBe("feat: line one line two");
  });
});

describe("buildWorkerCommitSubject format", () => {
  const FORMAT = /^[a-z]+(\([^)]+\))?!?: \S/;
  const check = (subject: string) => {
    expect(subject.length).toBeLessThanOrEqual(MAX_SUBJECT_LENGTH);
    expect(subject).toMatch(FORMAT);
    expect(subject).not.toMatch(/\s$/);
    expect(subject).not.toContain("\n");
    return subject;
  };

  it("hard-cuts one long word in the subject field and keeps the prefix", () => {
    const subject = check(
      buildWorkerCommitSubject({ id: "T1", title: "x", subject: `fix: ${"z".repeat(120)}` })
    );
    expect(subject.startsWith("fix: z")).toBe(true);
    expect(subject).toHaveLength(MAX_SUBJECT_LENGTH);
  });

  it("hard-cuts one long word in a prefixed title", () => {
    const subject = check(
      buildWorkerCommitSubject({ id: "T1", title: `docs(spec): ${"y".repeat(100)}` })
    );
    expect(subject.startsWith("docs(spec): y")).toBe(true);
    expect(subject).toHaveLength(MAX_SUBJECT_LENGTH);
  });

  it("falls back to the task id for a whitespace-only title", () => {
    expect(check(buildWorkerCommitSubject({ id: "T1", title: "  \n\t " }))).toBe("feat: task T1");
    expect(check(buildWorkerCommitSubject({ id: "T2", title: "fix(land): " }))).toBe(
      "fix(land): task T2"
    );
    expect(check(buildWorkerCommitSubject({ id: "T3", title: "x", subject: "docs:" }))).toBe(
      "docs: task T3"
    );
  });

  it("ignores a blank subject field", () => {
    expect(
      check(buildWorkerCommitSubject({ id: "T1", title: "Fix land", subject: " \n " }))
    ).toBe("fix: Fix land");
  });

  it("strips newlines from the subject field", () => {
    expect(
      check(
        buildWorkerCommitSubject({ id: "T1", title: "x", subject: "fix(verify):\nkill\r\ngroup\n" })
      )
    ).toBe("fix(verify): kill group");
  });

  it("adds a type to a subject field without one", () => {
    expect(check(buildWorkerCommitSubject({ id: "T1", title: "x", subject: "tidy up" }))).toBe(
      "feat: tidy up"
    );
  });
});

describe("buildWorkerCommitMessage", () => {
  it("puts the full title and trailers in the body", () => {
    const message = buildWorkerCommitMessage({
      task: { id: "T3", title: LONG_TITLE },
      runId: "run-42",
      attempt: 2,
    });
    expect(message.subject.length).toBeLessThanOrEqual(MAX_SUBJECT_LENGTH);
    expect(message.body).toBe(
      `${LONG_TITLE}\n\nLoopsync-Run: run-42\nLoopsync-Task: T3\nLoopsync-Attempt: 2`
    );
  });
});

describe("taskSchema subject", () => {
  it("accepts an optional subject and parses old tasks without it", () => {
    expect(taskSchema.parse({ id: "T1", title: "Old task" }).subject).toBeUndefined();
    expect(taskSchema.parse({ id: "T1", title: "New", subject: "feat: new" }).subject).toBe(
      "feat: new"
    );
  });
});
