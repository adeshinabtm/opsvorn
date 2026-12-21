// Shared parsing for Go daemons that log in logfmt (time="…" level=info msg="…" key=value).

export const logfmt = (target: string): Array<Record<string, unknown>> => [
  { type: 'kv', name: 'Fields', target, override: false },
  { type: 'status_remapper', name: 'Status', sources: [`${target}.level`] },
  { type: 'message_remapper', name: 'Message', sources: [`${target}.msg`] },
];
