/** Pure builder for the commit message loopsync writes for a worker's changes. */

export const MAX_SUBJECT_LENGTH = 72;

const CONVENTIONAL_TYPES = [
  "feat",
  "fix",
  "docs",
  "test",
  "refactor",
  "chore",
  "perf",
  "build",
  "ci",
  "style",
  "revert",
] as const;

const CONVENTIONAL_PREFIX = new RegExp(
  `^(?:${CONVENTIONAL_TYPES.join("|")})(?:\\([^()\\s]+\\))?!?: \\S`
);

export interface WorkerCommitInput {
  task: { id: string; title: string; subject?: string | undefined };
  runId: string;
  /** 1-based attempt number. */
  attempt: number;
}

export interface WorkerCommitMessage {
  subject: string;
  body: string;
}

/** Collapse newlines and runs of whitespace into single spaces. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Cut `text` to at most `max` characters, at a word boundary when one exists. */
export function truncateAtWord(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  const cut = text.slice(0, max + 1);
  const space = cut.lastIndexOf(" ");
  const head = space > 0 ? cut.slice(0, space) : text.slice(0, max);
  const trimmed = head.replace(/[\s,;:.-]+$/, "");
  return trimmed.length > 0 ? trimmed : text.slice(0, max);
}

function inferType(title: string): string {
  if (/^(?:review fix|fix|bug)\b/i.test(title)) {
    return "fix";
  }
  if (/^docs?\b/i.test(title)) {
    return "docs";
  }
  if (/^tests?\b/i.test(title)) {
    return "test";
  }
  return "feat";
}

/** Build the Conventional Commit subject (<= 72 chars, one line) for a task. */
export function buildWorkerCommitSubject(task: WorkerCommitInput["task"]): string {
  const subject = oneLine(task.subject ?? "");
  if (subject.length > 0) {
    return truncateAtWord(subject, MAX_SUBJECT_LENGTH);
  }
  const title = oneLine(task.title);
  if (CONVENTIONAL_PREFIX.test(title)) {
    return truncateAtWord(title, MAX_SUBJECT_LENGTH);
  }
  const prefix = `${inferType(title)}: `;
  return prefix + truncateAtWord(title, MAX_SUBJECT_LENGTH - prefix.length);
}

/** Subject plus body: the full task title and Loopsync-Run/Task/Attempt trailers. */
export function buildWorkerCommitMessage(input: WorkerCommitInput): WorkerCommitMessage {
  const trailers = [
    `Loopsync-Run: ${oneLine(input.runId)}`,
    `Loopsync-Task: ${oneLine(input.task.id)}`,
    `Loopsync-Attempt: ${input.attempt}`,
  ].join("\n");
  return {
    subject: buildWorkerCommitSubject(input.task),
    body: `${input.task.title.trim()}\n\n${trailers}`,
  };
}
