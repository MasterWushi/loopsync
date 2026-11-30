/**
 * Server instructions returned during MCP initialization. Keep this short: clients show it
 * to the agent before any tool call, and the loopsync-run skill carries the details.
 */
export const MCP_SERVER_INSTRUCTIONS = [
  "loopsync runs coding work in isolated git worktrees with verification.",
  "",
  "For any request to add, build, fix, change, or implement something in this repo,",
  "including one-line fixes, or to work on a GitHub issue, follow the loopsync-run skill: read it,",
  "pick a path (quick fix, backlog, issue), settle acceptance criteria, then call start with",
  "prompt (natural-language request) or issue, plus criteria and a short title. Plan tasks, run",
  "wave, verify, and review.",
  "",
  "Never ask the user to type loopsync commands. wave can run for many minutes; it is safe to",
  "let it run in the background.",
  "",
  "Opening PRs, pushing, and creating issues need user approval.",
].join("\n");
