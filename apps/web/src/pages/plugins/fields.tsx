import { missingRequired, ProviderFields } from '../../components/ProviderFields';
import type { FieldInfo } from './types';

export const SECRET_MASK = '••••••••';

/**
 * Stored values as the form edits them: arrays one per line, objects as JSON (the server parses both back).
 * Unset booleans show their schema default, since a toggle has no placeholder.
 */
export function toFormValues(fields: FieldInfo[], values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...values };
  for (const f of fields) {
    const v = values[f.key];
    if (v === undefined && f.type === 'boolean' && f.default !== undefined) out[f.key] = f.default;
    else if (Array.isArray(v)) out[f.key] = v.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join('\n');
    else if (v && typeof v === 'object') out[f.key] = JSON.stringify(v, null, 2);
  }
  return out;
}

/** Drops blank optional values so the schema default applies. */
export function fromFormValues(fields: FieldInfo[], values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    const v = values[f.key];
    if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) continue;
    out[f.key] = v;
  }
  return out;
}

export function validateFields(fields: FieldInfo[], values: Record<string, unknown>): string | null {
  return missingRequired(fields, values);
}

/** A form for a JSON-schema-described object (plugin settings, check config, data source query, action input). */
export function SchemaFields({
  fields,
  value,
  onChange,
  editing,
  empty,
}: {
  fields: FieldInfo[];
  value: Record<string, unknown>;
  onChange: (v: Record<string, unknown>) => void;
  editing?: boolean;
  empty?: string;
}) {
  if (!fields.length) return <p className="text-xs text-zinc-500">{empty ?? 'Nothing to configure.'}</p>;
  return <ProviderFields fields={fields} value={value} onChange={onChange} editing={editing} optionLabel={String} />;
}
