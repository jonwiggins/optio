import { isSelfSecretTriggerType } from "@optio/shared";
import type { ControllerPrincipal } from "./controller-auth.js";
import { ControllerError } from "./controller-access.js";
import { pausing, startingBy, triggerTarget } from "./controller-service.js";
import * as triggers from "./trigger-service.js";
import type { Transact } from "../db/transact.js";

function checkConfig(type: string, config: Record<string, unknown> | undefined) {
  if (config && Object.hasOwn(config, "secret"))
    throw new ControllerError(
      400,
      "Configure trigger secrets in the UI; MCP does not accept credentials",
    );
  const problem = triggers.validateTriggerConfig(type, config);
  if (problem) throw new ControllerError(400, problem);
}
async function write<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (err instanceof Error && err.message === "duplicate_webhook_path")
      throw new ControllerError(409, "Webhook path is already in use");
    if (err instanceof Error && err.message === "unsupported_type")
      throw new ControllerError(400, "This trigger type is not supported by this work");
    throw err;
  }
}
export async function createControllerTrigger(
  p: ControllerPrincipal,
  id: string,
  input: {
    type: string;
    config: Record<string, unknown>;
    paramMapping?: Record<string, unknown>;
    enabled?: boolean;
  },
  approved = false,
) {
  const target = await triggerTarget(p, id, input.type);
  // These receivers need a one-time secret handed to a person on creation.
  if (isSelfSecretTriggerType(input.type))
    throw new ControllerError(
      400,
      "Create this trigger in the UI to receive its one-time secret. MCP can subsequently edit its filters and enabled state.",
    );
  checkConfig(input.type, input.config);
  const save = (within: Transact) =>
    write(() => within((tx) => triggers.createTrigger({ ...target, ...input }, tx)));
  const row = await (input.enabled === false
    ? pausing(p, id, save)
    : startingBy(p, id, approved, save));
  return { trigger: triggers.publicTrigger(row) };
}
/** A trigger the caller may change. */
async function changing(p: ControllerPrincipal, id: string, triggerId: string) {
  const target = await triggerTarget(p, id);
  const found = await triggers.getTriggerFor(target.targetType, id, triggerId);
  // Refused for work that isn't the caller's to change, whether or not it has this trigger.
  await triggerTarget(p, id, found?.type ?? "unknown");
  if (!found) throw new ControllerError(404, "Trigger not found");
  return found;
}
export async function updateControllerTrigger(
  p: ControllerPrincipal,
  id: string,
  triggerId: string,
  input: triggers.UpdateTriggerInput,
  approved = false,
) {
  const existing = await changing(p, id, triggerId);
  if (input.config !== undefined) checkConfig(existing.type, input.config ?? {});
  const save = (within: Transact) =>
    write(() => within((tx) => triggers.updateTrigger(triggerId, input, tx)));
  const row = await ((input.enabled ?? existing.enabled)
    ? startingBy(p, id, approved, save)
    : pausing(p, id, save));
  return { trigger: row && triggers.publicTrigger(row) };
}
export async function deleteControllerTrigger(
  p: ControllerPrincipal,
  id: string,
  triggerId: string,
) {
  await changing(p, id, triggerId);
  await pausing(p, id, (within) => within((tx) => triggers.deleteTrigger(triggerId, tx)));
  return { deleted: true, triggerId };
}
