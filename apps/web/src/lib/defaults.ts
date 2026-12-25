/**
 * What a new record should point at before anyone chooses: the entry named “Default …” that setup
 * creates, or the only one there is. Undefined when there are several and none is the default.
 */
export function preferredDefault<T extends { name: string }>(list: readonly T[] | undefined): T | undefined {
  if (!list?.length) return undefined;
  return list.find((x) => /^default\b/i.test(x.name.trim())) ?? (list.length === 1 ? list[0] : undefined);
}
