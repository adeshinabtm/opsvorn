// The 'plugin' monitor type: config is { pluginId, checkType, ...the check's own settings }. Validation
// uses the check's JSON schema; runs go through the hub to the sandbox of the plugin that declares it.
// Loaded by checks/index.ts, so it imports nothing that imports the checks back.
import { z } from 'zod';
import type { RunContext, RunOutcome } from '../checks/index';
import { hubActive, hubCheck, memberFor } from './hub';
import { normalize } from './jsonschema';

export const CENTRAL_ONLY = 'Plugin checks run centrally on the Opsvorn server, not on private-location runners';

export const pluginCheckConfigSchema = z
  .object({
    pluginId: z.string().trim().min(1, 'Choose a plugin').max(40),
    checkType: z.string().trim().min(1, 'Choose a check type').max(32),
  })
  .loose()
  .transform((c, zctx) => {
    const check = hubCheck(c.pluginId, c.checkType);
    if (!check) {
      const plugin = memberFor(c.pluginId);
      zctx.addIssue({
        code: 'custom',
        message: plugin ? `Plugin ${c.pluginId} has no check type "${c.checkType}"` : `Plugin ${c.pluginId} is not installed or is disabled`,
        path: [plugin ? 'checkType' : 'pluginId'],
      });
      return z.NEVER;
    }
    const { pluginId, checkType, ...settings } = c;
    const res = normalize(check.config, settings);
    if (!res.ok) {
      zctx.addIssue({ code: 'custom', message: res.error });
      return z.NEVER;
    }
    return { pluginId, checkType, ...res.value };
  });

/** runCheck('plugin', …): never throws. */
export async function runPluginCheck(config: Record<string, unknown>, ctx: RunContext): Promise<RunOutcome> {
  const pluginId = typeof config.pluginId === 'string' ? config.pluginId : '';
  const checkType = typeof config.checkType === 'string' ? config.checkType : '';
  if (!hubActive()) return { status: 'down', latencyMs: 0, message: CENTRAL_ONLY };
  const member = memberFor(pluginId);
  if (!member) return { status: 'down', latencyMs: 0, message: `Plugin ${pluginId || '(none)'} is not installed or is disabled` };
  const { pluginId: _id, checkType: _type, ...settings } = config;
  try {
    return await member.runCheck(pluginId, checkType, settings, ctx.timeoutMs);
  } catch (err) {
    return { status: 'down', latencyMs: 0, message: `Plugin error: ${(err as Error).message}` };
  }
}
