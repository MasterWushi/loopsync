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

/** Groups: 1 type, 2 "(scope)" or undefined, 3 "!" or undefined, 4 description (may be empty). */
const CONVENTIONAL_PREFIX = new RegExp(
  `^(${CONVENTIONAL_TYPES.join("|")})(\\([^()\\s]+\\))?(!)?:(?: (.*))?$`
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

/** Smallest description room kept; a longer scope is dropped to keep it. */
const MIN_DESCRIPTION_LENGTH = 8;

/**
 * Build the Conventional Commit subject for a task: always
 * `<type>[(scope)][!]: <non-empty description>`, one line, at most 72 chars.
 * Only the description is truncated; the type prefix is always kept.
 */
export function buildWorkerCommitSubject(task: WorkerCommitInput["task"]): string {
  const subject = oneLine(task.subject ?? "");
  const text = subject.length > 0 ? subject : oneLine(task.title);
  const match = CONVENTIONAL_PREFIX.exec(text);
  let type: string;
  let scope = "";
  let bang = "";
  let description: string;
  if (match) {
    type = match[1] ?? "feat";
    scope = match[2] ?? "";
    bang = match[3] ?? "";
    description = (match[4] ?? "").trim();
  } else {
    type = inferType(text);
    description = text;
  }
  if (description.length === 0) {
    description = oneLine(`task ${task.id}`);
  }
  let prefix = `${type}${scope}${bang}: `;
  if (MAX_SUBJECT_LENGTH - prefix.length < MIN_DESCRIPTION_LENGTH) {
    prefix = `${type}${bang}: `;
  }
  return prefix + truncateAtWord(description, MAX_SUBJECT_LENGTH - prefix.length);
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
