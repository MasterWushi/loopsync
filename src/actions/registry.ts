import type { z } from "zod";
import type { ActionContext, ActionDefinition } from "./define-action.js";
import { probeAction } from "./probe.js";
import { initAction } from "./init.js";
import { updateAction } from "./update.js";
import { rollbackAction } from "./rollback.js";
import { startAction } from "./start.js";
import { waveAction } from "./wave.js";
import { verifyAction } from "./verify.js";
import { receiptAction } from "./receipt.js";
import { judgeReportAction } from "./judge-report.js";
import { judgeLabelAction } from "./judge-label.js";
import { previewAction } from "./preview.js";
import { baselineAction } from "./baseline.js";
import { driftAction } from "./drift.js";
import { prAction } from "./pr.js";
import { cleanAction } from "./clean.js";
import { landAction } from "./land.js";
import { reviewsAction } from "./reviews.js";
import { ciAction } from "./ci.js";
import { loopsAction } from "./loops.js";
import { taskAction } from "./task.js";
import { reportAction } from "./report.js";
import { statsAction } from "./stats.js";
import { profileAction } from "./profile.js";
import { configAction } from "./config.js";
import { doctorAction } from "./doctor.js";

export type RegistryAction = ActionDefinition<z.ZodTypeAny, unknown>;

function asRegistryAction(action: {
  name: string;
  description: string;
  inputSchema: z.ZodTypeAny;
  handler: (input: never, ctx: ActionContext) => Promise<unknown>;
}): RegistryAction {
  return action as unknown as RegistryAction;
}

/** Single source of truth for CLI and MCP exposure. Order is user-facing help order. */
export const actions: readonly RegistryAction[] = [
  asRegistryAction(probeAction),
  asRegistryAction(initAction),
  asRegistryAction(updateAction),
  asRegistryAction(rollbackAction),
  asRegistryAction(startAction),
  asRegistryAction(waveAction),
  asRegistryAction(verifyAction),
  asRegistryAction(receiptAction),
  asRegistryAction(judgeReportAction),
  asRegistryAction(judgeLabelAction),
  asRegistryAction(previewAction),
  asRegistryAction(baselineAction),
  asRegistryAction(driftAction),
  asRegistryAction(prAction),
  asRegistryAction(cleanAction),
  asRegistryAction(landAction),
  asRegistryAction(reviewsAction),
  asRegistryAction(ciAction),
  asRegistryAction(loopsAction),
  asRegistryAction(taskAction),
  asRegistryAction(reportAction),
  asRegistryAction(statsAction),
  asRegistryAction(profileAction),
  asRegistryAction(configAction),
  asRegistryAction(doctorAction),
];

export function getAction(name: string): RegistryAction | undefined {
  return actions.find((action) => action.name === name);
}
