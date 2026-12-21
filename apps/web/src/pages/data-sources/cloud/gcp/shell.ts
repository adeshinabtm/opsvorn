// Quoting for the commands and templates the setup wizards generate.

/** A POSIX shell word: as is when safe, else single-quoted. */
export const sq = (v: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`);

/** A Bicep string literal. */
export const bq = (v: string) => `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\$\{/g, '\\${')}'`;

/** The lines that aren't skipped (false, null or undefined), joined. */
export const lines = (...parts: Array<string | false | null | undefined>) => parts.filter((p): p is string => typeof p === 'string').join('\n');

/** One copyable block of a setup script. */
export interface ScriptBlock {
  label: string;
  code: string;
  note?: string;
}
