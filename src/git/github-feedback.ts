import { redactSecrets } from "../guards/circuit-breaker.js";
import { GhError, runGh } from "./github.js";

/**
 * `-F` is required for Int variables: `gh api graphql` coerces `-F` values,
 * while `-f` would send a string and the GraphQL server rejects it.
 */
export const REVIEW_THREADS_QUERY = `query($owner: String!, $name: String!, $pr: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $pr) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          comments(first: 50) {
            nodes { author { login } body url createdAt }
          }
        }
      }
    }
  }
}`;

export interface ReviewComment {
  author: string;
  body: string;
  url: string;
  createdAt: string;
}

export interface ReviewThread {
  id: string;
  path: string;
  line: number | null;
  isResolved: boolean;
  isOutdated: boolean;
  comments: ReviewComment[];
}

interface GraphQlThreadNode {
  id?: string;
  isResolved?: boolean;
  isOutdated?: boolean;
  path?: string;
  line?: number | null;
  comments?: {
    nodes?: Array<{
      author?: { login?: string } | null;
      body?: string;
      url?: string;
      createdAt?: string;
    }> | null;
  } | null;
}

interface GraphQlReviewThreadsResponse {
  data?: {
    repository?: {
      pullRequest?: {
        reviewThreads?: {
          pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } | null;
          nodes?: GraphQlThreadNode[] | null;
        } | null;
      } | null;
    } | null;
  } | null;
  errors?: Array<{ message?: string }>;
}

function normalizeThread(node: GraphQlThreadNode): ReviewThread {
  return {
    id: node.id ?? "",
    path: node.path ?? "",
    line: typeof node.line === "number" ? node.line : null,
    isResolved: node.isResolved === true,
    isOutdated: node.isOutdated === true,
    comments: (node.comments?.nodes ?? []).map((comment) => ({
      author: comment.author?.login ?? "unknown",
      body: comment.body ?? "",
      url: comment.url ?? "",
      createdAt: comment.createdAt ?? "",
    })),
  };
}

/** Page through every review thread on a PR (unresolved, resolved and outdated). */
export async function fetchReviewThreads(
  cwd: string,
  options: { owner: string; name: string; pr: number; maxPages?: number }
): Promise<ReviewThread[]> {
  const maxPages = options.maxPages ?? 50;
  const threads: ReviewThread[] = [];
  let cursor: string | null = null;

  for (let page = 0; ; page += 1) {
    if (page >= maxPages) {
      throw new GhError(
        `Review thread pagination exceeded ${maxPages} pages for PR #${options.pr}`
      );
    }
    const args = [
      "api",
      "graphql",
      "-F",
      `pr=${options.pr}`,
      "-f",
      `owner=${options.owner}`,
      "-f",
      `name=${options.name}`,
      "-f",
      `query=${REVIEW_THREADS_QUERY}`,
      ...(cursor ? ["-f", `cursor=${cursor}`] : []),
    ];
    const raw = await runGh(cwd, args);
    let parsed: GraphQlReviewThreadsResponse;
    try {
      parsed = JSON.parse(raw) as GraphQlReviewThreadsResponse;
    } catch {
      throw new GhError(`gh api graphql returned invalid JSON for PR #${options.pr}`);
    }
    if (parsed.errors && parsed.errors.length > 0) {
      const message = parsed.errors
        .map((error) => error.message ?? JSON.stringify(error))
        .join("; ");
      throw new GhError(`gh api graphql failed: ${redactSecrets(message)}`);
    }
    const connection = parsed.data?.repository?.pullRequest?.reviewThreads;
    if (!connection) {
      throw new GhError(`gh api graphql did not return reviewThreads for PR #${options.pr}`);
    }
    for (const node of connection.nodes ?? []) {
      threads.push(normalizeThread(node));
    }
    if (!connection.pageInfo?.hasNextPage) {
      return threads;
    }
    const next = connection.pageInfo.endCursor;
    if (!next) {
      throw new GhError(`Review thread page ${page + 1} has no endCursor but hasNextPage=true`);
    }
    cursor = next;
  }
}

export interface WorkflowRunInfo {
  databaseId: number;
  name: string;
  status: string;
  conclusion: string;
  headSha: string;
  url: string;
}

interface RawWorkflowRun {
  databaseId?: unknown;
  name?: unknown;
  status?: unknown;
  conclusion?: unknown;
  headSha?: unknown;
  url?: unknown;
}

/** `gh run list --branch <branch> --json ... --limit 20`. */
export async function listWorkflowRuns(
  cwd: string,
  branch: string,
  limit = 20
): Promise<WorkflowRunInfo[]> {
  const raw = await runGh(cwd, [
    "run",
    "list",
    "--branch",
    branch,
    "--json",
    "databaseId,name,status,conclusion,headSha,url",
    "--limit",
    String(limit),
  ]);
  let parsed: RawWorkflowRun[];
  try {
    parsed = JSON.parse(raw) as RawWorkflowRun[];
  } catch {
    throw new GhError(`gh run list returned invalid JSON for branch ${branch}`);
  }
  if (!Array.isArray(parsed)) {
    throw new GhError(`gh run list did not return an array for branch ${branch}`);
  }
  return parsed
    .filter(
      (run): run is RawWorkflowRun & { databaseId: number } =>
        typeof run.databaseId === "number" && Number.isInteger(run.databaseId)
    )
    .map((run) => ({
      databaseId: run.databaseId,
      name: typeof run.name === "string" ? run.name : "",
      status: typeof run.status === "string" ? run.status : "",
      conclusion: typeof run.conclusion === "string" ? run.conclusion : "",
      headSha: typeof run.headSha === "string" ? run.headSha : "",
      url: typeof run.url === "string" ? run.url : "",
    }));
}

/** Full failed-step log for one run. The caller redacts and spills it to disk. */
export async function fetchFailedRunLog(cwd: string, databaseId: number): Promise<string> {
  return runGh(cwd, ["run", "view", String(databaseId), "--log-failed"]);
}

/** Rerun only failed jobs for one run. */
export async function rerunFailedRun(cwd: string, databaseId: number): Promise<void> {
  await runGh(cwd, ["run", "rerun", String(databaseId), "--failed"]);
}

export interface InfraFailurePattern {
  id: string;
  pattern: RegExp;
}

/**
 * Fixed infrastructure-failure list from docs/V1_DESIGN.md §4.
 * Anything that matches none of these patterns is classified as `code`.
 */
export const INFRA_FAILURE_PATTERNS: readonly InfraFailurePattern[] = [
  {
    id: "runner-lost",
    pattern: /\brunner\b[^\n]*\b(?:lost|disconnected|unavailable|shut down)\b/i,
  },
  {
    id: "shutdown-signal",
    pattern: /\bshutdown signal\b|\b(?:SIGTERM|SIGKILL)\b/i,
  },
  {
    id: "econnreset",
    pattern: /\bECONNRESET\b/,
  },
  {
    id: "etimedout",
    pattern: /\bETIMEDOUT\b/,
  },
  {
    id: "http-5xx",
    pattern:
      /\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?:\s+code)?)\s*[:=]?\s*5\d{2}\b|\b5\d{2}\s+(?:Service Unavailable|Bad Gateway|Gateway Timeout|Internal Server Error)\b/i,
  },
  {
    id: "rate-limit",
    pattern: /\b(?:rate[- ]?limit(?:ed|ing)?|too many requests|HTTP 429)\b/i,
  },
  {
    id: "no-space",
    pattern: /No space left on device/i,
  },
  {
    id: "canceled",
    pattern: /The operation was canceled/i,
  },
];

/** A cancelled run is infra only when it never produced test output. */
const TEST_OUTPUT_PATTERN =
  /(?:^|\n)(?:FAIL|PASS)\b|(?:^|\n)Tests?:\s|(?:^|\n)Test Suites?:\s|(?:^|\n)(?:ok|not ok)\s+\d+|(?:^|\n)--- FAIL\b/m;

export function classifyCiFailure(log: string): "infra" | "code" {
  if (!log.trim()) {
    return "code";
  }
  const hasTestOutput = TEST_OUTPUT_PATTERN.test(log);
  for (const { id, pattern } of INFRA_FAILURE_PATTERNS) {
    if (id === "canceled" && hasTestOutput) {
      continue;
    }
    if (pattern.test(log)) {
      return "infra";
    }
  }
  return "code";
}
