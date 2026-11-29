export interface TruncatedCommandResult {
  readonly id: string;
  readonly command: string;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly passed: boolean;
  readonly truncated: boolean;
  readonly originalLines: number;
  readonly originalChars: number;
  readonly headTailExcerpt: string;
  readonly fullLogPath: string;
  readonly failureHash?: string;
}

export interface AdapterContext {
  readonly worktreePath: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly changedFiles: readonly string[];
  readonly artifactDir: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface ProjectAdapter {
  readonly name: string;
  detect(repoRoot: string): Promise<number>;
  validate(ctx: AdapterContext): Promise<TruncatedCommandResult[]>;
  test(ctx: AdapterContext, scope: "affected" | "full"): Promise<TruncatedCommandResult[]>;
  build?(ctx: AdapterContext): Promise<TruncatedCommandResult>;
}
