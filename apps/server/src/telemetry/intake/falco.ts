import { isObject } from './common';

/**
 * An alert as Falco posts it itself (`json_output` with `http_output`): the text is in "output", and "source" says
 * which kind of events Falco read. Returns the same alert with the names the other security logs use.
 */
export function falcoAlert(alert: Record<string, unknown>): Record<string, unknown> | null {
  const { output, source, tags, output_fields: given, ...rest } = alert;
  if (typeof output !== 'string' || typeof alert.rule !== 'string' || typeof alert.priority !== 'string') return null;
  const fields = isObject(given) ? given : {};
  const pick = (names: Record<string, string>) => {
    const found = Object.entries(names).flatMap(([name, field]) => {
      const value = fields[field];
      return value === undefined || value === null || value === '' || value === '<NA>' ? [] : [[name, value] as const];
    });
    return found.length ? Object.fromEntries(found) : undefined;
  };
  const known = {
    process: pick({ name: 'proc.name', command_line: 'proc.cmdline', executable: 'proc.exepath', pid: 'proc.pid', parent_name: 'proc.pname', parent_command_line: 'proc.pcmdline' }),
    usr: pick({ name: 'user.name', id: 'user.uid', login: 'user.loginname' }),
    container: pick({ id: 'container.id', name: 'container.name', image: 'container.image.repository' }),
    kubernetes: pick({ namespace: 'k8s.ns.name', pod: 'k8s.pod.name' }),
    file: pick({ path: 'fd.name' }),
  };
  return {
    ...rest,
    ...Object.fromEntries(Object.entries(known).filter(([, value]) => value)),
    message: output,
    status: alert.priority,
    ddsource: 'falco',
    evt: { name: 'falco_alert', category: 'security', source },
    output_fields: fields,
    ...(Array.isArray(tags) && tags.length ? { rule_tags: tags } : {}),
  };
}
