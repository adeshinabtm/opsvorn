// Plugin actions in the workflow catalog: every action an enabled plugin declares becomes the step
// type "plugin.<plugin id>.<action id>" in the shared ACTION_MAP (validation, the builder's data
// picker) and in ACTION_HANDLERS (the engine), and is removed again when the plugin goes away. The
// app builder can pick them up through registerPluginActions.
import { ACTION_MAP, type ActionDef, type ActionField } from '../shared/workflows';
import { ACTION_HANDLERS, ActionError, type ActionHandler } from '../workflows/actions/index';
import { SandboxError } from './sandbox/host';
import { hubActions, memberFor, onHubChange, type HubAction, type HubPanel, hubPanels } from './hub';
import { type ObjectSchema, propertyKeys } from './jsonschema';

export const PLUGIN_ACTION_PREFIX = 'plugin.';
export const isPluginAction = (type: string) => type.startsWith(PLUGIN_ACTION_PREFIX);

/** The builder's form fields for an action's input schema. */
export function actionFields(schema: ObjectSchema): ActionField[] {
  return propertyKeys(schema).map((key) => {
    const p = schema.properties[key]!;
    const field: ActionField = { key, label: p.title ?? key, type: 'string' };
    if (schema.required.includes(key)) field.required = true;
    if (p.description) field.help = p.description;
    if (p.default !== undefined) field.default = p.default;
    const example = p.examples?.[0];
    if (example !== undefined) field.placeholder = typeof example === 'string' ? example : JSON.stringify(example);
    if (p.enum) {
      field.type = 'select';
      field.options = p.enum.map((v) => ({ value: String(v), label: String(v) }));
    } else if (p.type === 'number' || p.type === 'integer') field.type = 'number';
    else if (p.type === 'boolean') field.type = 'boolean';
    else if (p.type === 'array') field.type = 'list';
    else if (p.type === 'object') field.type = 'json';
    else if (p.format === 'textarea' || p.format === 'code' || p.format === 'json' || (p.maxLength ?? 0) > 300) field.type = 'text';
    return field;
  });
}

export function actionDef(a: HubAction): ActionDef {
  return {
    type: a.type,
    label: `${a.pluginName}: ${a.name}`,
    group: 'Utility',
    description: a.description || `Runs the ${a.name} action of the ${a.pluginName} plugin.`,
    fields: actionFields(a.input),
    output: a.output,
    ...(a.dangerous ? { risky: true } : {}),
    timeoutSec: 60,
  };
}

function handlerFor(a: HubAction): ActionHandler {
  return async (inputs, ac) => {
    const member = memberFor(a.pluginId);
    if (!member) throw new ActionError(`Plugin ${a.pluginId} is not installed or is disabled`, false);
    const run = { id: ac.run.id, number: ac.run.number, workflowId: ac.run.workflowId, workflowName: ac.run.workflowName, url: ac.run.url, triggerKind: ac.run.triggerKind, step: ac.path, attempt: ac.attempt };
    try {
      return await member.runAction(a.pluginId, a.actionId, inputs, { timeoutMs: ac.timeoutMs, run });
    } catch (err) {
      if (err instanceof ActionError) throw err;
      const retryable = err instanceof SandboxError ? err.code !== 'plugin' : true;
      throw new ActionError((err as Error).message, retryable);
    }
  };
}

const ours = new Map<string, { def: ActionDef; handler: ActionHandler; key: string }>();

/** Registers the actions enabled anywhere in the process and removes the ones gone everywhere. */
export function syncPluginActions(): void {
  const want = new Map(hubActions().map((a) => [a.type, a]));
  for (const [type, entry] of ours) {
    if (want.has(type)) continue;
    if (ACTION_MAP[type] === entry.def) delete ACTION_MAP[type];
    if (ACTION_HANDLERS[type] === entry.handler) delete ACTION_HANDLERS[type];
    ours.delete(type);
  }
  for (const [type, a] of want) {
    const key = JSON.stringify(a);
    const existing = ours.get(type);
    if (existing && existing.key === key && ACTION_MAP[type] === existing.def) continue;
    // Never shadow an action someone else registered under the same type.
    if ((ACTION_MAP[type] && ACTION_MAP[type] !== existing?.def) || (ACTION_HANDLERS[type] && ACTION_HANDLERS[type] !== existing?.handler)) continue;
    const entry = { def: actionDef(a), handler: handlerFor(a), key };
    ACTION_MAP[type] = entry.def;
    ACTION_HANDLERS[type] = entry.handler;
    ours.set(type, entry);
  }
}

/** Action types currently registered by plugins. */
export const pluginActionTypes = () => [...ours.keys()];

// ------------------------------------------------------------------ app builder hooks

export interface PluginActionSink {
  set(actions: Array<{ def: ActionDef; pluginId: string }>): void;
}

export interface PluginComponentSink {
  set(components: Array<HubPanel & { url: string | null }>): void;
}

/**
 * Keeps another catalog (the app builder's actions) in step with the plugin actions; returns an
 * unsubscribe function.
 */
export function registerPluginActions(sink: PluginActionSink): () => void {
  const push = () => sink.set(hubActions().map((a) => ({ def: actionDef(a), pluginId: a.pluginId })));
  push();
  return onHubChange(push);
}

/** Keeps a component catalog (the app builder's) in step with the plugin panels; returns an unsubscribe function. */
export function registerPluginComponents(sink: PluginComponentSink): () => void {
  const push = () => sink.set(hubPanels().map((p) => ({ ...p, url: memberFor(p.pluginId)?.panelUrl(p.pluginId, p.panelId) ?? null })));
  push();
  return onHubChange(push);
}
