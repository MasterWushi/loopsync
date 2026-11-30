import { z, ZodTypeAny } from "zod";

export interface ActionContext {
  repoRoot: string;
  /** Directory the command was invoked from (may be a linked worktree). */
  cwd?: string;
  runId?: string;
  signal?: AbortSignal;
}

export interface ActionDefinition<TInput extends ZodTypeAny, TOutput> {
  name: string;
  description: string;
  inputSchema: TInput;
  handler: (input: z.infer<TInput>, ctx: ActionContext) => Promise<TOutput>;
}

export function defineAction<TInput extends ZodTypeAny, TOutput>(
  def: ActionDefinition<TInput, TOutput>
): ActionDefinition<TInput, TOutput> {
  return def;
}
